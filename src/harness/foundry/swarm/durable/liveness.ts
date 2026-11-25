/** Observation-first stall signals for long-running jobs.
 *
 * Gap: the only stall signal was "a heartbeat moved" (`CostGate.stalled`) and
 * "a novel fingerprint appeared" (`ProgressWindow`). Neither distinguishes
 * contact from execution from progress, and neither answers the plan's
 * questions: is accepted work keeping up with attempts, are units skewed,
 * is the objective moving, and did a control change actually apply?
 *
 * This module implements the four named signals plus the event schema, all as
 * pure computations over persisted events. It decides nothing on its own: a
 * supervisor starts in observation mode and reports a diagnosis; acting on it
 * requires an explicit, reversible control record acknowledged by the worker.
 *
 * Default OFF: `livenessEnabled()` gates construction at call sites, so an
 * existing run behaves exactly as before unless FUTURE_CODE_LIVENESS=1.
 * Neither novelty nor liveness implies acceptance. */
import { invariant } from "../../kernel.ts";
import { StateStore } from "./stateStore.ts";

export const LIVENESS_SCHEMA = 1;
export const LIVENESS_ENV = "FUTURE_CODE_LIVENESS";

export function livenessEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[LIVENESS_ENV] === "1";
}

/** A pilot may flag straggler skew above this factor ... */
export const SKEW_FLAG_FACTOR = 15;
/** ... over two windows of this many comparable units each. */
export const SKEW_WINDOW_UNITS = 1_000;
/** Defaults for opinionated thresholds; all are overridable per assessment. */
export const DEFAULT_MIN_WORK_RATIO = 0.5;
export const DEFAULT_STALE_SCORE_MS = 30 * 60_000;
export const DEFAULT_PLATEAU_SPAN_MS = 30 * 60_000;
export const DEFAULT_MIN_USEFUL_PER_HOUR = 0;

export type EventKind = "heartbeat" | "progress" | "evaluation";

export interface LivenessEvent {
  schema: 1;
  jobId: string;
  /** Attempt generation; higher wins after a restart. */
  attempt: number;
  /** Increasing per (jobId, attempt). Reconnect replays dedupe on it. */
  sequence: number;
  phase: string;
  kind: EventKind;
  at: string;
  resource: { cpuMs: number; wallMs: number; deviceMs?: number };
  sampleCount: number;
  /** Accepted vs attempted work units within one declared phase. */
  work?: { accepted: number; attempted: number; unit: string };
  /** Durations of comparable units in this event's batch, in ms. */
  durationsMs?: number[];
  /** A fresh, comparable evaluation against a frozen evaluator. */
  score?: { value: number; evaluator: string };
}

function isIso(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function isName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
}

export function eventKey(event: Pick<LivenessEvent, "jobId" | "attempt" | "sequence">): string {
  return `${event.jobId}.${event.attempt}.${event.sequence}`;
}

/** Validate the plan's event field set: job ID, attempt, sequence, phase,
 * time, resource counters and sample count. Each signal field is optional so
 * a heartbeat, a progress batch and an evaluation use the same envelope. */
