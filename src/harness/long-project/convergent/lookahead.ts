/**
 * lookahead — System-1/System-2 cognitive switch and epoch postmortem.
 *
 * Gap: running a deep multi-candidate lookahead on every dispatch is a
 * bureaucracy tax — K candidates × H horizons of token spend to pick a step a
 * 0-turn crystal could have executed. Running it on *none* wastes the moments
 * where a wrong commit is expensive. The split is a pure predicate:
 *
 *   System 1 (≥90%):  direct crystal / bounded planner step. Default.
 *   System 2 (≤10%):  K≤3 candidates, H≤2 read-only rollout, 8192-token cap —
 *                     ONLY on four kernel triggers.
 *
 * The epoch postmortem is likewise bounded: one audit turn, structured artifacts
 * only (a FalsifiedLedger entry, a scopeExclusion, a canary threshold, a
 * CrystalSpec) — never free prose. Pure classification; the caller runs the turn.
 */
import { invariant } from "../../foundry/kernel.ts";

export const LOOKAHEAD_SCHEMA = 1;
export const SYSTEM2_MAX_CANDIDATES = 3;
export const SYSTEM2_MAX_HORIZON = 2;
export const SYSTEM2_TOKEN_CEILING = 8192;
/** Fraction of dispatches that may run System 2 before the kernel throttles it. */
export const SYSTEM2_MAX_SHARE = 0.10;

export type SystemTrigger =
  | "DAY0_LOCK"
  | "EPOCH_PIVOT"
  | "RUNG2_COMPUTE"
  | "ENDGAME_CRUNCH";

export interface LookaheadInput {
  /** First dispatch of a goal: contract + baseline lock. */
  day0Lock?: boolean;
  /** A hypothesis branch just retired and the epoch is pivoting. */
  epochPivot?: boolean;
  /** Allocated device-hours on an expensive (Rung ≥2) run for this step. */
  rung2DeviceHours?: number;
  /** Current phase / τ for the endgame check. */
  tauValue: number;
  /** Open hard-goal assertions exist (nothing is verified yet). */
  openHardGoal?: boolean;
}

export interface LookaheadDecision {
  system: 1 | 2;
  trigger?: SystemTrigger;
  /** Bounded parameters when System 2 fires. */
  budget?: { maxCandidates: number; maxHorizon: number; tokenCeiling: number };
  reason: string;
}

/** Rung-2 device-hours above which a lookahead is worth its tokens. */
export const RUNG2_HOURS_TRIGGER = 2;
/** τ at/below which the endgame crunch trigger fires. */
export const ENDGAME_CRUNCH_TAU = 0.30;

/** Decide System 1 vs System 2 for one dispatch. Pure. */
export function classifyDispatch(input: LookaheadInput): LookaheadDecision {
  invariant(Number.isFinite(input.tauValue) && input.tauValue >= 0 && input.tauValue <= 1, "tau must be in [0,1]");
  const trigger = pickTrigger(input);
  if (!trigger) return { system: 1, reason: "routine dispatch; 0-turn crystal or bounded planner step" };
  return {
    system: 2,
    trigger,
    budget: { maxCandidates: SYSTEM2_MAX_CANDIDATES, maxHorizon: SYSTEM2_MAX_HORIZON, tokenCeiling: SYSTEM2_TOKEN_CEILING },
    reason: `System 2 on ${trigger}: K≤${SYSTEM2_MAX_CANDIDATES}, H≤${SYSTEM2_MAX_HORIZON}, ≤${SYSTEM2_TOKEN_CEILING} tokens`,
  };
}

function pickTrigger(input: LookaheadInput): SystemTrigger | undefined {
  if (input.day0Lock) return "DAY0_LOCK";
  if (input.epochPivot) return "EPOCH_PIVOT";
  if (input.rung2DeviceHours !== undefined && input.rung2DeviceHours > RUNG2_HOURS_TRIGGER) return "RUNG2_COMPUTE";
  if (input.tauValue <= ENDGAME_CRUNCH_TAU && input.openHardGoal) return "ENDGAME_CRUNCH";
  return undefined;
}

/**
 * Share governor: even when every dispatch *qualifies*, System 2 may not exceed
 * the share budget. Callers pass running counts; this returns whether the next
 * qualifying dispatch may still fire System 2. Keeps the ≤10% invariant honest
 * against a burst of epoch pivots.
 */
