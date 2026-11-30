/**
 * Three-clock liveness — decide a flat score's meaning before retiring.
 *
 * Gap: K4 `ProgressEvaluator` sees one unmet obligation, no evidence change and
 * a tool call, and cannot tell idle polish from a healthy job awaiting its first
 * scheduled score. In the 6-cycle probe both returned FORCE_INSIGHT_REFRAME at
 * cycle 3 and HALT_DIMINISHING_RETURNS at cycle 6.
 *
 * This module answers the question K4 cannot: is the branch idle, waiting on
 * measured compute, late on a measurement, or genuinely flat? It is a pure
 * function of the three clocks plus the job state; `ProgressEvaluator` consumes
 * `measurementStatus`, never the other way round.
 */
import { invariant } from "../foundry/kernel.ts";
import type { BranchClocks, LivenessAction } from "./types.ts";

export const CLOCK_SCHEMA = 1;
/** A branch with no host contact for this long is presumed dead. */
export const HOST_CONTACT_STALE_MS = 30 * 60_000;
/** How far past a due measurement counts as "overdue" rather than "pending". */
export const MEASUREMENT_GRACE_MS = 5 * 60_000;

export type MeasurementStatus =
  | "idle_runnable"
  | "running_not_due"
  | "measurement_overdue"
  | "result_improved_or_regressed"
  | "result_flat"
  | "transport_unknown"
  | "complete";

export interface LivenessDecision {
  measurementStatus: MeasurementStatus;
  action: LivenessAction;
  /** True when drift/retirement logic may act on this branch. */
  actionable: boolean;
  reason: string;
}

function valid(clocks: BranchClocks): void {
  invariant(Number.isFinite(clocks.lastHostContactMs), "invalid host-contact clock");
  invariant(Number.isFinite(clocks.lastExecutionEventMs), "invalid execution clock");
  invariant(clocks.nextMeasurementDueMs === undefined || Number.isFinite(clocks.nextMeasurementDueMs),
    "invalid measurement deadline");
  invariant(Number.isFinite(clocks.nowMs), "invalid host clock");
}

/**
 * Decide what a flat score means. `result` carries the latest comparable
 * measurement when one exists; `complete` marks the verified-completion gate.
 */
export function threeClockDecision(
  clocks: BranchClocks,
  result?: { delta: number; comparable: boolean },
  complete = false,
): LivenessDecision {
  valid(clocks);
  if (complete) return { measurementStatus: "complete", action: "verify_completion", actionable: true,
    reason: "objective obligations and independent verification are satisfied" };

  const job = clocks.jobState ?? "none";
  if (job === "unknown") return { measurementStatus: "transport_unknown", action: "reconcile", actionable: false,
    reason: "submission or transport outcome is unknown; reconcile before any relaunch" };

  if (job === "running" || job === "queued") {
    if (clocks.nextMeasurementDueMs === undefined || clocks.nowMs < clocks.nextMeasurementDueMs)
      return { measurementStatus: "running_not_due", action: "release_slot", actionable: false,
        reason: "a healthy job owns the step; the score is not due yet" };
    return { measurementStatus: "measurement_overdue", action: "request_measurement", actionable: false,
      reason: "the scheduled score is late; evaluate the latest complete checkpoint" };
  }

  if (clocks.nextMeasurementDueMs !== undefined && clocks.nowMs > clocks.nextMeasurementDueMs + MEASUREMENT_GRACE_MS)
    return { measurementStatus: "measurement_overdue", action: "record_cause", actionable: false,
      reason: "no job is running and no measurement arrived; record the cause, wake time and deadline" };

  if (result && result.comparable) {
    if (result.delta > 0 || result.delta < 0)
      return { measurementStatus: "result_improved_or_regressed", action: "apply_delta", actionable: true,
        reason: `comparable delta ${result.delta}` };
    return { measurementStatus: "result_flat", action: "review_branch", actionable: true,
      reason: "comparable result is flat; consult flat caps before retiring" };
  }

  const stale = clocks.nowMs - clocks.lastHostContactMs >= HOST_CONTACT_STALE_MS;
  return { measurementStatus: "idle_runnable", action: stale ? "record_cause" : "await", actionable: !stale,
    reason: stale ? "no host contact and nothing runnable is recorded" : "runnable work exists; no measurement is due" };
}

/** Map a decision onto the K4 lifecycle so a waiting job is never reframed. */
export function k4InputFromStatus(status: MeasurementStatus): {
  suppressReframe: boolean;
  epistemicDisambiguation: boolean;
} {
  return {
    suppressReframe: status === "running_not_due" || status === "measurement_overdue" || status === "transport_unknown",
    epistemicDisambiguation: status === "result_improved_or_regressed",
  };
}
