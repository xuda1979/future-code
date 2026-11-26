/**
 * telemetry — Tier-3 derivative watchdog (zero-LLM host timer).
 *
 * Gap: a full accelerator run dies at ENOSPC or a NaN/gradient blow-up *after*
 * hours of compute, because the failure is noticed only when it lands. The fix
 * is derivative preemption: sample resource series on a fixed host cadence,
 * compute smoothed (EWMA) first derivatives, and project exhaustion *before* it
 * happens. Threshold crossings trigger deterministic maintenance — checkpoint GC,
 * early stop — not a model decision.
 *
 * Pure: the caller samples and owns the timer; this module only turns a time
 * series into a preemption decision. No clocks read inside.
 */
import { invariant } from "../../foundry/kernel.ts";

export const TELEMETRY_SCHEMA = 1;
export const DEFAULT_SAMPLE_MS = 60_000;
/** Disk fills above this fraction trigger maintenance. */
export const DISK_HIGH_WATER = 0.82;
/** Projected time-to-full below this triggers GC. */
export const DISK_PROJECTED_EXHAUST_MS = 4 * 60 * 60_000;
/** EWMA smoothing factor for derivative estimates. */
export const EWMA_ALPHA = 0.3;

export type PreemptionKind =
  | "DISK_GC"
  | "LOSS_NaN_STOP"
  | "GRADIENT_EXPLOSION_STOP"
  | "RSS_PRESSURE";

export interface PreemptionAction {
  kind: PreemptionKind;
  /** Compact, bounded evidence for the journal. */
  detail: string;
  /** True when the action should stop the run (not just free space). */
  stopRun: boolean;
}

/** One resource sample. `atMs` is caller-supplied. */
export interface Sample {
  atMs: number;
  /** Disk used fraction [0,1]. */
  diskUsed?: number;
  /** Resident set size in bytes. */
  rssBytes?: number;
  /** Latest training loss. NaN signals a blown run. */
  loss?: number;
  /** Latest gradient norm. */
  gradNorm?: number;
}

export interface WatchdogState {
  schema: 1;
  diskRatePerMs: number | null;
  rssRatePerMs: number | null;
  gradMean: number | null;
  gradSqMean: number | null;
  lastAtMs: number | null;
  lastDisk: number | null;
  lastRss: number | null;
}

export function emptyWatchdog(): WatchdogState {
  return { schema: TELEMETRY_SCHEMA, diskRatePerMs: null, rssRatePerMs: null, gradMean: null,
    gradSqMean: null, lastAtMs: null, lastDisk: null, lastRss: null };
}

function ewma(previous: number | null, sample: number, alpha = EWMA_ALPHA): number {
  return previous === null ? sample : alpha * sample + (1 - alpha) * previous;
}

/** Fold one sample into the watchdog state, updating EWMA derivatives. Pure. */
export function observe(state: WatchdogState, sample: Sample): WatchdogState {
  invariant(state.schema === TELEMETRY_SCHEMA, "invalid watchdog state");
  invariant(Number.isFinite(sample.atMs), "invalid sample time");
  const dt = state.lastAtMs === null ? null : Math.max(1, sample.atMs - state.lastAtMs);
  const next: WatchdogState = { ...state, lastAtMs: sample.atMs };

  if (dt !== null && sample.diskUsed !== undefined && state.lastDisk !== null) {
    next.diskRatePerMs = ewma(state.diskRatePerMs, (sample.diskUsed - state.lastDisk) / dt);
  }
  if (sample.diskUsed !== undefined) next.lastDisk = sample.diskUsed;

  if (dt !== null && sample.rssBytes !== undefined && state.lastRss !== null) {
    next.rssRatePerMs = ewma(state.rssRatePerMs, (sample.rssBytes - state.lastRss) / dt);
  }
  if (sample.rssBytes !== undefined) next.lastRss = sample.rssBytes;

  if (sample.gradNorm !== undefined && Number.isFinite(sample.gradNorm)) {
    next.gradMean = ewma(state.gradMean, sample.gradNorm);
    next.gradSqMean = ewma(state.gradSqMean, sample.gradNorm * sample.gradNorm);
  }
  return next;
}