export function validateEvent(event: LivenessEvent): void {
  invariant(event.schema === 1, "invalid liveness event schema");
  invariant(isName(event.jobId), "invalid liveness job id");
  invariant(Number.isSafeInteger(event.attempt) && event.attempt >= 1, "invalid liveness attempt");
  invariant(isCount(event.sequence), "invalid liveness sequence");
  invariant(typeof event.phase === "string" && event.phase.length > 0 && event.phase.length <= 128, "invalid liveness phase");
  invariant(["heartbeat", "progress", "evaluation"].includes(event.kind), "invalid liveness event kind");
  invariant(isIso(event.at), "invalid liveness timestamp");
  invariant(isCount(event.resource.cpuMs) && isCount(event.resource.wallMs) &&
    (event.resource.deviceMs === undefined || isCount(event.resource.deviceMs)), "invalid liveness resource counters");
  invariant(isCount(event.sampleCount), "invalid liveness sample count");
  if (event.work !== undefined) {
    invariant(isCount(event.work.accepted) && isCount(event.work.attempted), "invalid work counters");
    invariant(event.work.attempted > 0, "work ratio requires a positive denominator");
    invariant(event.work.accepted <= event.work.attempted, "accepted units cannot exceed attempted units");
    invariant(typeof event.work.unit === "string" && event.work.unit.length > 0 && event.work.unit.length <= 64,
      "work ratio requires comparable units");
  }
  if (event.durationsMs !== undefined) {
    invariant(Array.isArray(event.durationsMs) && event.durationsMs.length <= 100_000, "invalid duration batch");
    for (const d of event.durationsMs) invariant(typeof d === "number" && Number.isFinite(d) && d > 0, "durations must be positive");
  }
  if (event.score !== undefined) {
    invariant(typeof event.score.value === "number" && Number.isFinite(event.score.value), "invalid score value");
    invariant(isName(event.score.evaluator), "invalid evaluator identity");
  }
}

export interface WorkRatioReport {
  phase: string;
  unit: string;
  accepted: number;
  attempted: number;
  ratio: number;
  opensDiagnosis: boolean;
  reason: string;
}

/** Effective work ratio: accepted / attempted within one declared phase.
 * Requires a positive denominator and one comparable unit, and refuses to
 * blend phases because "accepted tokens over attempted steps" is not a ratio
 * of anything. A low ratio opens a diagnosis only — cache hits and rejected
 * samples are often expected behaviour. */
export function effectiveWorkRatio(
  input: { phase: string; accepted: number; attempted: number; unit: string },
  options: { minRatio?: number } = {},
): WorkRatioReport {
  invariant(isName(input.phase), "invalid work phase");
  invariant(typeof input.unit === "string" && input.unit.length > 0 && input.unit.length <= 64, "invalid work unit");
  invariant(isCount(input.accepted) && isCount(input.attempted), "invalid work counters");
  invariant(input.attempted > 0, "work ratio requires a positive denominator");
  invariant(input.accepted <= input.attempted, "accepted units cannot exceed attempted units");
  const minRatio = options.minRatio ?? DEFAULT_MIN_WORK_RATIO;
  invariant(typeof minRatio === "number" && minRatio >= 0 && minRatio <= 1, "invalid minimum work ratio");
  const ratio = input.accepted / input.attempted;
  return {
    phase: input.phase, unit: input.unit, accepted: input.accepted, attempted: input.attempted, ratio,
    opensDiagnosis: ratio < minRatio,
    reason: ratio < minRatio
      ? `${input.phase}: accepted ${input.accepted}/${input.attempted} ${input.unit} (${ratio.toFixed(3)} < ${minRatio})`
      : `${input.phase}: accepted ${input.accepted}/${input.attempted} ${input.unit}`,
  };
}

/** Nearest-rank percentile over an ascending array; p in (0, 1]. */
export function percentile(sorted: readonly number[], p: number): number {
  invariant(sorted.length > 0, "percentile needs samples");
  invariant(p > 0 && p <= 1, "invalid percentile");
  const rank = Math.ceil(p * sorted.length);
  return sorted[Math.min(sorted.length - 1, rank - 1)]!;
}

export interface SkewReport {
  samples: number;
  p50: number;
  p99: number;
  ratio: number;
  flagged: boolean;
  reason: string;
}

/** Straggler skew: p99 / p50 over comparable unit durations. Requires a
 * positive median. A flag needs two full windows (2 × 1,000 comparable
 * units); with fewer samples the caller inspects overdue units and deadline
 * misses instead (`slowUnits`). Timeouts stay in final scoring. */
