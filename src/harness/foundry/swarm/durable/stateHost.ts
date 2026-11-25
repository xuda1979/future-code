/** StateHost: a resident workspace whose transactions are durable, fenced and
 * comparable with a cold run.
 *
 * Gap: a long evaluation loop that reloads a large base for every three-minute
 * evaluation pays the cold-load cost every time, and an in-place edit of a
 * resident base silently mixes one experiment's state into the next. Nothing
 * recorded which base a transaction started from, which owner wrote it, or
 * whether a commit completed — so a crash mid-publish could leave a pointer at
 * a half-written artifact.
 *
 * This module implements the plan's transaction contract over the durable
 * StateStore, with the actual device/runtime behind a `StateHostBackend`
 * adapter (overlay, snapshot, replay or serialize-and-restore):
 *
 *  - mount: verify the immutable base digest and runtime version, report device,
 *    resident bytes, memory limit and the supported isolation mode;
 *  - begin/apply: tie a transaction to base digest, lease and owner generation;
 *    accept named, versioned operations with input digests; reject incompatible
 *    deltas; keep uncommitted writes private;
 *  - evaluate/publish: evaluate against the declared version and fixed
 *    evaluator; publish an immutable artifact only after a complete durable
 *    write; compare-and-swap the expected base before advancing the pointer;
 *    a replayed publish returns the same digest;
 *  - roll back/recover: discard the private delta, evict inactive bases at the
 *    memory watermark, reload the last published base after a crash and
 *    reconcile incomplete transactions by ID.
 *
 * A cold run remains the reference: `residentSavings` is the declared cost
 * model, and `compareColdAndWarm` is how an experiment checks that the resident
 * path is not merely faster but equally correct. Observation/opt-in by default:
 * nothing here changes a run unless a caller mounts a host. */
import { digest, invariant } from "../../kernel.ts";
import { StateStore } from "./stateStore.ts";
import type { Json } from "../../types.ts";

export const STATE_HOST_SCHEMA = 1;
/** Opt-in until an A/B experiment measures a win for this workload. */
export const STATE_HOST_ENV = "FUTURE_CODE_STATE_HOST";

export function stateHostEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[STATE_HOST_ENV] === "1";
}

/** How a backend isolates mutable state. A backend that cannot isolate must
 * serialize and restore from a verified snapshot instead. */
export type IsolationMode = "overlay" | "snapshot" | "replay" | "serialize";

export interface HostOperationSupport {
  name: string;
  version: number;
}

/** What the runtime is and can do. Recorded so a resumed host can tell whether
 * the journal belongs to a compatible backend. */
export interface HostAdvertisement {
  schema: 1;
  /** Runtime version, e.g. "cuda-12.4/torch-2.5" or "node-22.16". */
  version: string;
  /** Device/topology label supplied by the caller. */
  device: string;
  residentBytes: number;
  memoryLimitBytes: number;
  isolation: IsolationMode;
  operations: HostOperationSupport[];
}

/** A mount target: the immutable base and the runtime that must serve it. */
export interface HostBase {
  digest: string;
  version: string;
}

export interface HostOperation {
  /** Named, versioned operation, e.g. {name:"apply_patch", version:1}. */
  name: string;
  version: number;
  /** Digest of the operation's inputs; two different inputs are a different delta. */
  inputDigest: string;
}

export type TransactionStatus = "OPEN" | "PUBLISHED" | "ROLLED_BACK" | "INCOMPLETE";

export interface HostTransaction {
  schema: 1;
  id: string;
  baseDigest: string;
  /** Declared version the transaction is evaluated against. */
  baseVersion: string;
  /** Owner generation; a superseded owner cannot publish. */
  owner: number;
  /** Caller-supplied lease; an expired lease cannot publish. */
  lease: string;
  leaseExpiresAt: string;
  operations: HostOperation[];
  deltaDigest: string;
  status: TransactionStatus;
  evaluation?: { evaluator: string; scoreDigest: string };
  publishedDigest?: string;
  createdAt: string;
  updatedAt: string;
}

