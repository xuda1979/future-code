/**
 * flat_cap — retire a dead hypothesis without retiring a live line of inquiry.
 *
 * Gap: "retire after six flat comparable decisions" is far too loose for a
 * single hypothesis on multi-hour runs (6 × 4h = 24h on one dead idea), and far
 * too tight if it were applied to a whole subgoal. This module splits the cap:
 *
 *   - a single hypothesisId gets 2 non-improving comparable trials
 *     (initial run + at most one correction);
 *   - its parent subgoalId gets 6;
 *   - a recovery run (incumbent restored after a signed regression, hypothesis
 *     unchanged) is not a third hypothesis trial.
 */
import { invariant } from "../foundry/kernel.ts";
import type { ComparableEvaluation, FlatVerdict } from "./types.ts";

export const FLAT_SCHEMA = 1;
export const HYPOTHESIS_FLAT_CAP = 2;
export const SUBGOAL_FLAT_CAP = 6;
/** Actionable branch delay that triggers an early review regardless of caps. */
export const BRANCH_DELAY_REVIEW_MS = 90 * 60_000;

function assertEvaluation(e: ComparableEvaluation): void {
  invariant(e && typeof e.subgoalId === "string" && e.subgoalId.length > 0, "invalid subgoal id");
  invariant(typeof e.hypothesisId === "string" && e.hypothesisId.length > 0, "invalid hypothesis id");
  invariant(typeof e.changeDigest === "string" && /^[a-f0-9]{64}$/.test(e.changeDigest), "invalid change digest");
  invariant(Number.isFinite(e.delta), "invalid comparable delta");
  invariant(typeof e.at === "string" && !Number.isNaN(Date.parse(e.at)), "invalid evaluation time");
}

/** A trial counts as non-improving when it did not beat the incumbent
 *  (delta <= 0). Recovery runs are excluded from the hypothesis count. */
export function flatVerdict(history: readonly ComparableEvaluation[]): FlatVerdict {
  for (const e of history) assertEvaluation(e);
  const sorted = [...history].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const current = sorted.at(-1);
  if (!current) return { retire: false, reason: "no comparable evaluation recorded" };

  const hypothesisTrials = sorted.filter(e => e.hypothesisId === current.hypothesisId && !e.recovery);
  const hypothesisFlat = hypothesisTrials.filter(e => e.delta <= 0).length;
  if (hypothesisFlat >= HYPOTHESIS_FLAT_CAP)
    return { retire: true, level: "hypothesis", flatTrials: hypothesisFlat,
      reason: `${hypothesisFlat} non-improving comparable runs for hypothesis ${current.hypothesisId}` };

  const subgoalTrials = sorted.filter(e => e.subgoalId === current.subgoalId && !e.recovery);
  const subgoalFlat = subgoalTrials.filter(e => e.delta <= 0).length;
  if (subgoalFlat >= SUBGOAL_FLAT_CAP)
    return { retire: true, level: "subgoal", flatTrials: subgoalFlat,
      reason: `${subgoalFlat} non-improving comparable runs for subgoal ${current.subgoalId}` };

  return { retire: false, reason: `${hypothesisFlat}/${HYPOTHESIS_FLAT_CAP} hypothesis, ${subgoalFlat}/${SUBGOAL_FLAT_CAP} subgoal` };
}

/** Early review on sustained actionable branch delay (separate from caps). */
export function branchDelayReview(delayMs: number): boolean {
  invariant(Number.isFinite(delayMs) && delayMs >= 0, "invalid branch delay");
  return delayMs >= BRANCH_DELAY_REVIEW_MS;
}