/** Projected milliseconds until disk is full, from the current fraction and the
 *  smoothed fill rate. null when the rate is non-positive or unknown (never
 *  full). */
export function projectedDiskExhaustMs(state: WatchdogState): number | null {
  if (state.lastDisk === null || state.diskRatePerMs === null || state.diskRatePerMs <= 0) return null;
  const remaining = 1 - state.lastDisk;
  return remaining / state.diskRatePerMs;
}

/** A latest gradient sample >5σ above the running mean flags an explosion. */
export function gradientExplosion(state: WatchdogState, latest: number): boolean {
  if (state.gradMean === null || state.gradSqMean === null || state.gradMean <= 0) return false;
  const variance = Math.max(0, state.gradSqMean - state.gradMean * state.gradMean);
  const sd = Math.sqrt(variance);
  return sd > 0 && latest > state.gradMean + 5 * sd;
}

/**
 * Decide preemption actions from the current state + latest sample. Deterministic
 * and side-effect free; the caller performs the GC / stop.
 */
export function preempt(state: WatchdogState, sample: Sample, options: {
  diskHighWater?: number;
  diskProjectedExhaustMs?: number;
} = {}): PreemptionAction[] {
  const actions: PreemptionAction[] = [];
  const highWater = options.diskHighWater ?? DISK_HIGH_WATER;
  const exhaustLimit = options.diskProjectedExhaustMs ?? DISK_PROJECTED_EXHAUST_MS;

  if (sample.diskUsed !== undefined && sample.diskUsed >= highWater) {
    const projected = projectedDiskExhaustMs(state);
    actions.push({
      kind: "DISK_GC",
      detail: `disk ${(sample.diskUsed * 100).toFixed(1)}% ≥ ${(highWater * 100).toFixed(0)}%` +
        (projected !== null ? `, ~${Math.round(projected / 60_000)}min to full` : ""),
      stopRun: projected !== null && projected < exhaustLimit / 2,
    });
  } else {
    const projected = projectedDiskExhaustMs(state);
    if (projected !== null && projected < exhaustLimit) {
      actions.push({
        kind: "DISK_GC",
        detail: `projected disk exhaustion in ~${Math.round(projected / 60_000)}min < limit`,
        stopRun: false,
      });
    }
  }

  if (sample.loss !== undefined && Number.isNaN(sample.loss)) {
    actions.push({ kind: "LOSS_NaN_STOP", detail: "training loss is NaN; stop the run early", stopRun: true });
  }

  if (sample.gradNorm !== undefined && gradientExplosion(state, sample.gradNorm)) {
    actions.push({ kind: "GRADIENT_EXPLOSION_STOP",
      detail: `gradient norm ${sample.gradNorm.toFixed(3)} > 5σ above mean ${state.gradMean!.toFixed(3)}`,
      stopRun: true });
  }

  if (state.rssRatePerMs !== null && state.rssRatePerMs > 0 && sample.rssBytes !== undefined) {
    actions.push({ kind: "RSS_PRESSURE",
      detail: `RSS growing at ${Math.round(state.rssRatePerMs * 60_000)} B/min`,
      stopRun: false });
  }

  return actions;
}

/** Checkpoint-retention policy for GC: keep baseline, incumbent best, and the
 *  latest resumable checkpoint; everything else is reclaimable. */
export interface CheckpointRef {
  id: string;
  kind: "baseline" | "incumbent" | "latest_resumable" | "scratch";
  bytes: number;
}

export function reclaimableCheckpoints(checkpoints: readonly CheckpointRef[]): { keep: CheckpointRef[]; reclaim: CheckpointRef[] } {
  const keep = new Set<CheckpointRef>();
  // Keep the most recent of each protected kind (latest wins).
  const seen = new Set<string>();
  for (const cp of [...checkpoints].reverse()) {
    if (cp.kind !== "scratch" && !seen.has(cp.kind)) { keep.add(cp); seen.add(cp.kind); }
  }
  return {
    keep: checkpoints.filter(cp => keep.has(cp)),
    reclaim: checkpoints.filter(cp => !keep.has(cp)),
  };
}
