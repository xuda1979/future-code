/**
 * Long-project anti-drift family: shared types and feature flags.
 *
 * Every mechanism here is a pure, deterministic function over persisted
 * records: no judge model, no token spend, no wall-clock guess. They exist to
 * close the failure mode where a worker edits an allowed file and passes local
 * tests for hours without launching the next experiment.
 *
 * Default OFF. `FUTURE_CODE_LONG_PROJECT` is a comma-separated feature list;
 * an empty or absent value leaves the runtime exactly as before. Features
 * ship `shadow` first and are promoted only after a paired experiment
 * (see docs/long-project/PLAN.md).
 */

export type LongProjectFeature =
  | "objective_handoff"
  | "drift_guard"
  | "lease_retirement"
  | "flat_cap"
  | "falsified_ledger"
  | "import_closure"
  | "rung_gate"
  | "crystal_tiers";

export const LONG_PROJECT_FEATURES: readonly LongProjectFeature[] = [
  "objective_handoff", "drift_guard", "lease_retirement", "flat_cap",
  "falsified_ledger", "import_closure", "rung_gate", "crystal_tiers",
];

export const LONG_PROJECT_ENV = "FUTURE_CODE_LONG_PROJECT";
/** Shadow arm: compute and journal decisions without interrupting the worker. */
export const LONG_PROJECT_SHADOW_ENV = "FUTURE_CODE_LONG_PROJECT_SHADOW";

/** Parse the feature list; unknown names are ignored (fail-open). */
export function parseLongProjectFeatures(raw: string | undefined): Set<LongProjectFeature> {
  const out = new Set<LongProjectFeature>();
  if (!raw) return out;
  for (const part of raw.split(",")) {
    const name = part.trim() as LongProjectFeature;
    if ((LONG_PROJECT_FEATURES as readonly string[]).includes(name)) out.add(name);
  }
  return out;
}

export function shadowMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[LONG_PROJECT_SHADOW_ENV] === "1";
}

export type DriftMode = "off" | "shadow" | "hard";

/** Resolve drift mode from the feature set plus shadow switch. */
export function driftMode(features: Set<LongProjectFeature>, shadow: boolean): DriftMode {
  if (!features.has("drift_guard")) return "off";
  return shadow ? "shadow" : "hard";
}

/** Time attribution classes. Only `direct` and post-hoc confirmed
 *  `prerequisite` time is credited; everything else is drift or external. */
export type TimeClass =
  | "direct"
  | "prerequisite"
  | "exploration"
  | "unrelated"
  | "compute_wait"
  | "external_wait"
  | "unattributed";

export const DRIFT_CLASSES: readonly TimeClass[] = ["exploration", "unrelated", "unattributed"];
export const EXTERNAL_CLASSES: readonly TimeClass[] = ["compute_wait", "external_wait"];

/** One attributed interval on the agent-controlled critical path. */
export interface AttributedInterval {
  class: TimeClass;
  startMs: number;
  endMs: number;
  /** For prerequisite intervals: did the consumer pass the blocked point? */
  consumed?: boolean;
}

export interface DriftShare {
  /** avoidable indirect + unattributed active milliseconds. */
  driftMs: number;
  /** agent-controlled critical-path milliseconds (excludes external waits). */
  controlledMs: number;
  /** driftMs / controlledMs, 0 when the denominator is empty. */
  share: number;
  byClass: Record<TimeClass, number>;
}

/** Persisted identity of one research branch, for flat-score caps. */
export interface BranchIdentity {
  subgoalId: string;
  hypothesisId: string;
  /** Digest of the change under test; a different change is a new trial. */
  changeDigest: string;
}

/** One comparable evaluation. */
export interface ComparableEvaluation extends BranchIdentity {
  /** Signed delta in frozen metric direction (positive = improvement). */
  delta: number;
  /** True when the run was a deliberate recovery of the incumbent. */
  recovery?: boolean;
  at: string;
}

export type FlatVerdict =
  | { retire: false; reason: string }
  | { retire: true; level: "hypothesis" | "subgoal"; flatTrials: number; reason: string };

/** Three-clock liveness inputs (one branch). */
export interface BranchClocks {
  /** Last time the host actually heard from the worker/lease. */
  lastHostContactMs: number;
  /** Last meaningful execution event or checkpoint. */
  lastExecutionEventMs: number;
  /** Deadline for the next comparable measurement; undefined = none due. */
  nextMeasurementDueMs?: number;
  /** Current durable job state, if any. */
  jobState?: "none" | "queued" | "running" | "succeeded" | "failed" | "unknown";
  nowMs: number;
}

export type LivenessAction =
  | "release_slot"
  | "request_measurement"
  | "record_cause"
  | "apply_delta"
  | "review_branch"
  | "reconcile"
  | "await"
  | "verify_completion";

/** One retired hypothesis/candidate record in the planner projection. */
export interface FalsifiedEntry {
  epoch: number;
  hypothesisId: string;
  changeDigest: string;
  /** Signed delta of the best comparable run for this change. */
  comparableDelta: number;
  failureReason: string;
}