export function stragglerSkew(durations: readonly number[], options: { flagFactor?: number } = {}): SkewReport {
  invariant(durations.length > 0, "skew needs samples");
  for (const d of durations) invariant(typeof d === "number" && Number.isFinite(d) && d > 0, "durations must be positive");
  const flagFactor = options.flagFactor ?? SKEW_FLAG_FACTOR;
  invariant(typeof flagFactor === "number" && flagFactor > 0, "invalid skew factor");
  const sorted = [...durations].sort((a, b) => a - b);
  const p50 = percentile(sorted, 0.5);
  const p99 = percentile(sorted, 0.99);
  invariant(p50 > 0, "skew requires a positive median");
  const ratio = p99 / p50;
  const enough = sorted.length >= 2 * SKEW_WINDOW_UNITS;
  const flagged = enough && ratio > flagFactor;
  return {
    samples: sorted.length, p50, p99, ratio, flagged,
    reason: !enough
      ? `only ${sorted.length} comparable units; inspect overdue units and deadline misses`
      : flagged
        ? `p99/p50 = ${ratio.toFixed(2)}× over ${sorted.length} units exceeds ${flagFactor}×; give slow cases their own concurrency and time budget`
        : `p99/p50 = ${ratio.toFixed(2)}× over ${sorted.length} units`,
  };
}

export interface SlowUnit {
  id: string;
  durationMs: number;
  deadlineMs: number;
}

/** Small-sample fallback: which units are overdue, and which missed their
 * deadline. Kept separate from skew so a timeout never hides in a percentile. */
export function slowUnits(units: readonly SlowUnit[], now: number): { overdue: string[]; missed: string[] } {
  invariant(Number.isSafeInteger(now), "invalid now");
  const overdue: string[] = [];
  const missed: string[] = [];
  for (const unit of units) {
    invariant(isName(unit.id), "invalid unit id");
    invariant(typeof unit.durationMs === "number" && Number.isFinite(unit.durationMs) && unit.durationMs >= 0, "invalid unit duration");
    invariant(typeof unit.deadlineMs === "number" && Number.isFinite(unit.deadlineMs) && unit.deadlineMs > 0, "invalid deadline");
    if (unit.durationMs > unit.deadlineMs) missed.push(unit.id);
    else if (unit.durationMs >= 0.9 * unit.deadlineMs) overdue.push(unit.id);
  }
  return { overdue, missed };
}

export interface ScoreSample {
  at: string;
  /** Frozen score for the evaluator identity; larger is better unless the
   * caller negates it. */
  value: number;
  /** Cumulative device-hours at this sample, when velocity is device-based. */
  deviceHours?: number;
  evaluator: string;
}

export interface VelocityReport {
  state: "moving" | "plateau" | "unknown";
  signedChange: number | null;
  hours: number | null;
  perHour: number | null;
  samples: number;
  reason: string;
}

/** Objective velocity: signed change in the frozen score per device-hour or
 * wall-hour. Direction is preserved (a regression is negative). Sparse scores,
 * stale scores, mixed evaluators and a zero-length span are unknown. A period
 * with no useful change and a long enough span is a plateau, which calls for
 * verifying the evaluator and testing a competing hypothesis — not for
 * assuming progress. */
