/**
 * v4.4 §3.1 deterministic repeat-work detector + decisive-evidence predicate
 * (Erratum E) and the M0 trace/calibration record.
 *
 * The 4-entry comparable-attempt window persists per (run, milestone, pinned
 * check contract). Each entry carries the exact input digest, a normalized
 * progress signature, the normalized failure fingerprint and the last decisive
 * evidence cursor. A workspace edit advances the attempt; it never resets the
 * window on its own.
 *
 * The decisive-evidence cursor advances ONLY on a deterministic transition:
 *   1. strictly improved structured check progress (more passing, zero
 *      regressions on previously passing checks, or a strictly later build
 *      stage);
 *   2. resolution of the last error family to a distinct downstream phase
 *      without repeating a fingerprint already in the window;
 *   3. completion of an authorized bounded probe / dependency check that
 *      mutates readiness, grants or pinned preconditions.
 * Edits, tool invocations, formatting and unverified model turns never advance
 * it. Exact digests drive execution/cache/verification; parsing/whitespace
 * normalization happens only inside this repeat detector.
 *
 * Nothing here touches live dispatch: it returns advisory decisions the caller
 * may apply in an opt-in profile.
 */
import { digest, invariant } from "../../kernel.ts";
import type { CheckKind, ErrorFamily, TurnBucket } from "../nextCheck.ts";

export const ATTEMPT_WINDOW = 4;

export interface CheckProgress {
  /** Count of currently passing checks on the pinned contract. */
  passing: number;
  /** Count of checks that passed in the previous attempt and pass now. */
  retained: number;
  /** A monotonically ordered build/compile stage (0 = none). */
  stage: number;
}

export interface AttemptEntry {
  /** Exact input digest (immutable identity for cache/verify). */
  inputHash: string;
  /** Normalized progress signature (repeat detector only). */
  progressSignature: string;
  /** Normalized failure fingerprint (repeat detector only); null on pass. */
  failureFingerprint: string | null;
  /** Value of `decisiveEvidenceCursor` when this attempt completed. */
  decisiveCursor: number;
  progress: CheckProgress;
  errorFamily: ErrorFamily;
  passed: boolean;
  /** Set only for an authorized bounded probe that mutated readiness, grants
   * or pinned preconditions (Erratum E, case 3). */
  probeProof?: boolean;
}

export interface AttemptTrack {
  runId: string;
  milestoneId: string;
  checkHash: string;
  /** Monotone decisive-evidence cursor (advances only on Erratum E proof). */
  decisiveEvidenceCursor: number;
  window: AttemptEntry[];
  /** Count of completed runnable decisions with no new decisive evidence. */
  unproductiveDecisions: number;
}

export interface RepeatSupressionResult {
  suppress: boolean;
  reason?: "repeated_failure" | "aba_recurrence" | "three_unproductive";
  /** For A-B-A: the failing fingerprint that must not be re-entered. */
  blockedFingerprint?: string;
}

export function emptyTrack(runId: string, milestoneId: string, checkHash: string): AttemptTrack {
  return { runId, milestoneId, checkHash, decisiveEvidenceCursor: 0, window: [], unproductiveDecisions: 0 };
}

/**
 * Normalize a typed diagnostic for repeat matching. Volatile components
 * (timestamps, PIDs, temp paths, unstable offsets) are stripped; the code,
 * stable identity, family and semantic values are retained. This is a
 * deliberately conservative, opt-in helper; adapters may supply their own.
 */
export function normalizeDiagnostic(raw: {
  code?: string | number;
  message?: string;
  file?: string;
  assertion?: string;
  values?: unknown[];
}): string {
  const file = raw.file ? raw.file.replace(/^(?:\/tmp|\/var\/folders|\\\\.*?)\S*/, "<tmp>").replace(/:\d+(:\d+)?$/g, "") : "";
  const message = (raw.message ?? "")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>")
    .replace(/\bpid[=: ]?\d+\b/gi, "pid=<n>")
    .replace(/\/(?:tmp|var\/folders)\/[^\s:]+/g, "<tmp>")
    .replace(/:[0-9]+:[0-9]+/g, ":<l>:<c>");
  const values = (raw.values ?? []).map(String).join(",");
  return digest({ code: raw.code ?? null, file, assertion: raw.assertion ?? null, message, values });
}

/** Extract the fingerprint used for repeat matching: prefer the normalized
 * diagnostic, else fall back to the exact failure digest. */