export function system2WithinShare(system2Dispatches: number, totalDispatches: number): boolean {
  invariant(Number.isSafeInteger(system2Dispatches) && system2Dispatches >= 0, "invalid system2 count");
  invariant(Number.isSafeInteger(totalDispatches) && totalDispatches >= 0, "invalid total count");
  if (totalDispatches === 0) return true;
  return (system2Dispatches + 1) / (totalDispatches + 1) <= SYSTEM2_MAX_SHARE + 1e-9;
}

/** A bounded, structured lookahead result. The winner is a single MissionBinding
 *  + falsifier; there is no recursive lookahead tree. */
export interface LookaheadCandidate {
  id: string;
  /** Projected pass probability from the read-only rollout. */
  passProbability: number;
  /** Projected cost pressure under Tier-3 prices (lower is better). */
  costPressure: number;
  /** Projected critical-path delta (lower/negative is better). */
  criticalPathDelta: number;
  falsifier: string;
}

export interface LookaheadResult {
  winner: LookaheadCandidate;
  considered: number;
  reason: string;
}

/** Pick the winning candidate: highest pass probability, tie-broken by lower
 *  cost pressure, then lower critical-path delta, then input order. Enforces
 *  K≤3 and H≤2 by construction (caller never passes more). */
export function chooseWinner(candidates: readonly LookaheadCandidate[]): LookaheadResult {
  invariant(candidates.length >= 1, "lookahead needs at least one candidate");
  invariant(candidates.length <= SYSTEM2_MAX_CANDIDATES, `lookahead is capped at ${SYSTEM2_MAX_CANDIDATES} candidates`);
  const ranked = candidates
    .map((c, i) => ({ c, i }))
    .sort((a, b) =>
      b.c.passProbability - a.c.passProbability ||
      a.c.costPressure - b.c.costPressure ||
      a.c.criticalPathDelta - b.c.criticalPathDelta ||
      a.i - b.i);
  return { winner: ranked[0].c, considered: candidates.length,
    reason: `winner ${ranked[0].c.id} of ${candidates.length} candidates under the System-2 bound` };
}

/**
 * Epoch postmortem — the structured artifacts a retirement/root-completion audit
 * may emit. Each is executable state, not prose. At most one of each per epoch.
 */
export interface FalsifiedLedgerEntry {
  hypothesisId: string;
  changeDigest: string;
  comparableDelta: number;
  failureReason: string;
}

export interface PostmortemArtifacts {
  falsified?: FalsifiedLedgerEntry;
  scopeExclusion?: string;
  canaryThreshold?: { metric: string; value: number };
  crystalNomination?: { effectClass: string; dependencyInputs: string[] };
  /** Free prose is explicitly NOT an artifact; this records that it was dropped. */
  proseDropped: boolean;
}

export interface PostmortemInput {
  triggeredBy: "branch_retired" | "root_completed";
  hypothesisId?: string;
  changeDigest?: string;
  comparableDelta?: number;
  failureReason?: string;
}

/** Build the bounded artifact set for one retirement. Everything optional is
 *  omitted unless it carries signal; prose is always dropped. */
export function buildPostmortem(input: PostmortemInput, extras: {
  scopeExclusion?: string;
  canaryThreshold?: { metric: string; value: number };
  crystalNomination?: { effectClass: string; dependencyInputs: string[] };
} = {}): PostmortemArtifacts {
  const artifacts: PostmortemArtifacts = { proseDropped: true };
  if (input.triggeredBy === "branch_retired" && input.hypothesisId && input.changeDigest !== undefined &&
      input.failureReason !== undefined && input.comparableDelta !== undefined) {
    artifacts.falsified = {
      hypothesisId: input.hypothesisId,
      changeDigest: input.changeDigest,
      comparableDelta: input.comparableDelta,
      failureReason: input.failureReason.slice(0, 160),
    };
  }
  if (extras.scopeExclusion) artifacts.scopeExclusion = extras.scopeExclusion;
  if (extras.canaryThreshold) artifacts.canaryThreshold = extras.canaryThreshold;
  if (extras.crystalNomination) artifacts.crystalNomination = extras.crystalNomination;
  return artifacts;
}