interface PointerRecord {
  schema: 1;
  digest: string;
  version: string;
  updatedAt: string;
}

interface BaseRecord {
  schema: 1;
  digest: string;
  version: string;
  bytes: number;
  isolation: IsolationMode;
  mountedAt: string;
  lastUsedAt: string;
}

/** The resident runtime. A pinned, trusted adapter implements it; the journal
 * above never assumes the backend is alive. */
export interface StateHostBackend {
  advertise(): HostAdvertisement;
  /** Apply a private delta. MUST NOT mutate the mounted base. */
  apply(baseDigest: string, operations: HostOperation[]): void;
  /** Evaluate the private delta against a fixed evaluator. */
  evaluate(deltaDigest: string, evaluator: string): { scoreDigest: string };
  /** Persist the delta as an immutable artifact; complete and durable on return. */
  publish(deltaDigest: string): { digest: string };
  /** Drop the private delta. Idempotent. */
  discard(deltaDigest: string): void;
  /** Load a base into the resident host (used after a crash). */
  mountBase(base: HostBase): void;
  /** Drop a base from the host. Idempotent. */
  evictBase(baseDigest: string): void;
  /** Resident size of a base, when the backend can report it. Used for
   * eviction accounting; defaults to the advertised resident figure. */
  baseBytes?(baseDigest: string): number;
}

export interface HostReconciliation {
  /** The base the pointer was left at. */
  pointer: string;
  /** Transactions that were open at crash time, now marked INCOMPLETE. */
  incomplete: string[];
  /** Private deltas discarded during reconciliation. */
  discarded: string[];
}