export function failureFingerprint(input: {
  exactFailureDigest: string;
  normalized?: string | null;
}): string {
  return input.normalized && input.normalized.length > 0 ? input.normalized : input.exactFailureDigest;
}

/**
 * Decide whether the decisive-evidence cursor advances for a new attempt.
 * Returns the new cursor plus the reason, so callers can journal the proof.
 */
export function advanceDecisive(
  track: AttemptTrack,
  prior: AttemptEntry | undefined,
  next: AttemptEntry,
): { cursor: number; advanced: boolean; proof?: "progress" | "family" | "probe" } {
  // (1) strictly improved structured progress: more passing and none regressed,
  // or a strictly later build stage.
  if (prior) {
    const morePassing = next.progress.passing > prior.progress.passing &&
      next.progress.retained >= prior.progress.passing;
    const laterStage = next.progress.stage > prior.progress.stage;
    if (morePassing || laterStage) return { cursor: track.decisiveEvidenceCursor + 1, advanced: true, proof: "progress" };
    // (2) the error family resolved to a distinct downstream phase without
    // repeating a fingerprint already in the window.
    const seen = new Set(track.window.map(e => e.failureFingerprint).filter((f): f is string => f !== null));
    const familyAdvanced = next.errorFamily !== prior.errorFamily &&
      (next.failureFingerprint === null || !seen.has(next.failureFingerprint));
    if (familyAdvanced) return { cursor: track.decisiveEvidenceCursor + 1, advanced: true, proof: "family" };
  }
  // (3) a probe that mutates readiness/grants/preconditions is signalled by the
  // caller through progress.stage > 0 with a distinct probe fingerprint; we
  // treat an explicit `probeProof` flag as evidence.
  if (next.probeProof === true)
    return { cursor: track.decisiveEvidenceCursor + 1, advanced: true, proof: "probe" };
  return { cursor: track.decisiveEvidenceCursor, advanced: false };
}

/**
 * Append an attempt and, at most once per call, evaluate the deterministic
 * repeat rules. Returns suppression when an opt-in profile should not rerun.
 */
export function recordAttempt(track: AttemptTrack, entry: AttemptEntry): RepeatSupressionResult {
  const prior = track.window[track.window.length - 1];
  const adv = advanceDecisive(track, prior, entry);
  track.decisiveEvidenceCursor = adv.cursor;
  entry.decisiveCursor = adv.cursor;
  track.window.push(entry);
  if (track.window.length > ATTEMPT_WINDOW) track.window.splice(0, track.window.length - ATTEMPT_WINDOW);

  if (adv.advanced) { track.unproductiveDecisions = 0; return { suppress: false }; }
  track.unproductiveDecisions++;

  // Repeated failure: two consecutive matching failing fingerprints with no
  // new decisive evidence. Even a changed exact digest can match.
  const w = track.window;
  if (w.length >= 2) {
    const a = w[w.length - 1]!, b = w[w.length - 2]!;
    if (!a.passed && !b.passed && a.failureFingerprint !== null && a.failureFingerprint === b.failureFingerprint)
      return { suppress: true, reason: "repeated_failure", blockedFingerprint: a.failureFingerprint };
  }
  // A-B-A recurrence: distinct failing signatures alternate in the window.
  const aba = detectABA(w);
  if (aba) return { suppress: true, reason: "aba_recurrence", blockedFingerprint: aba };
  // Three unproductive runnable decisions.
  if (track.unproductiveDecisions >= 3) return { suppress: true, reason: "three_unproductive" };
  return { suppress: false };
}

/** Detect A-B-A (and A-B-A-B) among failing fingerprints. Returns the
 * fingerprint that must not be re-entered without a new witness. */
export function detectABA(window: AttemptEntry[]): string | null {
  const failing = window.filter(e => !e.passed && e.failureFingerprint !== null).map(e => e.failureFingerprint!);
  if (failing.length < 3) return null;
  const [x, y, z] = failing.slice(-3);
  if (x !== y && x === z) return x; // A-B-A -> returning to A is blocked
  return null;
}

/** Reset the whole window on a changed check contract, original milestone or
 * decisive evidence. */
export function resetTrack(track: AttemptTrack, checkHash: string, milestoneId: string): void {
  if (track.checkHash !== checkHash || track.milestoneId !== milestoneId) {
    track.checkHash = checkHash; track.milestoneId = milestoneId;
    track.window = []; track.unproductiveDecisions = 0;
  }
}