export function objectiveVelocity(
  samples: readonly ScoreSample[],
  options: {
    basis?: "wall" | "device";
    now?: number;
    staleMs?: number;
    minSamples?: number;
    plateauSpanMs?: number;
    minUsefulPerHour?: number;
  } = {},
): VelocityReport {
  const basis = options.basis ?? "wall";
  invariant(basis === "wall" || basis === "device", "invalid velocity basis");
  const staleMs = options.staleMs ?? DEFAULT_STALE_SCORE_MS;
  const minSamples = options.minSamples ?? 3;
  const plateauSpanMs = options.plateauSpanMs ?? DEFAULT_PLATEAU_SPAN_MS;
  const minUsefulPerHour = options.minUsefulPerHour ?? DEFAULT_MIN_USEFUL_PER_HOUR;
  invariant(Number.isSafeInteger(staleMs) && staleMs > 0, "invalid score staleness window");
  invariant(Number.isSafeInteger(minSamples) && minSamples >= 2, "invalid minimum sample count");
  invariant(Number.isSafeInteger(plateauSpanMs) && plateauSpanMs >= 0, "invalid plateau span");
  invariant(typeof minUsefulPerHour === "number" && minUsefulPerHour >= 0, "invalid useful change threshold");
  const unknown = (reason: string): VelocityReport =>
    ({ state: "unknown", signedChange: null, hours: null, perHour: null, samples: samples.length, reason });
  if (samples.length < minSamples) return unknown(`only ${samples.length} scores; a sparse score is unknown`);
  const ordered = [...samples].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const first = ordered[0]!, last = ordered[ordered.length - 1]!;
  invariant(isIso(first.at) && isIso(last.at), "invalid score timestamp");
  invariant(typeof first.value === "number" && Number.isFinite(first.value) &&
    typeof last.value === "number" && Number.isFinite(last.value), "invalid score value");
  for (const s of ordered) {
    invariant(s.evaluator === first.evaluator, "velocity needs one frozen evaluator identity");
    invariant(Number.isFinite(s.value), "invalid score value");
  }
  const now = options.now;
  if (now !== undefined && Number.isSafeInteger(now) && now - Date.parse(last.at) > staleMs) {
    return unknown(`newest score is ${Math.round((now - Date.parse(last.at)) / 1000)}s old; a stale score is unknown`);
  }
  let hours: number;
  if (basis === "device") {
    for (const s of ordered) {
      invariant(typeof s.deviceHours === "number" && Number.isFinite(s.deviceHours) && s.deviceHours >= 0,
        "device velocity needs cumulative device-hours");
    }
    for (let i = 1; i < ordered.length; i++) {
      invariant(ordered[i]!.deviceHours! >= ordered[i - 1]!.deviceHours!, "device-hours must not decrease");
    }
    hours = last.deviceHours! - first.deviceHours!;
  } else {
    hours = (Date.parse(last.at) - Date.parse(first.at)) / 3_600_000;
  }
  invariant(hours >= 0, "score span cannot be negative");
  if (hours === 0) return unknown("zero-length score span; velocity is unknown");
  const signedChange = last.value - first.value;
  const perHour = signedChange / hours;
  const spanMs = Date.parse(last.at) - Date.parse(first.at);
  if (Math.abs(perHour) <= minUsefulPerHour && spanMs >= plateauSpanMs) {
    return {
      state: "plateau", signedChange, hours, perHour, samples: samples.length,
      reason: `score moved ${signedChange} over ${hours.toFixed(2)}h (${perHour.toFixed(4)}/h); verify the evaluator and test a competing hypothesis`,
    };
  }
  return {
    state: "moving", signedChange, hours, perHour, samples: samples.length,
    reason: `score moved ${signedChange} over ${hours.toFixed(2)}h (${perHour.toFixed(4)}/h)`,
  };
}

export type ControlKind = "reversible-setting" | "experimental-arm";
export type ControlStatus = "REQUESTED" | "APPLIED" | "EXPIRED" | "REJECTED";

export interface ControlRecord {
  schema: 1;
  jobId: string;
  attempt: number;
  owner: number;
  sequence: number;
  setting: string;
  value: string | number | boolean;
  kind: ControlKind;
  status: ControlStatus;
  reason?: string;
  configVersion?: number;
  requestedAt: string;
  expiresAt: string;
  appliedAt?: string;
}

export interface ControlRequest {
  jobId: string;
  attempt: number;
  owner: number;
  sequence: number;
  setting: string;
  value: string | number | boolean;
  kind?: ControlKind;
  ttlMs?: number;
  now?: number;
}

export interface ControlAck {
  jobId: string;
  attempt: number;
  sequence: number;
  owner: number;
  configVersion: number;
  /** Control applies only at a safe boundary, never mid-write. */
  atSafeBoundary: boolean;
  now?: number;
}

export const DEFAULT_CONTROL_TTL_MS = 30 * 60_000;

/** Durable, gap-tolerant control channel.
 *
 * A request persists job ID, attempt, owner generation, an increasing
 * sequence, the requested change and an expiry — then a worker acknowledges
 * the resulting configuration version at a safe boundary. Because the record
 * is the single source of truth, a lost reply is reconciled by re-sending the
 * same sequence (replay returns the stored record instead of applying twice).
 * Data, scoring or scientific-condition changes are never applied in place:
 * they are recorded as a new experimental arm. */
