/**
 * opportunity_cost — deterministic task ranking + stop-loss.
 *
 * Gap: the Planner ranks candidates by prose intuition, so a high-cost / low-ROI
 * candidate can occupy the only accelerator slot while a cheap decisive one
 * waits. The design's formula turns this into a pure function of shadow prices:
 *
 *   Priority(m) = [ P̂_pass(m) · ΔV_goal(m) ]
 *                 / [ C_agent(m) + μ_gpu · C_gpu(m) ]
 *                 − λ(τ) · ΔT_critical_path(m)
 *
 * Every input is a host estimate (persisted, calibrated), never a model claim.
 * Stop-loss terminates a hypothesis after ≤2 flat/regressing comparable runs (or
 * a parent subgoal after 6 flat decisions) or when its posterior value falls
 * below θ(τ) — all pure. No clocks, no tokens.
 */
import { invariant } from "../../foundry/kernel.ts";

export const OPPORTUNITY_SCHEMA = 1;

export interface Candidate {
  id: string;
  /** Estimated probability of a passing outcome, [0,1]. */
  passProbability: number;
  /** Estimated goal-value delta if it passes (>=0). */
  goalValue: number;
  /** Agent-time cost (normalized, same unit as gpu cost via μ_gpu). */
  agentCost: number;
  /** GPU/accelerator cost in device-hours or normalized units. */
  gpuCost: number;
  /** Expected added critical-path time (can be negative when it shortens it). */
  criticalPathDelta: number;
}

export interface ShadowPrices {
  /** μ_gpu: cost of one GPU unit in agent-time units, from the Tier-3 board. */
  gpuPrice: number;
  /** λ(τ): weight on critical-path pressure; grows as the endgame approaches. */
  criticalPathLambda: number;
}

/** λ(τ): low in the opening, high in the endgame where time is the scarce
 *  resource. Piecewise so it is trivially auditable. */
export function lambdaFor(tauValue: number): number {
  invariant(Number.isFinite(tauValue) && tauValue >= 0 && tauValue <= 1, "tau must be in [0,1]");
  if (tauValue > 0.60) return 0.5;
  if (tauValue > 0.25) return 1.5;
  return 4.0;
}

/** The design priority score. Higher is better. */
export function priority(m: Candidate, prices: ShadowPrices): number {
  invariant(m.passProbability >= 0 && m.passProbability <= 1, "pass probability must be in [0,1]");
  invariant(m.goalValue >= 0, "goal value must be non-negative");
  invariant(m.agentCost >= 0 && m.gpuCost >= 0, "costs must be non-negative");
  invariant(Number.isFinite(m.criticalPathDelta), "invalid critical-path delta");
  invariant(prices.gpuPrice >= 0 && prices.criticalPathLambda >= 0, "invalid shadow prices");
  const numerator = m.passProbability * m.goalValue;
  const denominator = m.agentCost + prices.gpuPrice * m.gpuCost;
  // A zero-denominator candidate is free; rank it by numerator alone but keep it
  // finite and comparable.
  const value = denominator === 0 ? numerator : numerator / denominator;
  return Number((value - prices.criticalPathLambda * m.criticalPathDelta).toFixed(6));
}

/** Rank candidates best-first. Stable on ties (input order preserved). */
export function rankCandidates(candidates: readonly Candidate[], prices: ShadowPrices): Array<{ candidate: Candidate; score: number }> {
  return candidates
    .map((candidate, index) => ({ candidate, score: priority(candidate, prices), index }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ candidate, score }) => ({ candidate, score }));
}

/** θ(τ): the stop-loss floor. Rises as time tightens, so a marginal candidate
 *  that was worth trying in the opening is not worth starting in the endgame. */
export function stopLossFloor(tauValue: number): number {
  invariant(Number.isFinite(tauValue) && tauValue >= 0 && tauValue <= 1, "tau must be in [0,1]");
  if (tauValue > 0.60) return 0;
  if (tauValue > 0.25) return 0.5;
  return 1.5;
}

export interface HypothesisOutcome {
  /** Comparable delta; positive = improvement, ≤0 = flat/regressing. */
  delta: number;
  /** True for a deliberate recovery run (excluded from the hypothesis count). */
  recovery?: boolean;
}

export interface StopLossInput {
  /** Comparable outcomes for the current hypothesis, oldest first. */
  hypothesis: readonly HypothesisOutcome[];
  /** Number of flat/regressing decisions for the parent subgoal. */
  subgoalFlatDecisions: number;
  /** Latest posterior value estimate for the hypothesis. */
  posterior: number;
  tauValue: number;
}

export type StopLoss =
  | { stop: false; reason: string }
  | { stop: true; reason: string; code: "HYPOTHESIS_CAP" | "SUBGOAL_CAP" | "POSTERIOR_FLOOR" };

/** Stop-loss decision. Terminates on ≤2 flat/regressing comparable runs, a
 *  parent subgoal with 6 flat decisions, or posterior below θ(τ). */
export function stopLoss(input: StopLossInput): StopLoss {
  const trials = input.hypothesis.filter(h => !h.recovery);
  const flat = trials.filter(h => h.delta <= 0).length;
  if (flat >= 2) {
    return { stop: true, code: "HYPOTHESIS_CAP",
      reason: `${flat} flat/regressing comparable runs for this hypothesis (cap 2)` };
  }
  if (input.subgoalFlatDecisions >= 6) {
    return { stop: true, code: "SUBGOAL_CAP",
      reason: `${input.subgoalFlatDecisions} flat decisions for the parent subgoal (cap 6)` };
  }
  const floor = stopLossFloor(input.tauValue);
  if (input.posterior < floor) {
    return { stop: true, code: "POSTERIOR_FLOOR",
      reason: `posterior ${input.posterior} below the τ=${input.tauValue} stop-loss floor ${floor}` };
  }
  return { stop: false, reason: `${flat}/2 hypothesis, ${input.subgoalFlatDecisions}/6 subgoal, posterior ${input.posterior} ≥ ${floor}` };
}