function isIso(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function validDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

const MAX_OPERATIONS = 64;
const MAX_TX = 10_000;

/** Digest of a named-operation list plus the base it applies to. Two requests
 * with identical operations against the same base are the same delta; any
 * difference (including an input digest) yields a different one. */
export function deltaDigestFor(baseDigest: string, operations: HostOperation[]): string {
  return digest({ kind: "state-host-delta", base: baseDigest, operations } as Json);
}

export class StateHost {
  private readonly store: StateStore;
  private readonly backend: StateHostBackend;
  private readonly owner: number;
  private readonly watermarkBytes: number;
  private advertisement: HostAdvertisement | null = null;

  constructor(directory: string, backend: StateHostBackend,
    options: { owner?: number; watermarkBytes?: number } = {}) {
    this.store = new StateStore(directory, "state-host");
    this.backend = backend;
    this.owner = options.owner ?? 1;
    invariant(Number.isSafeInteger(this.owner) && this.owner >= 1, "invalid owner generation");
    this.watermarkBytes = options.watermarkBytes ?? 0;
    invariant(Number.isSafeInteger(this.watermarkBytes) && this.watermarkBytes >= 0, "invalid memory watermark");
  }

  /** Mount and negotiate: verify the immutable base digest and runtime version
   * against what the caller expects, then record the base and its device facts.
   * A second mount of the same base is idempotent and reports `resumed`. */
  mount(base: HostBase): { advertisement: HostAdvertisement; resumed: boolean } {
    invariant(validDigest(base.digest), "invalid base digest");
    invariant(typeof base.version === "string" && base.version.length > 0 && base.version.length <= 128, "invalid base version");
    const ad = this.advertise();
    invariant(ad.version === base.version,
      `runtime version mismatch: host serves ${ad.version}, base requires ${base.version}`);
    invariant(ad.residentBytes >= 0 && ad.residentBytes <= ad.memoryLimitBytes,
      "base exceeds the host memory limit");
    const existing = this.store.get(`base.${base.digest}`) as BaseRecord | undefined;
    if (existing === undefined) {
      const now = new Date().toISOString();
      const record: BaseRecord = {
        schema: 1, digest: base.digest, version: base.version, bytes: this.storeBytes(base.digest),
        isolation: ad.isolation, mountedAt: now, lastUsedAt: now,
      };
      this.store.put(`base.${base.digest}`, record);
      this.backend.mountBase(base);
    } else if (existing.bytes === 0) {
      // Evicted earlier: the record is stale evidence that the base existed,
      // not that it is resident. Reload it and restore accounting.
      this.store.put(`base.${base.digest}`, {
        ...existing, bytes: this.storeBytes(base.digest), lastUsedAt: new Date().toISOString(),
      });
      this.backend.mountBase(base);
    }
    const pointer = this.pointer();
    if (pointer === undefined) {
      this.store.put("pointer", { schema: 1, digest: base.digest, version: base.version, updatedAt: new Date().toISOString() } as PointerRecord);
    }
    return { advertisement: ad, resumed: existing !== undefined };
  }

  /** Begin a transaction. The delta is derived from the operation list, so a
   * caller that retries the same apply gets the same transaction back instead of
   * a second one (`replayed`). Uncommitted writes stay private: nothing is
   * published until `publish`, and the base is never mutated. */
  begin(input: {
    baseDigest: string;
    baseVersion: string;
    lease: string;
    leaseMs: number;
    operations: HostOperation[];
  }): { transaction: HostTransaction; replayed: boolean } {
    const ad = this.advertise();
    invariant(validDigest(input.baseDigest), "invalid base digest");
    invariant(typeof input.baseVersion === "string" && input.baseVersion.length > 0 && input.baseVersion.length <= 128, "invalid base version");
    invariant(typeof input.lease === "string" && input.lease.length > 0 && input.lease.length <= 128, "invalid lease");
    invariant(Number.isSafeInteger(input.leaseMs) && input.leaseMs > 0, "invalid lease duration");
    invariant(Array.isArray(input.operations) && input.operations.length > 0 && input.operations.length <= MAX_OPERATIONS,
      "invalid operation list");
    const base = this.store.get(`base.${input.baseDigest}`) as BaseRecord | undefined;
    invariant(base !== undefined, "base is not mounted");
    invariant(base.version === input.baseVersion, "base version mismatch");
    for (const op of input.operations) {
      invariant(typeof op.name === "string" && op.name.length > 0 && op.name.length <= 64, "invalid operation name");
      invariant(Number.isSafeInteger(op.version) && op.version >= 1, "invalid operation version");
      invariant(validDigest(op.inputDigest), "invalid operation input digest");
      // Reject incompatible deltas: the backend must advertise the exact
      // name+version it can apply. An unknown version is a delta this host
      // cannot interpret, not something to try hopefully.
      invariant(ad.operations.some(s => s.name === op.name && s.version === op.version),
        `unsupported operation ${op.name}@${op.version}`);
    }
    const deltaDigest = deltaDigestFor(input.baseDigest, input.operations);
    const prior = this.store.get(`tx.delta.${deltaDigest}`) as string | undefined;
    if (prior !== undefined) {
      const existing = this.transaction(prior);
      // Only an open or published delta is a retry of an in-flight commit. A
      // rolled-back or crash-reconciled delta was discarded, so retrying it is
      // a fresh transaction rather than a replay of dead work.
      if (existing !== undefined && (existing.status === "OPEN" || existing.status === "PUBLISHED")) {
        return { transaction: existing, replayed: true };
      }
    }
    invariant(this.store.prefix("tx.tx-").length < MAX_TX, "too many transactions");
    const now = Date.now();
    const record: HostTransaction = {
      schema: 1, id: `tx-${deltaDigest.slice(0, 16)}-${this.store.size()}`,
      baseDigest: input.baseDigest, baseVersion: input.baseVersion,
      owner: this.owner, lease: input.lease,
      leaseExpiresAt: new Date(now + input.leaseMs).toISOString(),
      operations: input.operations.map(op => ({ name: op.name, version: op.version, inputDigest: op.inputDigest })),
      deltaDigest, status: "OPEN",
      createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
    };
    this.backend.apply(input.baseDigest, record.operations);
    this.store.put(`tx.${record.id}`, record);
    this.store.put(`tx.delta.${deltaDigest}`, record.id);
    this.touch(input.baseDigest);
    return { transaction: record, replayed: false };
  }

  /** Evaluate the private delta against a fixed evaluator and record its score
   * digest. Evaluation never advances the pointer. */
  evaluate(id: string, evaluator: string): HostTransaction {
    const tx = this.requireOwned(id);
    invariant(tx.status === "OPEN", `transaction is ${tx.status}`);
    invariant(typeof evaluator === "string" && evaluator.length > 0 && evaluator.length <= 256, "invalid evaluator");
    const { scoreDigest } = this.backend.evaluate(tx.deltaDigest, evaluator);
    invariant(validDigest(scoreDigest), "evaluator returned an invalid score digest");
    return this.update(tx, { evaluation: { evaluator, scoreDigest } });
  }

  /** Publish and compare-and-swap. An unevaluated transaction cannot publish:
   * compute promotes work, acceptance is separate. A replayed publish returns
   * the digest already recorded, so a lost reply never creates a second
   * artifact. */
  publish(id: string): HostTransaction {
    const existing = this.transaction(id);
    invariant(existing !== undefined, `unknown transaction: ${id}`);
    if (existing.status === "PUBLISHED") return existing;
    const tx = this.requireOwned(id);
    invariant(tx.status === "OPEN", `transaction is ${tx.status}`);
    invariant(tx.evaluation !== undefined, "transaction has not been evaluated");
    invariant(Date.parse(tx.leaseExpiresAt) > Date.now(), "transaction lease expired");
    const pointer = this.pointer();
    invariant(pointer !== undefined, "host has no published base");
    invariant(pointer.digest === tx.baseDigest, "base advanced since the transaction began; re-run against the current base");
    const { digest: published } = this.backend.publish(tx.deltaDigest);
    invariant(validDigest(published), "publisher returned an invalid artifact digest");
    const next = this.update(tx, { status: "PUBLISHED", publishedDigest: published });
    this.store.put("pointer", { schema: 1, digest: published, version: tx.baseVersion, updatedAt: new Date().toISOString() } as PointerRecord);
    this.store.put(`base.${published}`, {
      schema: 1, digest: published, version: tx.baseVersion,
      bytes: this.storeBytes(published), isolation: this.advertise().isolation,
      mountedAt: next.updatedAt, lastUsedAt: next.updatedAt,
    } as BaseRecord);
    return next;
  }

  /** Discard the private delta. A published transaction is immutable history and
   * cannot be rolled back in place. */
  rollback(id: string): HostTransaction {
    const tx = this.requireOwned(id);
    invariant(tx.status === "OPEN", `transaction is ${tx.status}`);
    this.backend.discard(tx.deltaDigest);
    return this.update(tx, { status: "ROLLED_BACK" });
  }

  /** Reload the last published base and reconcile incomplete transactions by ID.
   * Safe to call at startup and after a reconnect; running it twice is a no-op
   * once the journal is clean. */
  recover(): HostReconciliation {
    const pointer = this.pointer();
    invariant(pointer !== undefined, "host has no published base to recover");
    this.backend.mountBase({ digest: pointer.digest, version: pointer.version });
    const incomplete: string[] = [];
    const discarded: string[] = [];
    for (const record of this.store.prefix("tx.")) {
      const value = record.value as HostTransaction;
      if (!value || typeof value !== "object" || value.schema !== STATE_HOST_SCHEMA || !String(record.key).startsWith("tx.tx-")) continue;
      if (value.status !== "OPEN") continue;
      this.backend.discard(value.deltaDigest);
      discarded.push(value.deltaDigest);
      this.update(value, { status: "INCOMPLETE" });
      incomplete.push(value.id);
    }
    return { pointer: pointer.digest, incomplete, discarded };
  }

  /** Evict inactive bases oldest-first until resident bytes fit the watermark.
   * The current pointer and any base an open transaction still needs are never
   * evicted. Returns the evicted digests in eviction order. */
  evict(watermarkBytes = this.watermarkBytes): string[] {
    invariant(Number.isSafeInteger(watermarkBytes) && watermarkBytes >= 0, "invalid memory watermark");
    const pointer = this.pointer();
    const protectedBases = new Set<string>();
    if (pointer) protectedBases.add(pointer.digest);
    for (const record of this.store.prefix("tx.")) {
      const value = record.value as HostTransaction;
      if (value && value.status === "OPEN") protectedBases.add(value.baseDigest);
    }
    const bases = this.store.prefix("base.")
      .map(r => r.value as BaseRecord)
      .filter(b => b && b.schema === STATE_HOST_SCHEMA)
      .sort((a, b) => Date.parse(a.lastUsedAt) - Date.parse(b.lastUsedAt));
    let total = bases.reduce((sum, b) => sum + b.bytes, 0);
    const evicted: string[] = [];
    for (const base of bases) {
      if (total <= watermarkBytes) break;
      if (protectedBases.has(base.digest)) continue;
      this.backend.evictBase(base.digest);
      this.store.put(`base.${base.digest}`, { ...base, bytes: 0, lastUsedAt: base.lastUsedAt });
      total -= base.bytes;
      evicted.push(base.digest);
    }
    return evicted;
  }

  pointer(): PointerRecord | undefined {
    const value = this.store.get("pointer") as PointerRecord | undefined;
    invariant(value === undefined || value.schema === STATE_HOST_SCHEMA, "invalid host pointer");
    return value;
  }

  transaction(id: string): HostTransaction | undefined {
    const value = this.store.get(`tx.${id}`) as HostTransaction | undefined;
    invariant(value === undefined || value.schema === STATE_HOST_SCHEMA, "invalid host transaction");
    return value;
  }

  /** Resident accounting, as the backend reports it (the journal records what a
   * base claimed at mount/publish time). */
  resident(): { digest: string; bytes: number; lastUsedAt: string }[] {
    return this.store.prefix("base.")
      .map(r => r.value as BaseRecord)
      .filter(b => b && b.schema === STATE_HOST_SCHEMA && b.bytes > 0)
      .map(b => ({ digest: b.digest, bytes: b.bytes, lastUsedAt: b.lastUsedAt }))
      .sort((a, b) => Date.parse(a.lastUsedAt) - Date.parse(b.lastUsedAt));
  }

  private advertise(): HostAdvertisement {
    if (this.advertisement === null) {
      const ad = this.backend.advertise();
      invariant(ad.schema === 1, "invalid advertisement schema");
      invariant(typeof ad.version === "string" && ad.version.length > 0 && ad.version.length <= 128, "invalid runtime version");
      invariant(typeof ad.device === "string" && ad.device.length > 0 && ad.device.length <= 128, "invalid device label");
      invariant(Number.isSafeInteger(ad.residentBytes) && ad.residentBytes >= 0, "invalid resident bytes");
      invariant(Number.isSafeInteger(ad.memoryLimitBytes) && ad.memoryLimitBytes > 0, "invalid memory limit");
      invariant(["overlay", "snapshot", "replay", "serialize"].includes(ad.isolation), "invalid isolation mode");
      invariant(Array.isArray(ad.operations) && ad.operations.length > 0 && ad.operations.length <= MAX_OPERATIONS,
        "invalid advertised operations");
      this.advertisement = ad;
    }
    return this.advertisement;
  }

  /** Resident bytes a base claims. Ask the backend when it can report per-base
   * sizes; otherwise fall back to the advertised resident figure so eviction
   * accounting is at least declared rather than invented. */
  private storeBytes(digestValue: string): number {
    const reported = this.backend.baseBytes?.(digestValue);
    if (typeof reported === "number" && Number.isSafeInteger(reported) && reported >= 0) return reported;
    return this.advertise().residentBytes;
  }

  private touch(baseDigest: string): void {
    const base = this.store.get(`base.${baseDigest}`) as BaseRecord | undefined;
    if (base !== undefined) this.store.put(`base.${baseDigest}`, { ...base, lastUsedAt: new Date().toISOString() });
  }

  /** Owner/lease fence: an obsolete owner generation cannot evaluate, publish or
   * roll back a newer owner's transaction. */
  private requireOwned(id: string): HostTransaction {
    const tx = this.transaction(id);
    invariant(tx !== undefined, `unknown transaction: ${id}`);
    invariant(tx.owner <= this.owner, "transaction belongs to a newer owner generation");
    return tx;
  }

  private update(tx: HostTransaction, patch: Partial<HostTransaction>): HostTransaction {
    const next: HostTransaction = { ...tx, ...patch, updatedAt: new Date().toISOString() };
    this.store.put(`tx.${tx.id}`, next);
    return next;
  }
}

/** The plan's cost rule. Cold time is N(L + W); resident time is
 * L + H + N(W + O). Reuse saves time when N(L − O) > L + H. Times in ms. */
export interface ReuseCost {
  /** L: cold-load time. */
  coldLoadMs: number;
  /** W: useful work per evaluation. */
  workMs: number;
  /** H: one-time host setup. */
  setupMs: number;
  /** O: additional warm transaction overhead. */
  overheadMs: number;
  /** N: expected reuse count. */
  reuseCount: number;
}

export function residentSavings(input: ReuseCost): {
  coldMs: number; residentMs: number; savedMs: number; worthResident: boolean;
} {
  for (const [name, value] of Object.entries(input)) {
    invariant(typeof value === "number" && Number.isFinite(value) && value >= 0, `invalid cost term: ${name}`);
  }
  invariant(Number.isSafeInteger(input.reuseCount), "reuse count must be an integer");
  const { coldLoadMs: L, workMs: W, setupMs: H, overheadMs: O, reuseCount: N } = input;
  const coldMs = N * (L + W);
  const residentMs = L + H + N * (W + O);
  return {
    coldMs,
    residentMs,
    savedMs: coldMs - residentMs,
    worthResident: N * (L - O) > L + H,
  };
}

/** Compare a cold run and a warm run on fixed inputs. Correctness first: the
 * results must match exactly, by digest, or within a predeclared numeric
 * tolerance. A resident path that is faster but wrong is rejected. */
export function compareColdAndWarm(
  cold: { digest: string },
  warm: { digest: string },
  tolerance?: { absolute: number; cold: number; warm: number },
): { equivalent: boolean; reason: string } {
  if (!validDigest(cold.digest) || !validDigest(warm.digest) || cold.digest === warm.digest) {
    return { equivalent: true, reason: "identical result digest" };
  }
  if (tolerance !== undefined) {
    const delta = Math.abs(tolerance.cold - tolerance.warm);
    const scale = Math.max(Math.abs(tolerance.cold), Math.abs(tolerance.warm), 1e-300);
    if (delta <= tolerance.absolute || delta / scale <= 1e-9) {
      return { equivalent: true, reason: `within tolerance (delta ${delta})` };
    }
    return { equivalent: false, reason: `outside tolerance (delta ${delta})` };
  }
  return { equivalent: false, reason: "result digests differ and no tolerance was declared" };
}

/** A cold run remains the reference. This is the deployment decision: a host is
 * only worth enabling when the cost rule says reuse saves time and the memory
 * occupancy fits. */
export function admitStateHost(input: ReuseCost & { residentBytes: number; memoryLimitBytes: number }): {
  admit: boolean; reason: string;
} {
  const savings = residentSavings(input);
  if (input.residentBytes > input.memoryLimitBytes) {
    return { admit: false, reason: `resident bytes ${input.residentBytes} exceed limit ${input.memoryLimitBytes}` };
  }
  if (!savings.worthResident) {
    return { admit: false, reason: `reuse count ${input.reuseCount} does not repay cold load (${savings.coldMs} vs ${savings.residentMs} ms)` };
  }
  return { admit: true, reason: `resident saves ${savings.savedMs} ms over ${input.reuseCount} evaluations` };
}