export class ControlChannel {
  private readonly store: StateStore;

  constructor(directory: string) {
    this.store = new StateStore(directory, "control");
  }

  private key(jobId: string, attempt: number): string {
    invariant(isName(jobId), "invalid control job id");
    invariant(Number.isSafeInteger(attempt) && attempt >= 1, "invalid control attempt");
    return `control.${jobId}.${attempt}`;
  }

  get(jobId: string, attempt: number): ControlRecord | undefined {
    return this.store.get(this.key(jobId, attempt)) as ControlRecord | undefined;
  }

  request(request: ControlRequest): { record: ControlRecord; replayed: boolean } {
    const now = request.now ?? Date.now();
    invariant(Number.isSafeInteger(now), "invalid now");
    const ttlMs = request.ttlMs ?? DEFAULT_CONTROL_TTL_MS;
    invariant(Number.isSafeInteger(ttlMs) && ttlMs > 0, "invalid control expiry");
    invariant(typeof request.jobId === "string" && isName(request.jobId), "invalid control job id");
    invariant(Number.isSafeInteger(request.attempt) && request.attempt >= 1, "invalid control attempt");
    invariant(Number.isSafeInteger(request.owner) && request.owner >= 1, "invalid control owner generation");
    invariant(isCount(request.sequence), "invalid control sequence");
    invariant(typeof request.setting === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(request.setting),
      "invalid control setting");
    invariant(["string", "number", "boolean"].includes(typeof request.value) &&
      (typeof request.value !== "number" || Number.isFinite(request.value)), "invalid control value");
    const kind = request.kind ?? "reversible-setting";
    invariant(kind === "reversible-setting" || kind === "experimental-arm", "invalid control kind");

    const existing = this.get(request.jobId, request.attempt);
    if (existing !== undefined && existing.sequence === request.sequence) {
      invariant(existing.owner === request.owner && existing.setting === request.setting &&
        existing.value === request.value, "control request replay drift");
      return { record: existing, replayed: true };
    }
    if (existing !== undefined) {
      invariant(request.sequence > existing.sequence, "control sequence must increase");
      invariant(request.owner >= existing.owner, "control owner generation must not regress");
    }
    const record: ControlRecord = {
      schema: 1, jobId: request.jobId, attempt: request.attempt, owner: request.owner,
      sequence: request.sequence, setting: request.setting, value: request.value, kind,
      status: kind === "experimental-arm" ? "REJECTED" : "REQUESTED",
      requestedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
    };
    if (kind === "experimental-arm") {
      record.reason = "changes to data, scoring or scientific conditions create a new experimental arm";
    }
    this.store.put(this.key(request.jobId, request.attempt), record);
    return { record, replayed: false };
  }

