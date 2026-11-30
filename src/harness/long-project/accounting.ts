/**
 * Attributed critical-path accounting.
 *
 * Gap: measuring keystrokes, model turns or completed missions misses a worker
 * that spends an afternoon diagnosing the wrong thing. This module partitions
 * elapsed intervals once each and computes the drift share directly:
 *
 *   drift share = (avoidable indirect + unattributed active time)
 *                 / agent-controlled critical-path time
 *
 * Two rules the design makes and this module enforces:
 *
 *  - prerequisite time is credited only after the consumer actually *consumed*
 *    it (passed the blocked check or failure signature). A legitimate loader or
 *    harness fix attached to a falsified hypothesis is NOT drift.
 *  - external compute, queue and outage time is reported separately and never
 *    charged as drift: a healthy job awaiting its first score is not drifting.
 */
import { invariant } from "../foundry/kernel.ts";
import type { AttributedInterval, DriftShare, TimeClass } from "./types.ts";

export const ACCOUNTING_SCHEMA = 1;

const ALL_CLASSES: TimeClass[] = [
  "direct", "prerequisite", "exploration", "unrelated", "compute_wait", "external_wait", "unattributed",
];

/**
 * Effective class after consumption check: an unconsumed prerequisite interval
 * degrades to exploration (a probe with no discriminating consumer). External
 * waits are not drift and are excluded from the controlled denominator.
 */
export function effectiveClass(interval: AttributedInterval): TimeClass {
  invariant(interval.endMs >= interval.startMs, "invalid interval ordering");
  if (interval.class === "prerequisite" && interval.consumed !== true) return "exploration";
  return interval.class;
}

/**
 * Partition overlapping intervals once: sort by start, and for each class keep
 * the union of covered time. External waits are measured separately so an
 * interval that is simultaneously compute and unattributed is not double
 * counted as drift.
 */
export function attribute(intervals: readonly AttributedInterval[]): DriftShare {
  const byClass = Object.fromEntries(ALL_CLASSES.map(c => [c, 0])) as Record<TimeClass, number>;
  const perClass = new Map<TimeClass, Array<[number, number]>>();
  for (const interval of intervals) {
    invariant(Number.isFinite(interval.startMs) && Number.isFinite(interval.endMs), "invalid interval clock");
    invariant(interval.endMs >= interval.startMs, "invalid interval ordering");
    const cls = effectiveClass(interval);
    const list = perClass.get(cls) ?? [];
    list.push([interval.startMs, interval.endMs]);
    perClass.set(cls, list);
  }
  for (const [cls, list] of perClass) {
    list.sort((a, b) => a[0] - b[0]);
    let covered = 0, curStart = -Infinity, curEnd = -Infinity;
    for (const [start, end] of list) {
      if (start > curEnd) {
        if (curEnd > curStart) covered += curEnd - curStart;
        curStart = start; curEnd = end;
      } else if (end > curEnd) curEnd = end;
    }
    if (curEnd > curStart) covered += curEnd - curStart;
    byClass[cls] = covered;
  }

  const controlledMs = byClass.direct + byClass.prerequisite + byClass.exploration +
    byClass.unrelated + byClass.unattributed;
  const driftMs = byClass.exploration + byClass.unrelated + byClass.unattributed;
  return {
    driftMs,
    controlledMs,
    share: controlledMs > 0 ? Number((driftMs / controlledMs).toFixed(4)) : 0,
    byClass,
  };
}
