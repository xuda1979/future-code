// Operating target for long goal runs, separate from the provider hard limit.
// Summarization still uses the existing durable compaction/restore pipeline.
//
// Floor for the active-goal target. Never target less than this even on small
// windows (the provider cap still bounds the result below).
export const DEFAULT_WORKING_CONTEXT_TOKENS = 64_000
// Fraction of the provider's working window an active goal may consume before
// proactive compaction fires. The previous behavior was a flat 64K absolute
// target, which made compaction trigger far too early on large-window models —
// e.g. a 167K window compacted at ~38% utilization. Scaling with the window
// keeps the same lean long-run behavior but fires near the real headroom
// instead of a fixed, arbitrary cap.
export const DEFAULT_GOAL_WINDOW_FRACTION = 0.8
export function workingContextThreshold(hardThreshold: number, activeGoal: boolean,
  override = process.env.FUTURE_CODE_WORKING_CONTEXT_TOKENS): number {
  if (!activeGoal) return hardThreshold
  const n = Number(override)
  const target =
    Number.isSafeInteger(n) && n >= 16_000 && n <= 1_000_000
      ? n
      : Math.max(
          DEFAULT_WORKING_CONTEXT_TOKENS,
          Math.floor(hardThreshold * DEFAULT_GOAL_WINDOW_FRACTION),
        )
  return Math.min(hardThreshold, target)
}