  /** Worker acknowledgement. Applies only a declared reversible setting, only
   * at a safe boundary, only to the current owner/sequence and only before
   * expiry. Returns the persisted record either way. */
  acknowledge(ack: ControlAck): { applied: boolean; record: ControlRecord | undefined; reason: string } {
    const now = ack.now ?? Date.now();
    invariant(Number.isSafeInteger(now), "invalid now");
    invariant(isCount(ack.sequence), "invalid control sequence");
    invariant(Number.isSafeInteger(ack.owner) && ack.owner >= 1, "invalid control owner generation");
    invariant(Number.isSafeInteger(ack.configVersion) && ack.configVersion >= 1, "invalid configuration version");
    invariant(typeof ack.atSafeBoundary === "boolean", "invalid boundary flag");
    const record = this.get(ack.jobId, ack.attempt);
    if (record === undefined) return { applied: false, record: undefined, reason: "no control request for this job and attempt" };
    if (record.sequence !== ack.sequence) return { applied: false, record, reason: "acknowledgement does not match the current sequence" };
    if (record.owner !== ack.owner) return { applied: false, record, reason: "acknowledgement is from an older owner generation" };
    if (record.kind !== "reversible-setting") return { applied: false, record, reason: record.reason ?? "not a reversible setting" };
    if (record.status === "APPLIED") {
      invariant(record.configVersion === ack.configVersion, "control acknowledgement replay drift");
      return { applied: true, record, reason: "already applied; replayed acknowledgement" };
    }
    if (record.status === "EXPIRED" || record.status === "REJECTED") {
      return { applied: false, record, reason: `control request is ${record.status}` };
    }
    if (now > Date.parse(record.expiresAt)) {
      const expired: ControlRecord = { ...record, status: "EXPIRED" };
      this.store.put(this.key(record.jobId, record.attempt), expired);
      return { applied: false, record: expired, reason: "control request expired before acknowledgement" };
    }
    if (!ack.atSafeBoundary) return { applied: false, record, reason: "not at a safe boundary; retry later" };
    const applied: ControlRecord = {
      ...record, status: "APPLIED", configVersion: ack.configVersion, appliedAt: new Date(now).toISOString(),
    };
    this.store.put(this.key(record.jobId, record.attempt), applied);
    return { applied: true, record: applied, reason: `applied ${record.setting}=${String(record.value)} at configuration version ${ack.configVersion}` };
  }

  /** Expire unanswered requests. A lost reply is reconciled by reading the
   * record (or re-requesting the same sequence), never by re-applying. */
  reconcile(jobId: string, attempt: number, now = Date.now()): ControlRecord | undefined {
    invariant(Number.isSafeInteger(now), "invalid now");
    const record = this.get(jobId, attempt);
    if (record === undefined || record.status !== "REQUESTED") return record;
    if (now <= Date.parse(record.expiresAt)) return record;
    const expired: ControlRecord = { ...record, status: "EXPIRED" };
    this.store.put(this.key(jobId, attempt), expired);
    return expired;
  }
}

export interface LivenessDeadlines {
  heartbeatMs: number;
  progressMs: number;
  evaluationMs: number;
}

export interface LivenessReport {
  current: { jobId: string; attempt: number } | null;
  heartbeat: "fresh" | "stale" | "unknown";
  progress: "fresh" | "stale" | "unknown";
  evaluation: "fresh" | "stale" | "unknown";
  workRatio?: WorkRatioReport;
  skew?: SkewReport;
  velocity?: VelocityReport;
  diagnoses: string[];
}

export interface AssessOptions {
  now: number;
  deadlines: LivenessDeadlines;
  minWorkRatio?: number;
  skewFactor?: number;
  /** Wall-hour or device-hour basis for objective velocity. */
  velocityBasis?: "wall" | "device";
  staleScoreMs?: number;
  plateauSpanMs?: number;
  minUsefulPerHour?: number;
}

/** Combine the signals for one (job, attempt). Each contact type has its own
 * deadline; dedupe is by (jobId, attempt, sequence), so replayed events after
 * a reconnect never double-count units or scores. */
