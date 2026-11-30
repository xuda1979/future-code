/**
 * annealing — dynamic progress thresholds (τ schedule).
 *
 * Gap: a static admission tolerance cannot both allow a broad opening (many
 * branches, hop-1 repairs, cheap probes) and force a clean endgame (no new
 * hypotheses, verify-and-ship only). A single fixed rule fails one end or the
 * other. This module replaces static tolerances with a 3-phase schedule driven
 * by the *minimum normalized remaining budget* τ:
 *
 *   τ > 0.60          EXPLORE       — open; probes, ≤5 branches, hop-1 allowed
 *   0.25 < τ ≤ 0.60   CONVERGE      — freeze interfaces; ≤3 branches; no UU probes
 *   τ ≤ 0.25          ENDGAME_LOCK  — hop-0 only; abort trailing; verify & ship
 *
 * Pure: τ is computed from caller-supplied remaining/total triples. No clocks.
 */
import { invariant } from "../../foundry/kernel.ts";
import type { AnnealingPhase } from "../../foundry/types.ts";

export const ANNEALING_SCHEMA = 1;
export const EXPLORE_FLOOR = 0.60;
export const CONVERGE_FLOOR = 0.25;

/** A remaining/total pair. Total must be > 0. */
export interface BudgetRatio {
  remaining: number;
  total: number;
}

function ratio(b: BudgetRatio): number {
  invariant(Number.isFinite(b.total) && b.total > 0, "budget total must be positive");
  invariant(Number.isFinite(b.remaining) && b.remaining >= 0, "budget remaining must be non-negative");
  return Math.max(0, Math.min(1, b.remaining / b.total));
}

/** τ = min over the tracked budget dimensions (time, tokens, gpu). The single
 *  tightest dimension drives the phase, so running out of any one closes the
 *  opening. */
export function tau(budgets: { time: BudgetRatio; tokens: BudgetRatio; gpu?: BudgetRatio }): number {
  const dims = [ratio(budgets.time), ratio(budgets.tokens)];
  if (budgets.gpu) dims.push(ratio(budgets.gpu));
  return Number(Math.min(...dims).toFixed(4));
}

export function phaseFor(tauValue: number): AnnealingPhase {
  invariant(Number.isFinite(tauValue) && tauValue >= 0 && tauValue <= 1, "tau must be in [0,1]");
  if (tauValue > EXPLORE_FLOOR) return "EXPLORE";
  if (tauValue > CONVERGE_FLOOR) return "CONVERGE";
  return "ENDGAME_LOCK";
}

/** Per-phase admission policy. Every field is a concrete bound the kernel
 *  enforces when admitting a mission. */
export interface PhasePolicy {
  phase: AnnealingPhase;
  /** Maximum concurrently active branches. */
  maxActiveBranches: number;
  /** Are hop-1 (counterfactual prerequisite) missions admitted? */
  hop1Allowed: boolean;
  /** Minimum ROI multiple required to synthesize a new crystal. */
  crystalRoiGate: number;
  /** Are uncertain-exploration probes admitted at all? */
  explorationProbes: boolean;
  /** Are new hypotheses admitted? (false in the endgame) */
  newHypotheses: boolean;
  /** Abort trailing low-probability jobs to free slots. */
  abortTrailing: boolean;
  reason: string;
}

export function policyFor(phase: AnnealingPhase): PhasePolicy {
  switch (phase) {
    case "EXPLORE":
      return { phase, maxActiveBranches: 5, hop1Allowed: true, crystalRoiGate: 3,
        explorationProbes: true, newHypotheses: true, abortTrailing: false,
        reason: "opening: open exploration, hop-1 repairs, 3x-ROI crystal synthesis" };
    case "CONVERGE":
      return { phase, maxActiveBranches: 3, hop1Allowed: true, crystalRoiGate: 5,
        explorationProbes: false, newHypotheses: true, abortTrailing: false,
        reason: "midgame: freeze interfaces, cap branches at 3, raise crystal ROI to 5x" };
    case "ENDGAME_LOCK":
      return { phase, maxActiveBranches: 1, hop1Allowed: false, crystalRoiGate: Infinity,
        explorationProbes: false, newHypotheses: false, abortTrailing: true,
        reason: "endgame: hop-0 only, no new hypotheses, abort trailing, verify and ship" };
  }
}

export interface AdmissionRequest {
  /** 0 = direct, 1 = hop-1 counterfactual prerequisite. */
  hop: 0 | 1;
  activeBranches: number;
  crystalRoi?: number;
  /** True when this mission is a new hypothesis (vs incumbent verification). */
  proposesNewHypothesis: boolean;
  /** True when this is an uncertain-exploration probe. */
  explorationProbe: boolean;
}

export type AdmissionOutcome =
  | { admit: true; phase: AnnealingPhase; reason: string }
  | { admit: false; phase: AnnealingPhase; reason: string; code: string };

/** The τ-driven admission gate. Pure. */
export function admitMission(tauValue: number, request: AdmissionRequest): AdmissionOutcome {
  const phase = phaseFor(tauValue);
  const policy = policyFor(phase);
  if (request.hop === 1 && !policy.hop1Allowed) {
    return { admit: false, phase, code: "ENDGAME_NO_HOP1",
      reason: `τ=${tauValue} (${phase}) freezes hop-1 prerequisite repairs` };
  }
  if (request.activeBranches >= policy.maxActiveBranches) {
    return { admit: false, phase, code: "BRANCH_CAP",
      reason: `${request.activeBranches} active branches already at the ${phase} cap of ${policy.maxActiveBranches}` };
  }
  if (request.explorationProbe && !policy.explorationProbes) {
    return { admit: false, phase, code: "NO_EXPLORATION",
      reason: `${phase} disables uncertain-exploration probes` };
  }
  if (request.proposesNewHypothesis && !policy.newHypotheses) {
    return { admit: false, phase, code: "HYPOTHESIS_FROZEN",
      reason: `${phase} freezes new hypotheses; verify the incumbent and ship` };
  }
  if (request.crystalRoi !== undefined && request.crystalRoi < policy.crystalRoiGate) {
    return { admit: false, phase, code: "CRYSTAL_ROI",
      reason: `crystal ROI ${request.crystalRoi}x below the ${phase} gate of ${policy.crystalRoiGate}x` };
  }
  return { admit: true, phase, reason: `${phase} admits this mission` };
}
