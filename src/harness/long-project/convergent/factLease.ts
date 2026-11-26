/**
 * fact_lease — assertion freeze (conditional forgetting).
 *
 * Gap: isolated workers re-verify the same operational facts on every mission:
 * is the cluster reachable, is the dataset digest unchanged, is the accelerator
 * environment ready, is there disk space. Each repeat probe costs a real tool
 * execution, real latency and real context bytes — for a fact the host already
 * verified minutes ago and that has not changed.
 *
 * This module caches verified facts with explicit invalidation triggers and lets
 * the admission path short-circuit a redundant probe in 0 ms. It is pure: a
 * lease is a record, a lookup is a function of that record plus a small set of
 * host-provided invalidation signals (elapsed time, changed watched files,
 * error codes seen since the fact was recorded).
 *
 * Conditional forgetting is deliberate: a fact that *can* be invalidated is not
 * forgotten, it is *leased*. When a trigger fires the lease drops and the next
 * probe runs for real.
 */
import { invariant } from "../../foundry/kernel.ts";

export const FACT_LEASE_SCHEMA = 1;

export interface FactLease {
  /** Stable key, e.g. "ssh_target_alive:cluster_A" or "dataset_sha256:split_v1". */
  key: string;
  /** The verified value (compact; injected as a FrozenFacts line). */
  value: string;
  /** When the fact was verified (ms). */
  verifiedAtMs: number;
  /** Age bound; undefined = no time-based expiry. */
  ttlMs?: number;
  /** Files whose content hash, if changed, invalidates the fact. */
  watchedFileHashes?: Record<string, string>;
  /** Error codes that, once observed after verification, invalidate the fact. */
  invalidatingErrorCodes?: string[];
}

export interface FactLeaseStoreState {
  schema: 1;
  leases: Record<string, FactLease>;
}

export function emptyFactStore(): FactLeaseStoreState {
  return { schema: FACT_LEASE_SCHEMA, leases: {} };
}

/** Validate a persisted store; anything unrecognised degrades to "no facts",
 *  never to a corrupt record that could short-circuit a real probe. */
export function restoreFactStore(value: unknown): FactLeaseStoreState {
  const s = value as FactLeaseStoreState | undefined;
  if (!s || s.schema !== FACT_LEASE_SCHEMA || typeof s !== "object" || !s.leases) return emptyFactStore();
  const leases: Record<string, FactLease> = {};
  for (const [key, lease] of Object.entries(s.leases)) {
    if (isLease(key, lease)) leases[key] = lease;
  }
  return { schema: FACT_LEASE_SCHEMA, leases };
}

function isLease(key: string, lease: unknown): lease is FactLease {
  const l = lease as FactLease | undefined;
  return !!l && typeof l === "object" && l.key === key && typeof l.value === "string" &&
    Number.isFinite(l.verifiedAtMs);
}

export interface ObserveContext {
  nowMs: number;
  /** Current content hashes of any watched files the host could read. A missing
   *  watched file counts as changed (conservative). */
  liveFileHashes?: Record<string, string>;
  /** Error codes observed anywhere since verification of this lease. */
  seenErrorCodes?: readonly string[];
}

export type LeaseStatus =
  | { valid: true; value: string }
  | { valid: false; reason: "absent" | "expired" | "watched-changed" | "error-invalidated" };

/** Decide whether a lease still holds, given host signals. Pure. */
export function leaseStatus(lease: FactLease | undefined, ctx: ObserveContext): LeaseStatus {
  if (!lease) return { valid: false, reason: "absent" };
  if (lease.ttlMs !== undefined) {
    invariant(Number.isFinite(lease.ttlMs) && lease.ttlMs >= 0, "invalid lease ttl");
    if (ctx.nowMs - lease.verifiedAtMs >= lease.ttlMs) return { valid: false, reason: "expired" };
  }
  if (lease.watchedFileHashes) {
    const live = ctx.liveFileHashes ?? {};
    for (const [path, hash] of Object.entries(lease.watchedFileHashes)) {
      if (live[path] !== hash) return { valid: false, reason: "watched-changed" };
    }
  }
  if (lease.invalidatingErrorCodes?.length && ctx.seenErrorCodes?.length) {
    const seen = new Set(ctx.seenErrorCodes);
    if (lease.invalidatingErrorCodes.some(code => seen.has(code))) return { valid: false, reason: "error-invalidated" };
  }
  return { valid: true, value: lease.value };
}