export function assessLiveness(events: readonly LivenessEvent[], options: AssessOptions): LivenessReport {
  invariant(Number.isSafeInteger(options.now), "invalid now");
  for (const key of ["heartbeatMs", "progressMs", "evaluationMs"] as const) {
    invariant(Number.isSafeInteger(options.deadlines[key]) && options.deadlines[key] > 0, `invalid ${key} deadline`);
  }
  const seen = new Set<string>();
  const unique: LivenessEvent[] = [];
  for (const event of events) {
    validateEvent(event);
    const key = eventKey(event);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(event);
  }
  const lastOf = (attempt: number, kind: EventKind): number | null => {
    let last: number | null = null;
    for (const event of unique) {
      if (event.attempt !== attempt || event.kind !== kind) continue;
      const at = Date.parse(event.at);
      if (last === null || at > last) last = at;
    }
    return last;
  };
  const firstOf = (attempt: number): number | null => {
    let first: number | null = null;
    for (const event of unique) {
      if (event.attempt !== attempt) continue;
      const at = Date.parse(event.at);
      if (first === null || at < first) first = at;
    }
    return first;
  };
  const freshness = (attempt: number, kind: EventKind, deadlineMs: number): "fresh" | "stale" | "unknown" => {
    const last = lastOf(attempt, kind);
    if (last !== null) return options.now - last <= deadlineMs ? "fresh" : "stale";
    // The kind has never appeared on this attempt. Its own deadline still runs
    // from the attempt's first contact, otherwise a heartbeat-only attempt
    // would hide a missing progress or evaluation signal forever.
    const first = firstOf(attempt);
    return first !== null && options.now - first > deadlineMs ? "stale" : "unknown";
  };
  // Highest attempt is the current generation; events from older attempts
  // remain for audit but do not feed signals.
  let attempt: number | null = null;
  let jobId: string | null = null;
  for (const event of unique) {
    if (attempt === null || event.attempt > attempt) { attempt = event.attempt; jobId = event.jobId; }
  }
  const own = attempt === null ? [] : unique.filter(e => e.attempt === attempt && e.jobId === jobId);
  const report: LivenessReport = {
    current: attempt === null ? null : { jobId: jobId!, attempt },
    heartbeat: "unknown", progress: "unknown", evaluation: "unknown",
    diagnoses: [],
  };
  if (attempt === null) {
    report.diagnoses.push("no events; contact, progress and movement are all unknown");
    return report;
  }
  report.heartbeat = freshness(attempt, "heartbeat", options.deadlines.heartbeatMs);
  report.progress = freshness(attempt, "progress", options.deadlines.progressMs);
  report.evaluation = freshness(attempt, "evaluation", options.deadlines.evaluationMs);
  if (report.heartbeat === "stale") report.diagnoses.push("heartbeat deadline missed; the controller cannot establish contact");
  if (report.progress === "stale") report.diagnoses.push("progress deadline missed; a heartbeat alone does not establish execution progress");
  if (report.evaluation === "stale") report.diagnoses.push("evaluation deadline missed; movement toward the goal is unknown");

  for (const work of own) {
    if (work.work === undefined) continue;
    const ratio = effectiveWorkRatio(
      { phase: work.phase, accepted: work.work.accepted, attempted: work.work.attempted, unit: work.work.unit },
      { minRatio: options.minWorkRatio },
    );
    if (report.workRatio === undefined) report.workRatio = ratio;
    else {
      // Only the same phase and unit are comparable; report the worst ratio.
      invariant(report.workRatio.phase === ratio.phase && report.workRatio.unit === ratio.unit,
        "work ratios from different phases or units are not comparable");
      if (ratio.ratio < report.workRatio.ratio) report.workRatio = ratio;
    }
  }
  if (report.workRatio?.opensDiagnosis) report.diagnoses.push(report.workRatio.reason);

  const durations = own.flatMap(e => e.durationsMs ?? []);
  if (durations.length > 0) {
    report.skew = stragglerSkew(durations, { flagFactor: options.skewFactor });
    if (report.skew.flagged) report.diagnoses.push(report.skew.reason);
  }

  const scores: ScoreSample[] = own.filter(e => e.score !== undefined).map(e => ({
    at: e.at, value: e.score!.value, evaluator: e.score!.evaluator,
    deviceHours: e.resource.deviceMs === undefined ? undefined : e.resource.deviceMs / 3_600_000,
  }));
  if (scores.length > 0) {
    report.velocity = objectiveVelocity(scores, {
      basis: options.velocityBasis, staleMs: options.staleScoreMs,
      plateauSpanMs: options.plateauSpanMs, minUsefulPerHour: options.minUsefulPerHour,
    });
    if (report.velocity.state === "plateau") report.diagnoses.push(report.velocity.reason);
  }
  return report;
}

export type SupervisorMode = "observe" | "act";

export interface SupervisorOptions {
  mode?: SupervisorMode;
  cooldownMs?: number;
  falseAlarmBudget?: number;
}

