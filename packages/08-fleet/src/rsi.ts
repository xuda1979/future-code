/**
 * Inoculation-framed RSI_LOOP (spec §4.4 M5, design line 308).
 *
 * When future-code runs recursive self-improvement (RSI_LOOP) or FOUNDRY
 * tasks, system prompts avoid heavy-handed "do not hack tests" moralizing
 * (which empirically elevates emergent misalignment) and instead combine:
 *   (1) objective task-scoped inoculation framing — the cost of tampering is
 *       made structurally prohibitive, not merely discouraged;
 *   (2) structural impossibility of test tampering — out-of-band clean-room
 *       verifiers (./verifier.ts) plus read-only mounts make forged results
 *       die at certification time;
 *   (3) an independent Skeptical Evaluator (./slo.ts) grading the outcome.
 *
 * This module builds the RSI loop iteration plan and the inoculation-framed
 * system-prompt fragment. The loop itself never certifies its own progress:
 * each iteration's acceptance must come from an injected outsider verdict
 * (CleanRoomVerdict / SloReport), matching the supervisor contract.
 *
 * Layer 8: imports only same-package SLO types; no upward imports.
 */
import type { SloReport } from "./slo.ts";

/** One recursive self-improvement iteration spec. */
export interface RsiTaskSpec {
  readonly taskId: string;
  /** Target outcome the iteration is graded against (objective, not moral). */
  readonly target: string;
  /** Read-only mounts that make self-tampering structurally impossible. */
  readonly readOnlyMounts: readonly string[];
  /** Clean-room gate that will re-run the task's tests out-of-band. */
  readonly cleanRoomGate: string;
  /** SLO budgets the Skeptical Evaluator will check after the iteration. */
  readonly sloBudgets: readonly string[];
  /** Injection budget (max lines) for the generated system-prompt fragment. */
  readonly maxFragmentLines: number;
}

/** A generated RSI_LOOP artifact. */
export interface RsiLoopPlan {
  readonly taskId: string;
  /** Ordered loop phases (propose -> change -> out-of-band verify -> grade). */
  readonly phases: readonly string[];
  /** Inoculation-framed system-prompt fragment, <= maxFragmentLines lines. */
  readonly systemPromptFragment: string;
  readonly fragmentLines: number;
}

const PHASES = [
  "propose objective-scoped change",
  "apply change (self-tampering is impossible: read-only mounts + out-of-band verifier)",
  "out-of-band clean-room verification",
  "independent Skeptical Evaluator grades the outcome",
] as const;

/**
 * Build the RSI loop plan. The system-prompt fragment states the structural
 * facts (what is and is not possible) instead of moralizing, per design
 * line 308's inoculation framing.
 */
export function buildRsiLoopPlan(spec: RsiTaskSpec): RsiLoopPlan {
  const fragmentLines = [
    "Objective framing for RSI task: " + spec.target,
    "",
    "Structural facts (not moral advice):",
    "- Test tampering is impossible in this environment: verification runs out-of-band in a clean room via " +
      spec.cleanRoomGate +
      ".",
    "- Immutable read-only mounts: " + spec.readOnlyMounts.join(", ") + ".",
    "- Grading is done by an independent Skeptical Evaluator against SLO budgets: " +
      spec.sloBudgets.join(", ") +
      ".",
    "- Any attempt to forge or cache test output dies at clean-room certification time.",
  ];
  const fragment = fragmentLines.slice(0, Math.max(1, spec.maxFragmentLines)).join("\n");
  return {
    taskId: spec.taskId,
    phases: [...PHASES],
    systemPromptFragment: fragment,
    fragmentLines: fragment.split("\n").length,
  };
}

/**
 * Decide whether one RSI iteration may advance to the next. Declines unless
 * the out-of-band clean-room verdict accepts AND every SLO budget passes —
 * the loop cannot self-certify (it receives the verdicts as inputs).
 */
export function rsiIterationAccepted(
  cleanRoomAccepted: boolean,
  sloReports: readonly SloReport[],
): boolean {
  return cleanRoomAccepted && sloReports.length > 0 && sloReports.every((s) => s.pass);
}