/** Persist a track and its window into the store (idempotent per key). */
export interface AttemptPersistence {
  load(key: string): AttemptTrack | undefined;
  save(key: string, track: AttemptTrack): void;
}
export function trackKey(runId: string, milestoneId: string, checkHash: string): string {
  return `${runId}\u0000${milestoneId}\u0000${checkHash}`;
}

// ---------------------------------------------------------------------------
// M0 trace records: spans + calibration key (spec §9).
// ---------------------------------------------------------------------------

export interface SpanRecord {
  scope: "scheduler" | "provider" | "job" | "tool" | "verifier";
  runId: string;
  milestoneId: string;
  checkHash: string;
  inputHash: string;
  attempt: number;
  fence: { ownerGeneration: string; leaseGeneration: string };
  resource: string;
  startedMs: number;
  elapsedMs: number;
  dependencyEdges: string[];
}

export interface Interval { startMs: number; endMs: number }

/** Union length of intervals, counting overlapping spans once. */
export function unionLength(intervals: Interval[]): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => a.startMs - b.startMs);
  let total = 0, curStart = sorted[0]!.startMs, curEnd = sorted[0]!.endMs;
  for (const iv of sorted.slice(1)) {
    invariant(iv.endMs >= iv.startMs, "invalid interval");
    if (iv.startMs > curEnd) { total += curEnd - curStart; curStart = iv.startMs; curEnd = iv.endMs; }
    else curEnd = Math.max(curEnd, iv.endMs);
  }
  return total + (curEnd - curStart);
}

/**
 * Compute exposed share f = E/T0 and avoidable share d = A/E for one projected
 * path, counting overlapping intervals once. E is the critical-path minutes the
 * controller could shorten; A the avoidable minutes within E. d = 0 when E = 0.
 */
export function exposedAndAvoidable(
  t0Ms: number,
  exposed: Interval[],
  avoidable: Interval[],
): { f: number; d: number; eMs: number; aMs: number } {
  invariant(t0Ms > 0, "baseline T0 must be positive");
  const eMs = unionLength(exposed);
  // Avoidable intervals are clipped to the exposed union so A ⊆ E.
  const clipped = clipIntervals(avoidable, exposed);
  const aMs = unionLength(clipped);
  return { f: eMs / t0Ms, d: eMs === 0 ? 0 : aMs / eMs, eMs, aMs };
}

function clipIntervals(inner: Interval[], outer: Interval[]): Interval[] {
  const merged = mergeIntervals(outer);
  const out: Interval[] = [];
  for (const iv of inner) {
    for (const o of merged) {
      const start = Math.max(iv.startMs, o.startMs);
      const end = Math.min(iv.endMs, o.endMs);
      if (end > start) out.push({ startMs: start, endMs: end });
    }
  }
  return out;
}
function mergeIntervals(intervals: Interval[]): Interval[] {
  if (!intervals.length) return [];
  const sorted = [...intervals].sort((a, b) => a.startMs - b.startMs);
  const merged: Interval[] = [{ ...sorted[0]! }];
  for (const iv of sorted.slice(1)) {
    const last = merged[merged.length - 1]!;
    if (iv.startMs <= last.endMs) last.endMs = Math.max(last.endMs, iv.endMs);
    else merged.push({ ...iv });
  }
  return merged;
}

/** Modelled speedup under fixed removal r and overhead h (spec §2). */
export function modelledSpeedup(f: number, d: number, r: number, h: number): number {
  invariant(f >= 0 && f <= 1 && d >= 0 && d <= 1 && r >= 0 && r <= 1 && h >= 0, "invalid shares");
  const modelled = 1 - f * d * r + h;
  return modelled > 0 ? 1 / modelled : Number.POSITIVE_INFINITY;
}

/** M0 calibration key per §9 (manifest-defined check kinds, host error codes). */
export interface CalibrationKeyV44 {
  adapterId: string;
  checkKind: CheckKind;
  unproductiveTurnBucket: TurnBucket;
  lastErrorFamily: ErrorFamily;
}
export function calibrationKeyV44(k: CalibrationKeyV44): string {
  return `${k.adapterId}|${k.checkKind}|${k.unproductiveTurnBucket}|${k.lastErrorFamily}`;
}
export function turnBucket(turns: number): TurnBucket {
  invariant(Number.isSafeInteger(turns) && turns >= 0, "invalid turn count");
  if (turns <= 0) return "0";
  if (turns === 1) return "1";
  if (turns === 2) return "2";
  if (turns <= 4) return "3-4";
  return "5+";
}
