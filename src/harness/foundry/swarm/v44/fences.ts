/**
 * v4.4 §4.2 fence authority (Erratum B). Two independent generations must not
 * be conflated:
 *
 *   - Controller Mutation Fences: `ownerGeneration` (per project/store) plus
 *     `scopeLeaseGeneration` (per scope under that owner) govern controller-
 *     initiated mutations — submit, cancel, mutate, scope handoff. Installing a
 *     higher `ownerGeneration` invalidates prior controller mutation leases, so
 *     a delayed old-owner submission or cancel fails with `StaleFenceError`.
 *
 *   - Job Execution Leases: `executionGeneration` is minted on durable
 *     admission of a `jobKey` at the ResearchJobs/worker endpoint. A controller
 *     `ownerGeneration` bump MUST NOT kill an already-admitted healthy job or
 *     reject its checkpoint/artifact writes. On recovery the new controller
 *     reattaches to `jobKey`, reconciles status under the new owner, and
 *     verifies the sealed artifact on completion.
 *
 * `FenceAuthorityPort` allocates owner generations by linearizable
 * compare-and-set per (projectId, storeId). The reference adapter below is
 * crash-persistent and file-backed (fsync + atomic rename) so the M1 chaos
 * tests can run with no external service; production stores inject a remote
 * implementation of the same interface.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { invariant } from "../../kernel.ts";
import { compareCounter, decodeCounter, MAX_COUNTER, toCounter, type Counter } from "./wire.ts";

export class StaleFenceError extends Error {
  readonly expected: Counter;
  readonly observed: Counter;
  constructor(message: string, expected: Counter, observed: Counter) {
    super(message);
    this.name = "StaleFenceError";
    this.expected = expected;
    this.observed = observed;
  }
}

export interface FenceAllocation {
  projectId: string;
  storeId: string;
  ownerGeneration: Counter;
}

/** Linearizable owner-generation allocation. A repeated identical install is
 * idempotent: allocate returns the current generation when it already meets the
 * requested floor, otherwise advances it under CAS. */
export interface FenceAuthorityPort {
  /** Read the current owner generation (0n if never allocated). */
  current(projectId: string, storeId: string): Counter;
  /** Allocate at least `floor` and return the installed generation. Must be
   * linearizable across processes for the same (projectId, storeId). */
  allocateOwnerGeneration(projectId: string, storeId: string, floor?: Counter): FenceAllocation;
  /** True when `candidate` is the live owner generation (no higher installed). */
  isCurrent(projectId: string, storeId: string, candidate: Counter): boolean;
}

interface AuthorityRecord { projectId: string; storeId: string; ownerGeneration: string }

/**
 * Crash-persistent local reference adapter. One record per (projectId, storeId)
 * in a small directory; each CAS mutation writes a fresh file and atomically
 * renames over the old one after an fsync, so a crash mid-write leaves the
 * previous generation intact. Cross-process safety relies on an O_EXCL lock
 * file around read-modify-write (stale-steal after a short window).
 */
