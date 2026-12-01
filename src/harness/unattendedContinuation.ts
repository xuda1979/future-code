import { AUTONOMOUS_DECISION_GUIDANCE, isRoutineDecisionHandoff } from "./autonomyPolicy.ts";

export const UNATTENDED_CONTINUATION_MARKER = "[Host unattended continuation]";
/** One correction per turn: a second identical handoff ends the turn normally. */
export const MAX_UNATTENDED_HANDOFF_CORRECTIONS = 1;

/** Guidance a suppressed-interaction turn gets when it ends by asking the user
 * for a "go". This is execution guidance under existing authority, never a
 * fabricated user answer, new permission, or evidence of acceptance. */
export const UNATTENDED_CONTINUATION_GUIDANCE =
  UNATTENDED_CONTINUATION_MARKER + " Host unattended-execution directive, not a user answer or new authorization: " +
  AUTONOMOUS_DECISION_GUIDANCE +
  " The user already authorized this work, so ending the turn by asking for another \"go\" or for a choice " +
  "between routine steps wastes it. Do the next requested step now, or report the one exact external " +
  "prerequisite that actually blocks progress. An implementation choice, an unfinished task, or a plan " +
  "you invented is not an external blocker. If the latest human message was a genuine question you have " +
  "now answered and no authorized work remains, a short answer is enough; do not ask for a go.";

/**
 * Bounded end-turn correction for interactive main-thread turns that have no
 * ACTIVE durable goal. Without one, the goal-continuation decision returns SKIP
 * and a routine authorization handoff would otherwise sit there waiting for a
 * human "go". Explicit durable goals keep their existing policy (including
 * operator pauses and review), plan mode still asks, caller turn ceilings and
 * queued host commands still win, and nothing here grants a capability.
 */
export function unattendedContinuationForHandoff(options: {
  mainThread: boolean;
  hasDurableGoal: boolean;
  permissionMode?: string;
  withinTurnBudget: boolean;
  assistantText: string;
  corrections: number;
}): string | null {
  if (!options.mainThread || options.hasDurableGoal || !options.withinTurnBudget) return null;
  if (options.permissionMode === "plan") return null;
  if (options.corrections >= MAX_UNATTENDED_HANDOFF_CORRECTIONS) return null;
  if (!isRoutineDecisionHandoff(options.assistantText)) return null;
  return UNATTENDED_CONTINUATION_GUIDANCE;
}