/** Record/refresh a verified fact. */
export function recordFact(state: FactLeaseStoreState, lease: FactLease): FactLeaseStoreState {
  invariant(state.schema === FACT_LEASE_SCHEMA, "invalid fact store");
  invariant(typeof lease.key === "string" && lease.key.length > 0 && lease.key.length <= 256, "invalid fact key");
  invariant(typeof lease.value === "string" && lease.value.length <= 2048, "invalid fact value");
  invariant(Number.isFinite(lease.verifiedAtMs), "invalid fact time");
  return { ...state, leases: { ...state.leases, [lease.key]: { ...lease } } };
}

/** Drop a lease by key (e.g. an explicit invalidation). */
export function dropFact(state: FactLeaseStoreState, key: string): FactLeaseStoreState {
  if (!(key in state.leases)) return state;
  const leases = { ...state.leases };
  delete leases[key];
  return { ...state, leases };
}

/** Sweep all leases against host signals, returning the surviving store and the
 *  keys that were dropped (so the journal can record each expiry). */
export function sweepStore(state: FactLeaseStoreState, ctx: ObserveContext): {
  state: FactLeaseStoreState;
  dropped: Array<{ key: string; reason: string }>;
} {
  const leases: Record<string, FactLease> = {};
  const dropped: Array<{ key: string; reason: string }> = [];
  for (const [key, lease] of Object.entries(state.leases)) {
    const status = leaseStatus(lease, ctx);
    if (status.valid) leases[key] = lease;
    else dropped.push({ key, reason: status.reason });
  }
  return { state: { schema: FACT_LEASE_SCHEMA, leases }, dropped };
}

/** Map a tool call to the fact key it would re-verify, if any. The host
 *  registers these mappings; core never hard-codes a domain command. A mapping
 *  is `{ tool, match, keyOf }` where match tests the arguments. */
export interface ProbeMapping {
  tool: string;
  /** Returns the fact key if this call is a redundant probe of it, else null. */
  keyOf: (args: Record<string, unknown>) => string | null;
}

/** If `call` re-verifies a currently-valid fact, return the cached value so the
 *  admission path can short-circuit it. Pure; no execution. */
export function shortCircuit(input: {
  call: { name: string; arguments: Record<string, unknown> };
  mappings: readonly ProbeMapping[];
  state: FactLeaseStoreState;
  ctx: ObserveContext;
}): { shortCircuited: false } | { shortCircuited: true; key: string; value: string } {
  for (const mapping of input.mappings) {
    if (mapping.tool !== input.call.name) continue;
    const key = mapping.keyOf(input.call.arguments);
    if (!key) continue;
    const status = leaseStatus(input.state.leases[key], input.ctx);
    if (status.valid) return { shortCircuited: true, key, value: status.value };
  }
  return { shortCircuited: false };
}

/** Render the compact FrozenFacts block injected into worker prompts. Only
 *  currently-valid leases appear; bounded to `maxBytes`. */
export function renderFrozenFacts(state: FactLeaseStoreState, ctx: ObserveContext, maxBytes = 512): string {
  const lines: string[] = [];
  for (const lease of Object.values(state.leases).sort((a, b) => a.key.localeCompare(b.key))) {
    const status = leaseStatus(lease, ctx);
    if (!status.valid) continue;
    lines.push(`${lease.key} = ${status.value}`);
  }
  if (!lines.length) return "";
  let text = `FROZEN FACTS (verified; do not re-probe):\n${lines.join("\n")}`;
  while (Buffer.byteLength(text) > maxBytes && lines.length > 1) {
    lines.pop();
    text = `FROZEN FACTS (verified; do not re-probe):\n${lines.join("\n")}`;
  }
  return text.length > maxBytes ? text.slice(0, maxBytes) : text;
}
