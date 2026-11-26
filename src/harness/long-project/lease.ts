/**
 * lease_retirement — non-renewable worker budget.
 *
 * Gap: "renew on fresh evidence" is self-defeating. Every yak-shave produces
 * "fresh evidence"; a worker chasing a peripheral quirk renews indefinitely and
 * never returns control to the scheduler. This module makes the budget final.
 *
 * A validated command may be detached into a zero-token ResearchJobs lease;
 * that does not extend the worker's own budget. At exhaustion the worker
 * retires its raw context and the host re-admits against the objective frame.
 * There is no `renew`.
 */
import { invariant } from "../foundry/kernel.ts";

export const LEASE_SCHEMA = 1;
export const DEFAULT_LEASE_TURNS = 20;
export const DEFAULT_LEASE_ACTIVE_MS = 20 * 60_000;

export interface LeaseConfig {
  maxTurns: number;
  maxActiveMs: number;
}

export const DEFAULT_LEASE: LeaseConfig = {
  maxTurns: DEFAULT_LEASE_TURNS,
  maxActiveMs: DEFAULT_LEASE_ACTIVE_MS,
};

export interface LeaseUsage {
  schema: 1;
  turns: number;
  activeMs: number;
  /** True once the worker detached a validated command to a durable job. */
  detachedJob: boolean;
}

export type LeaseOutcome =
  | { kind: "active"; remainingTurns: number; remainingMs: number }
  | { kind: "exhausted"; reason: "turns" | "active_ms"; outcome: "PARTIAL_EVIDENCE" | "BLOCKER" | "CANARY_DETACHED" };

export function emptyLeaseUsage(): LeaseUsage {
  return { schema: LEASE_SCHEMA, turns: 0, activeMs: 0, detachedJob: false };
}

/** Consume one turn against the budget. Returns the outcome after the turn. */
export function spendTurn(usage: LeaseUsage, config: LeaseConfig = DEFAULT_LEASE): LeaseOutcome {
  ensure(usage, config);
  const next = { turns: usage.turns + 1 };
  return finish(usage, next, config);
}

/** Add measured active time (host-measured only, never model claims). */
export function spendActiveTime(usage: LeaseUsage, activeMs: number, config: LeaseConfig = DEFAULT_LEASE): LeaseOutcome {
  ensure(usage, config);
  invariant(Number.isFinite(activeMs) && activeMs >= 0, "invalid active time");
  return finish(usage, { activeMs: usage.activeMs + activeMs }, config);
}

/** Record a detached durable job. Does not extend turns or active time. */
export function detachJob(usage: LeaseUsage): void {
  invariant(usage.schema === LEASE_SCHEMA, "invalid lease usage");
  usage.detachedJob = true;
}

function ensure(usage: LeaseUsage, config: LeaseConfig): void {
  invariant(usage && usage.schema === LEASE_SCHEMA, "invalid lease usage");
  invariant(Number.isSafeInteger(usage.turns) && usage.turns >= 0, "invalid lease turns");
  invariant(Number.isFinite(usage.activeMs) && usage.activeMs >= 0, "invalid lease active time");
  invariant(Number.isSafeInteger(config.maxTurns) && config.maxTurns >= 1, "invalid lease turn budget");
  invariant(Number.isFinite(config.maxActiveMs) && config.maxActiveMs >= 1, "invalid lease time budget");
}

function finish(usage: LeaseUsage, patch: Partial<LeaseUsage>, config: LeaseConfig): LeaseOutcome {
  const turns = patch.turns ?? usage.turns;
  const activeMs = patch.activeMs ?? usage.activeMs;
  invariant(turns <= config.maxTurns + 1, "lease turn budget exceeded without retirement");
  usage.turns = Math.min(turns, config.maxTurns);
  usage.activeMs = Math.min(activeMs, config.maxActiveMs);
  // A 20-turn budget allows 20 turns; the host retires at the end of the
  // 20th rather than letting a 21st start.
  if (turns >= config.maxTurns) return exhausted("turns");
  if (activeMs >= config.maxActiveMs) return exhausted("active_ms");
  return { kind: "active", remainingTurns: config.maxTurns - turns, remainingMs: config.maxActiveMs - activeMs };
}

function exhausted(reason: "turns" | "active_ms"): LeaseOutcome {
  return { kind: "exhausted", reason, outcome: "PARTIAL_EVIDENCE" };
}

/**
 * Classify what a retired worker has to hand back. A retired worker that
 * produced a blocker witness or detached a validated job says so; anything
 * else is partial evidence, which the host re-evaluates against the frame.
 */
export function retirementOutcome(input: {
  hasBlockerWitness: boolean;
  detachedValidatedJob: boolean;
}): "PARTIAL_EVIDENCE" | "BLOCKER" | "CANARY_DETACHED" {
  if (input.hasBlockerWitness) return "BLOCKER";
  if (input.detachedValidatedJob) return "CANARY_DETACHED";
  return "PARTIAL_EVIDENCE";
}