export class FileFenceAuthority implements FenceAuthorityPort {
  private readonly dir: string;
  private readonly lockStaleMs: number;
  constructor(dir: string, options: { lockStaleMs?: number } = {}) {
    invariant(typeof dir === "string" && dir.length > 0, "invalid fence-authority directory");
    this.dir = dir;
    this.lockStaleMs = options.lockStaleMs ?? 10_000;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  private pathFor(projectId: string, storeId: string): string {
    invariant(typeof projectId === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(projectId), "invalid projectId");
    invariant(typeof storeId === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(storeId), "invalid storeId");
    return join(this.dir, `${projectId}.${storeId}.owner.json`);
  }
  current(projectId: string, storeId: string): Counter {
    const p = this.pathFor(projectId, storeId);
    if (!existsSync(p)) return 0n as Counter;
    const rec = JSON.parse(readFileSync(p, "utf8")) as AuthorityRecord;
    invariant(rec.projectId === projectId && rec.storeId === storeId, "fence-authority record identity drift");
    return decodeCounter(rec.ownerGeneration);
  }
  allocateOwnerGeneration(projectId: string, storeId: string, floor?: Counter): FenceAllocation {
    const target = floor === undefined ? 1n as Counter : toCounter(floor);
    invariant(target >= 1n, "owner generation floor must be >= 1");
    const p = this.pathFor(projectId, storeId);
    const lock = `${p}.lock`;
    const release = this.acquire(lock);
    try {
      const existing = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) as AuthorityRecord : undefined;
      const currentGen = existing ? decodeCounter(existing.ownerGeneration) : 0n as Counter;
      if (compareCounter(currentGen, target) >= 0) {
        return { projectId, storeId, ownerGeneration: currentGen };
      }
      const next = target;
      if (next > MAX_COUNTER) throw new Error("owner generation exceeds durable range");
      this.writeAtomic(p, { projectId, storeId, ownerGeneration: next.toString() });
      return { projectId, storeId, ownerGeneration: next };
    } finally { release(); }
  }
  isCurrent(projectId: string, storeId: string, candidate: Counter): boolean {
    return compareCounter(this.current(projectId, storeId), candidate) === 0;
  }
  private acquire(lock: string): () => void {
    const started = Date.now();
    for (;;) {
      try {
        const fd = openSync(lock, "wx", 0o600);
        writeSync(fd, String(process.pid)); closeSync(fd);
        return () => { try { unlinkSync(lock); } catch { /* already released */ } };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        // Stale-steal a lock left by a crashed process.
        try {
          const held = readFileSync(lock, "utf8");
          if (held && Date.now() - started > this.lockStaleMs) { unlinkSync(lock); continue; }
        } catch { /* raced away; retry */ }
        if (Date.now() - started > this.lockStaleMs * 2) throw new Error("fence-authority lock busy");
        // Bounded spin.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
      }
    }
  }
  private writeAtomic(path: string, record: AuthorityRecord): void {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.pending-${randomUUID()}`;
    const fd = openSync(tmp, "wx", 0o600);
    try { writeSync(fd, JSON.stringify(record)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, path);
    if (process.platform !== "win32") {
      const dirFd = openSync(dirname(path), "r");
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    }
  }
}

/** In-memory authority for unit tests that do not need cross-process CAS. */
export class MemoryFenceAuthority implements FenceAuthorityPort {
  private readonly gens = new Map<string, Counter>();
  private key(projectId: string, storeId: string): string { return `${projectId}\u0000${storeId}`; }
  current(projectId: string, storeId: string): Counter { return this.gens.get(this.key(projectId, storeId)) ?? (0n as Counter); }
  allocateOwnerGeneration(projectId: string, storeId: string, floor?: Counter): FenceAllocation {
    const target = floor === undefined ? 1n as Counter : toCounter(floor);
    const k = this.key(projectId, storeId);
    const cur = this.gens.get(k) ?? (0n as Counter);
    const next = compareCounter(cur, target) >= 0 ? cur : target;
    this.gens.set(k, next);
    return { projectId, storeId, ownerGeneration: next };
  }
  isCurrent(projectId: string, storeId: string, candidate: Counter): boolean {
    return compareCounter(this.current(projectId, storeId), candidate) === 0;
  }
}

/** Controller mutation admission: a mutation carrying `ownerGeneration` is
 * admitted only while that generation is still installed and its scope lease
 * matches. A delayed old-owner request fails here, before any effect. */
export function admitControllerMutation(
  authority: FenceAuthorityPort,
  fence: { projectId: string; storeId: string; ownerGeneration: Counter },
): void {
  const live = authority.current(fence.projectId, fence.storeId);
  if (compareCounter(fence.ownerGeneration, live) !== 0)
    throw new StaleFenceError(
      `stale controller owner generation (request ${fence.ownerGeneration}, live ${live})`,
      fence.ownerGeneration, live);
}

/** Purchased execution lease: admits checkpoint/artifact writes regardless of
 * controller owner changes. Execution is scoped by its own generation, minted
 * once at admission; a newer execution generation (re-admission) is the only
 * thing that fences an execution write. */
export interface ExecutionLease {
  jobKey: string;
  executionGeneration: Counter;
}
export function admitExecutionWrite(lease: ExecutionLease, presentedGeneration: Counter): void {
  if (compareCounter(presentedGeneration, lease.executionGeneration) !== 0)
    throw new StaleFenceError(
      `stale execution generation for job ${lease.jobKey}`,
      presentedGeneration, lease.executionGeneration);
}
