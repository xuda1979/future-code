/**
 * Resource leases (Tier-0, spec §3.2 "Leases"): namespaced holders with
 * expiries, recorded in the state store so a fenced-off or crashed holder can
 * be detected and its resource taken over. The registry records lease state;
 * it does not fence, kill, or schedule.
 *
 * Stale-steal semantics mirror the TaskQueue claim lock: an expired lease is
 * taken over by the next acquirer, and a lease whose holder never refreshes
 * beyond its expiry is reported as expired (never silently renewed).
 */
import { invariant, StateStore } from "./stateStore.ts";

export const LEASE_SCHEMA = 1;
/** Default lease duration when the caller does not specify one. */
export const DEFAULT_LEASE_MS = 30_000;
const MAX_LEASES = 10_000;

export interface LeaseEntry {
  schema: 1;
  leaseId: string;
  /** What the lease guards (workspace path, resource name). */
  resource: string;
  holder: string;
  expiresAtMs: number;
  issuedAtIso: string;
  /** Optional reason recorded at acquisition for auditing. */
  purpose?: string;
}

export interface LeaseClaim {
  claimed: LeaseEntry | null;
  /** Why nothing was claimed: "held" (not expired), "taken" (race-lost), or
   * "lock-busy". */
  reason?: "held" | "taken" | "lock-busy";
}

function keyFor(resource: string): string { return `lease.${resource}`; }

export class LeaseRegistry {
  private readonly store: StateStore;

  constructor(directory: string) {
    invariant(typeof directory === "string" && directory.length > 0, "invalid leases directory");
    this.store = new StateStore(directory, "leases");
  }

  /** Acquire an exclusive lease on a resource for a holder. An expired lease
   * held by another holder is stolen; a live lease is refused. Returns null
   * when the lease is live and held by someone else. */
  acquire(resource: string, holder: string, options: { durationMs?: number; purpose?: string; now?: number } = {}): LeaseEntry | null {
    invariant(typeof resource === "string" && resource.length > 0 && resource.length <= 256 && !resource.includes("\n"), "invalid lease resource");
    invariant(typeof holder === "string" && holder.length > 0 && holder.length <= 128, "invalid lease holder");
    const durationMs = options.durationMs ?? DEFAULT_LEASE_MS;
    invariant(Number.isSafeInteger(durationMs) && durationMs > 0, "invalid lease duration");
    const now = options.now ?? Date.now();
    const existing = this.store.get(keyFor(resource)) as LeaseEntry | undefined;
    if (existing !== undefined && existing.expiresAtMs > now) return null;
    invariant(this.count() < MAX_LEASES, "lease registry exceeds bound");
    const entry: LeaseEntry = {
      schema: 1,
      leaseId: leaseIdFor(resource, holder, now),
      resource,
      holder,
      expiresAtMs: now + durationMs,
      issuedAtIso: new Date(now).toISOString(),
    };
    if (options.purpose !== undefined) {
      invariant(typeof options.purpose === "string" && options.purpose.length <= 512, "invalid lease purpose");
      entry.purpose = options.purpose;
    }
    this.store.put(keyFor(resource), entry);
    return entry;
  }

  /** Extend a lease the caller already holds. Returns null when the lease was
   * lost (expired mid-flight or re-acquired by someone else). */
  refresh(resource: string, holder: string, options: { durationMs?: number; now?: number } = {}): LeaseEntry | null {
    const entry = this.get(resource);
    if (entry === undefined || entry.holder !== holder) return null;
    const durationMs = options.durationMs ?? DEFAULT_LEASE_MS;
    const now = options.now ?? Date.now();
    const extended: LeaseEntry = { ...entry, expiresAtMs: now + durationMs };
    this.store.put(keyFor(resource), extended);
    return extended;
  }

  /** Relinquish a lease. Only the current holder may release; a lost lease is
   * a no-op so a fenced holder cannot clobber a new owner. */
  release(resource: string, holder: string): boolean {
    const entry = this.get(resource);
    if (entry === undefined || entry.holder !== holder) return false;
    const released: LeaseEntry = { ...entry, expiresAtMs: 0 };
    this.store.put(keyFor(resource), released);
    return true;
  }

  get(resource: string): LeaseEntry | undefined {
    return this.store.get(keyFor(resource)) as LeaseEntry | undefined;
  }

  /** True when the resource currently has a live, unexpired lease. */
  isHeld(resource: string, now = Date.now()): boolean {
    const entry = this.get(resource);
    return entry !== undefined && entry.expiresAtMs > now;
  }

  /** All leases (live and expired) for inspection. */
  list(): LeaseEntry[] {
    return this.store.prefix("lease.")
      .map(r => r.value as LeaseEntry)
      .sort((a, b) => a.resource.localeCompare(b.resource));
  }

  count(): number { return this.store.prefix("lease.").length; }
}

function leaseIdFor(resource: string, holder: string, now: number): string {
  const safe = resource.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 48) || "lease";
  return `${safe}.${now.toString(36)}.${holder.slice(0, 16)}`;
}
