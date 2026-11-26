/**
 * rung_gate — cheap evidence buys the right to spend.
 *
 * Gap: nothing stops a worker from launching a multi-hour full-budget job on a
 * candidate that a 3-second static check or a 15-second surrogate could have
 * falsified. The design's Amdahl note makes this a hard requirement: drift
 * alone tops out at 1.54x when 60% of the critical path is fixed compute; 2x
 * needs compute shortened, avoided or overlapped.
 *
 * This module is a thin policy layer over the repo's existing FidelityRung
 * ladder (durable/promotionLadder.ts). It does not introduce a second
 * taxonomy: cheap = rungs 0 (static) and 1 (isomorphic_surrogate); expensive =
 * rungs 2 (target_canary) and 3 (production). Reusing `PromotionLadder.admit`
 * keeps freshness, input-binding and command-hash semantics in one place.
 */
import { invariant } from "../foundry/kernel.ts";
import {
  PromotionLadder,
  type FidelityRung,
  type LadderDecision,
  type LadderDeclaration,
} from "../foundry/swarm/durable/promotionLadder.ts";

export const RUNG_GATE_SCHEMA = 1;
export const CHEAP_RUNGS: readonly number[] = [0, 1];
export const EXPENSIVE_RUNGS: readonly number[] = [2, 3];

export function isCheapRung(rung: number): boolean {
  invariant(Number.isSafeInteger(rung) && rung >= 0, "invalid rung number");
  return CHEAP_RUNGS.includes(rung);
}

export interface CandidateGate {
  candidateDigest: string;
  rung: number;
}

/**
 * Refuse expensive admission unless fresh passing receipts exist for every
 * cheaper rung on the same source and declared inputs. Cheap rungs always pass.
 */
export function admitCandidate(
  ladder: PromotionLadder,
  candidate: CandidateGate,
  declaration: LadderDeclaration,
  now: number = Date.now(),
): LadderDecision {
  invariant(/^[a-f0-9]{64}$/.test(candidate.candidateDigest), "invalid candidate digest");
  const target = declaration.rungs.find(r => r.rung === candidate.rung);
  invariant(target, `rung ${candidate.rung} is not declared for this project`);
  return ladder.admit(target, candidate.candidateDigest, declaration, now);
}

/** Cheap rungs 0 and 1 expressed as policy so a project need not redeclare
 *  them; the project may override budgets via its own declaration. */
export function cheapRungs(declaration: LadderDeclaration): FidelityRung[] {
  return declaration.rungs.filter(r => CHEAP_RUNGS.includes(r.rung));
}

/**
 * Prefetch decision: when a branch enters `running_not_due`, stage candidate B
 * through cheap rungs only. This never submits a full-budget job and never
 * touches the running branch.
 */
export interface PrefetchRequest {
  candidateB: CandidateGate;
  /** The branch that is currently running (for attribution only). */
  runningBranchId: string;
}

export function prefetchAllowed(request: PrefetchRequest): { allowed: boolean; reason: string } {
  invariant(request.runningBranchId.length > 0, "invalid running branch id");
  if (!isCheapRung(request.candidateB.rung))
    return { allowed: false, reason: "prefetch stages cheap rungs only; full-budget submission needs the gate" };
  return { allowed: true, reason: "cheap-rung prefetch while the device is busy elsewhere" };
}