export interface SupervisorDecision {
  report: LivenessReport;
  /** Recommendation only. "diagnose" never mutates the job. */
  action: "none" | "diagnose";
  blocked?: "observation-mode" | "cooldown" | "false-alarm-budget";
  cooldownRemainingMs: number;
}

/** Event-log-backed supervisor. Defaults to observation mode: it records and
 * reports, and its action is a recommendation the caller may ignore. Acting
 * requires explicit mode "act" plus remaining false-alarm budget and an
 * expired cooldown, both tuned by replaying healthy traces first. */
export class StallSupervisor {
  private readonly store: StateStore;
  private readonly mode: SupervisorMode;
  private readonly cooldownMs: number;
  private falseAlarmBudget: number;
  private lastActionAt: number | null = null;

  constructor(directory: string, options: SupervisorOptions = {}) {
    this.store = new StateStore(directory, "liveness");
    this.mode = options.mode ?? "observe";
    invariant(this.mode === "observe" || this.mode === "act", "invalid supervisor mode");
    this.cooldownMs = options.cooldownMs ?? 5 * 60_000;
    invariant(Number.isSafeInteger(this.cooldownMs) && this.cooldownMs >= 0, "invalid supervisor cooldown");
    this.falseAlarmBudget = options.falseAlarmBudget ?? 0;
    invariant(Number.isSafeInteger(this.falseAlarmBudget) && this.falseAlarmBudget >= 0, "invalid false-alarm budget");
  }

  /** Persist an event. Returns false for a replayed (jobId, attempt,
   * sequence); throws when a replay carries different content, because that
   * is drift, not a duplicate. */
  record(event: LivenessEvent): boolean {
    validateEvent(event);
    const key = `event.${eventKey(event)}`;
    const existing = this.store.get(key) as LivenessEvent | undefined;
    if (existing !== undefined) {
      invariant(JSON.stringify(existing) === JSON.stringify(event), "liveness event replay drift");
      return false;
    }
    this.store.put(key, event);
    return true;
  }

  events(jobId: string, attempt: number): LivenessEvent[] {
    return this.store.prefix(`event.${jobId}.${attempt}.`)
      .map(record => record.value as LivenessEvent)
      .sort((a, b) => a.sequence - b.sequence);
  }

  assess(jobId: string, attempt: number, options: AssessOptions): SupervisorDecision {
    const report = assessLiveness(this.events(jobId, attempt), options);
    const cooldownRemainingMs = this.lastActionAt === null ? 0
      : Math.max(0, this.lastActionAt + this.cooldownMs - options.now);
    if (report.diagnoses.length === 0) {
      return { report, action: "none", cooldownRemainingMs };
    }
    if (this.mode === "observe") return { report, action: "none", blocked: "observation-mode", cooldownRemainingMs };
    if (this.falseAlarmBudget <= 0) return { report, action: "none", blocked: "false-alarm-budget", cooldownRemainingMs };
    if (cooldownRemainingMs > 0) return { report, action: "none", blocked: "cooldown", cooldownRemainingMs };
    this.falseAlarmBudget -= 1;
    this.lastActionAt = options.now;
    return { report, action: "diagnose", cooldownRemainingMs: this.cooldownMs };
  }

  /** Replay known healthy traces to measure false alarms before acting. Each
   * trace is a full event list for one (job, attempt) over time; the final
   * prefix is assessed. A trace with any diagnosis is a false alarm. */
  replayHealthy(
    traces: readonly (readonly LivenessEvent[])[],
    optionsFor: (trace: readonly LivenessEvent[]) => AssessOptions,
  ): { falseAlarms: number; traces: number; withinBudget: boolean } {
    let falseAlarms = 0;
    for (const trace of traces) {
      const report = assessLiveness(trace, optionsFor(trace));
      if (report.diagnoses.length > 0) falseAlarms += 1;
    }
    return { falseAlarms, traces: traces.length, withinBudget: falseAlarms <= this.falseAlarmBudget };
  }

  get modeName(): SupervisorMode { return this.mode; }
  get remainingFalseAlarmBudget(): number { return this.falseAlarmBudget; }
}
