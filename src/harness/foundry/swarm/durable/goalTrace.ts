/** Critical-path telemetry for `/goal`, observation-only.
 *
 * Gap: `/goal` reported that it started and that it finished, but not where
 * the wall-clock went. A long run could not answer "which part of the
 * critical path can still be shortened", and an A/B between two features
 * could not tell a faster run from an equal run at equal time.
 *
 * This module implements the plan's scoring record:
 *   - timestamp goal start, submission, first useful step, durable
 *     checkpoint, independent score and final acceptance;
 *   - break critical-path time into queue, setup, useful work, evaluation
 *     and recovery, refusing overlapping segments so no interval is counted
 *     twice;
 *   - keep digests, verdicts and resource counters for every arm;
 *   - label replay, simulation and live results separately, and refuse to
 *     compare runs across those labels;
 *   - retain every run record so a later trial can test a better design.
 *
 * It decides nothing on its own: `compareRuns` returns a recommendation
 * (`keep` | `revert_default` | `insufficient_evidence`) and never applies it.
 * Reverting a default must still reconcile in-flight jobs under their
 * original protocol via the job lifecycle, not through this record.
 *
 * Default OFF: `goalTraceEnabled()` gates construction at call sites, so an
 * existing run behaves exactly as before unless FUTURE_CODE_GOAL_TRACE=1.
 * Neither a milestone nor an accepted verdict is independent acceptance. */
import { digest, invariant } from "../../kernel.ts";
import { StateStore } from "./stateStore.ts";

export const GOAL_TRACE_SCHEMA = 1;
export const GOAL_TRACE_ENV = "FUTURE_CODE_GOAL_TRACE";
export const GOAL_TRACE_TRUST = "OBSERVATION_NOT_ACCEPTANCE";

export function goalTraceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[GOAL_TRACE_ENV] === "1";
}

/** Ordered milestones of the plan's scoring rule. Each may be recorded once. */
export const MILESTONE_ORDER = [
  "goal_start",
  "submission",
  "first_useful_step",
  "durable_checkpoint",
  "independent_score",
  "final_acceptance",
] as const;
export type MilestoneName = typeof MILESTONE_ORDER[number];

/** Critical-path buckets. A segment belongs to exactly one. */
export const TRACE_PHASES = ["queue", "setup", "useful", "evaluation", "recovery"] as const;
export type TracePhase = typeof TRACE_PHASES[number];

/** Results are labelled so a replay never masquerades as a live trial. */
export const TRACE_PROVENANCE = ["live", "replay", "simulation"] as const;
export type Provenance = typeof TRACE_PROVENANCE[number];

export interface TraceSegment {
  phase: TracePhase;
  start: string;
  end: string;
  note?: string;
}

export interface TraceDigest {
  kind: string;
  /** Lowercase hex sha256 of the recorded artifact or inputs. */
  value: string;
  at: string;
}

export interface TraceVerdict {
  metric: string;
  value: number;
  evaluator: string;
  accepted: boolean;
  at: string;
}

export interface ResourceCounters {
  cpuMs: number;
  wallMs: number;
  deviceMs?: number;
  sampleCount: number;
}

export interface ArmTrace {
  schema: 1;
  trust: typeof GOAL_TRACE_TRUST;
  arm: string;
  provenance: Provenance;
  milestones: Partial<Record<MilestoneName, string>>;
  segments: TraceSegment[];
  digests: TraceDigest[];
  verdicts: TraceVerdict[];
  resources: ResourceCounters;
  createdAt: string;
  updatedAt: string;
}

const MAX_SEGMENTS = 10_000;
const MAX_DIGESTS = 1_000;
const MAX_VERDICTS = 1_000;

function isIso(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function isName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
}
function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}
function ms(iso: string): number { return Date.parse(iso); }

export interface BeginInput {
  arm: string;
  provenance: Provenance;
  /** Usually the goal start; recorded as the first milestone. */
  at?: string;
  /** Refuse to overwrite an existing arm unless explicitly reset. */
  reset?: boolean;
}

export interface SegmentInput {
  phase: TracePhase;
  start: string;
  end: string;
  note?: string;
}

/** Compute the non-overlapping phase budget of one arm.
 *
 * Every segment is clipped to the observed critical path, which runs from
 * `goal_start` (or the effective start, the earliest segment) to
 * `final_acceptance` (or the effective end, the latest segment). Segments
 * cannot overlap each other — `GoalTrace.segment` refuses an overlap — so the
 * per-phase totals never double count. Time inside the critical path that no
 * segment covers is reported separately as `unaccountedMs` rather than being
 * attributed to a phase. */
export interface CriticalPathReport {
  arm: string;
  provenance: Provenance;
  effectiveStart: string;
  effectiveEnd: string;
  totalMs: number;
  phases: { phase: TracePhase; ms: number; share: number }[];
  unaccountedMs: number;
  milestones: { name: MilestoneName; at: string; sinceStartMs: number }[];
  missingMilestones: MilestoneName[];
  /** Later milestones recorded before earlier ones: a real anomaly. */
  outOfOrder: MilestoneName[];
  scored: boolean;
}

export interface CompareOptions {
  /** Verdict metric that must be equivalent across the two arms. Defaults to
   * requiring the whole verdict set to match. */
  metric?: string;
  /** Extra time the candidate may cost and still count as "no slower". */
  toleranceMs?: number;
  /** Absolute value slack allowed per verdict value. */
  valueTolerance?: number;
}

export interface CompareReport {
  baseline: string;
  candidate: string;
  comparable: boolean;
  timeDeltaMs: number;
  slower: boolean;
  equivalentOutputs: boolean;
  recommendation: "keep" | "revert_default" | "insufficient_evidence";
  reason: string;
}

export class GoalTrace {
  private readonly store: StateStore;

  constructor(root: string, name = "goal-trace") {
    this.store = new StateStore(`${root.replace(/\/+$/, "")}/.future-code`, name);
  }

  private load(arm: string): ArmTrace | undefined {
    this.store.refresh();
    const value = this.store.get(`arm.${arm}`);
    return value === undefined ? undefined : (value as ArmTrace);
  }

  private require(arm: string): ArmTrace {
    invariant(isName(arm), "invalid trace arm");
    const trace = this.load(arm);
    invariant(trace !== undefined, `unknown trace arm: ${arm}`);
    return trace;
  }

  private save(trace: ArmTrace): void {
    invariant(trace.segments.length <= MAX_SEGMENTS, "trace exceeds segment bound");
    invariant(trace.digests.length <= MAX_DIGESTS, "trace exceeds digest bound");
    invariant(trace.verdicts.length <= MAX_VERDICTS, "trace exceeds verdict bound");
    trace.updatedAt = new Date().toISOString();
    this.store.put(`arm.${trace.arm}`, trace);
  }

  begin(input: BeginInput): ArmTrace {
    invariant(isName(input.arm), "invalid trace arm");
    invariant((TRACE_PROVENANCE as readonly string[]).includes(input.provenance), "invalid trace provenance");
    const at = input.at ?? new Date().toISOString();
    invariant(isIso(at), "invalid trace start");
    const existing = this.load(input.arm);
    invariant(existing === undefined || input.reset === true,
      `trace arm already exists: ${input.arm}; pass reset to replace it`);
    const trace: ArmTrace = {
      schema: 1,
      trust: GOAL_TRACE_TRUST,
      arm: input.arm,
      provenance: input.provenance,
      milestones: { goal_start: at },
      segments: [],
      digests: [],
      verdicts: [],
      resources: { cpuMs: 0, wallMs: 0, sampleCount: 0 },
      createdAt: at,
      updatedAt: at,
    };
    this.save(trace);
    return trace;
  }

  /** Record one milestone. A repeated name must describe the same instant;
   * timestamps never move backwards, so the recorded order stays meaningful. */
  milestone(arm: string, name: MilestoneName, at = new Date().toISOString()): ArmTrace {
    invariant((MILESTONE_ORDER as readonly string[]).includes(name), "invalid milestone name");
    invariant(isIso(at), "invalid milestone timestamp");
    const trace = this.require(arm);
    const previous = trace.milestones[name];
    invariant(previous === undefined || previous === at,
      `milestone ${name} already recorded at ${previous}`);
    for (const recorded of Object.values(trace.milestones)) {
      invariant(ms(recorded) <= ms(at), `milestone ${name} predates an earlier milestone`);
    }
    trace.milestones[name] = at;
    this.save(trace);
    return trace;
  }

  /** Record one phase segment. Overlap with any existing segment is refused:
   * that is the structural guarantee against double-counted critical-path
   * time. Different phases cannot share an interval either — a worker that is
   * evaluating is not doing useful work. */
  segment(arm: string, input: SegmentInput): ArmTrace {
    invariant((TRACE_PHASES as readonly string[]).includes(input.phase), "invalid trace phase");
    invariant(isIso(input.start) && isIso(input.end), "invalid segment timestamps");
    invariant(ms(input.end) > ms(input.start), "segment must have positive duration");
    if (input.note !== undefined) {
      invariant(typeof input.note === "string" && input.note.length <= 512, "invalid segment note");
    }
    const trace = this.require(arm);
    for (const other of trace.segments) {
      const overlaps = ms(input.start) < ms(other.end) && ms(input.end) > ms(other.start);
      invariant(!overlaps,
        `segment ${input.phase} ${input.start}..${input.end} overlaps ${other.phase} ${other.start}..${other.end}; ` +
        "critical-path time would be double counted");
    }
    const goalStart = trace.milestones.goal_start;
    if (goalStart !== undefined) invariant(ms(input.start) >= ms(goalStart), "segment starts before goal_start");
    const acceptance = trace.milestones.final_acceptance;
    if (acceptance !== undefined) invariant(ms(input.end) <= ms(acceptance), "segment ends after final_acceptance");
    trace.segments.push({
      phase: input.phase,
      start: input.start,
      end: input.end,
      ...(input.note === undefined ? {} : { note: input.note }),
    });
    this.save(trace);
    return trace;
  }

  /** Record a digest for one arm (artifact, inputs, verifier identity). */
  digest(arm: string, input: { kind: string; value: string }, at = new Date().toISOString()): ArmTrace {
    invariant(isName(input.kind), "invalid digest kind");
    invariant(isSha256(input.value), "digest value must be a lowercase hex sha256");
    invariant(isIso(at), "invalid digest timestamp");
    const trace = this.require(arm);
    trace.digests.push({ kind: input.kind, value: input.value, at });
    this.save(trace);
    return trace;
  }

  /** Record a verdict for one arm; verdicts are per-arm, never blended. */
  verdict(arm: string, input: {
    metric: string; value: number; evaluator: string; accepted: boolean;
  }, at = new Date().toISOString()): ArmTrace {
    invariant(isName(input.metric), "invalid verdict metric");
    invariant(typeof input.value === "number" && Number.isFinite(input.value), "invalid verdict value");
    invariant(isName(input.evaluator), "invalid verdict evaluator");
    invariant(typeof input.accepted === "boolean", "invalid verdict acceptance");
    invariant(isIso(at), "invalid verdict timestamp");
    const trace = this.require(arm);
    trace.verdicts.push({
      metric: input.metric, value: input.value, evaluator: input.evaluator, accepted: input.accepted, at,
    });
    this.save(trace);
    return trace;
  }

  /** Add resource counters to one arm's running total. Counters are sums, so
   * a retried attempt adds to the arm instead of resetting it. */
  resource(arm: string, counters: Partial<ResourceCounters>): ArmTrace {
    const trace = this.require(arm);
    const add = (name: keyof ResourceCounters, value: number | undefined): void => {
      if (value === undefined) return;
      invariant(isCount(value), `invalid resource counter: ${name}`);
      const current = trace.resources[name];
      trace.resources[name] = (current ?? 0) + value;
    };
    add("cpuMs", counters.cpuMs);
    add("wallMs", counters.wallMs);
    add("deviceMs", counters.deviceMs);
    add("sampleCount", counters.sampleCount);
    this.save(trace);
    return trace;
  }

  read(arm: string): ArmTrace | undefined {
    return this.load(arm);
  }

  /** Every retained run record, in creation order. Retention is deliberate:
   * a later trial can test a better design against the same record. */
  all(): ArmTrace[] {
    this.store.refresh();
    return this.store.prefix("arm.")
      .map(record => record.value as ArmTrace)
      .sort((a, b) => ms(a.createdAt) - ms(b.createdAt) || a.arm.localeCompare(b.arm));
  }

  /** Phase budget for one arm. See `CriticalPathReport`. */
  criticalPath(arm: string): CriticalPathReport {
    const trace = this.require(arm);
    const segmentStarts = trace.segments.map(s => ms(s.start));
    const segmentEnds = trace.segments.map(s => ms(s.end));
    const startMs = trace.milestones.goal_start !== undefined
      ? ms(trace.milestones.goal_start)
      : segmentStarts.length > 0 ? Math.min(...segmentStarts) : ms(trace.createdAt);
    const endMs = trace.milestones.final_acceptance !== undefined
      ? ms(trace.milestones.final_acceptance)
      : segmentEnds.length > 0 ? Math.max(...segmentEnds) : startMs;
    invariant(endMs >= startMs, "critical path ends before it starts");
    const totalMs = endMs - startMs;

    const totals = new Map<TracePhase, number>(TRACE_PHASES.map(p => [p, 0]));
    let covered = 0;
    for (const segment of trace.segments) {
      const from = Math.max(ms(segment.start), startMs);
      const to = Math.min(ms(segment.end), endMs);
      if (to <= from) continue;
      totals.set(segment.phase, (totals.get(segment.phase) ?? 0) + (to - from));
      covered += to - from;
    }
    const phases = TRACE_PHASES.map(phase => {
      const value = totals.get(phase) ?? 0;
      return { phase, ms: value, share: totalMs > 0 ? value / totalMs : 0 };
    });

    const milestones = MILESTONE_ORDER
      .filter(name => trace.milestones[name] !== undefined)
      .map(name => {
        const at = trace.milestones[name]!;
        return { name, at, sinceStartMs: ms(at) - startMs };
      });
    const missingMilestones = MILESTONE_ORDER.filter(name => trace.milestones[name] === undefined);
    const outOfOrder: MilestoneName[] = [];
    for (let i = 1; i < milestones.length; i += 1) {
      if (ms(milestones[i]!.at) < ms(milestones[i - 1]!.at)) outOfOrder.push(milestones[i]!.name);
    }

    return {
      arm: trace.arm,
      provenance: trace.provenance,
      effectiveStart: new Date(startMs).toISOString(),
      effectiveEnd: new Date(endMs).toISOString(),
      totalMs,
      phases,
      unaccountedMs: Math.max(0, totalMs - covered),
      milestones,
      missingMilestones,
      outOfOrder,
      scored: trace.milestones.independent_score !== undefined && trace.milestones.final_acceptance !== undefined,
    };
  }

  /** Compare two arms and recommend whether a feature's default may stay on.
   * Never applies the recommendation. A revert must reconcile in-flight jobs
   * under their original protocol through the job lifecycle. */
  compareRuns(baselineArm: string, candidateArm: string, options: CompareOptions = {}): CompareReport {
    const baseline = this.require(baselineArm);
    const candidate = this.require(candidateArm);
    invariant(baseline.provenance === candidate.provenance,
      `refusing to compare ${baseline.provenance} against ${candidate.provenance} results; ` +
        "replay, simulation and live runs are labelled separately");
    const toleranceMs = options.toleranceMs ?? 0;
    const valueTolerance = options.valueTolerance ?? 0;
    invariant(typeof toleranceMs === "number" && toleranceMs >= 0, "invalid toleranceMs");
    invariant(typeof valueTolerance === "number" && valueTolerance >= 0, "invalid valueTolerance");
    if (options.metric !== undefined) invariant(isName(options.metric), "invalid compare metric");

    const basePath = this.criticalPath(baselineArm);
    const candPath = this.criticalPath(candidateArm);
    const comparable = basePath.scored && candPath.scored &&
      basePath.missingMilestones.length === 0 && candPath.missingMilestones.length === 0 &&
      basePath.outOfOrder.length === 0 && candPath.outOfOrder.length === 0;
    const timeDeltaMs = candPath.totalMs - basePath.totalMs;
    const slower = timeDeltaMs > toleranceMs;

    const selected = (trace: ArmTrace): TraceVerdict[] => options.metric === undefined
      ? [...trace.verdicts].sort((a, b) => a.metric.localeCompare(b.metric))
      : trace.verdicts.filter(v => v.metric === options.metric);
    const baseVerdicts = selected(baseline);
    const candVerdicts = selected(candidate);
    let equivalentOutputs = false;
    if (baseVerdicts.length > 0 && candVerdicts.length > 0) {
      const key = (v: TraceVerdict) => `${v.metric}|${v.evaluator}|${v.accepted}`;
      const baseKeys = [...new Set(baseVerdicts.map(key))].sort();
      const candKeys = [...new Set(candVerdicts.map(key))].sort();
      const sameShape = baseKeys.length === candKeys.length && baseKeys.every((k, i) => k === candKeys[i]);
      if (sameShape) {
        equivalentOutputs = baseVerdicts.every(b => {
          const match = candVerdicts.find(c => c.metric === b.metric && c.evaluator === b.evaluator);
          return match !== undefined && match.accepted === b.accepted &&
            Math.abs(match.value - b.value) <= valueTolerance;
        });
      }
    }

    if (!comparable) {
      return {
        baseline: baselineArm, candidate: candidateArm, comparable: false, timeDeltaMs, slower,
        equivalentOutputs, recommendation: "insufficient_evidence",
        reason: "both arms need all milestones, in order, and an independent score; rerun the missing steps",
      };
    }
    if (baseVerdicts.length === 0 || candVerdicts.length === 0) {
      return {
        baseline: baselineArm, candidate: candidateArm, comparable: true, timeDeltaMs, slower,
        equivalentOutputs: false, recommendation: "insufficient_evidence",
        reason: "no comparable verdicts recorded; a feature-on/off claim needs equivalent outputs",
      };
    }
    if (!equivalentOutputs) {
      return {
        baseline: baselineArm, candidate: candidateArm, comparable: true, timeDeltaMs, slower,
        equivalentOutputs: false, recommendation: "insufficient_evidence",
        reason: "outputs differ between arms; time or cost alone cannot justify shipping the feature",
      };
    }
    if (slower) {
      return {
        baseline: baselineArm, candidate: candidateArm, comparable: true, timeDeltaMs, slower,
        equivalentOutputs, recommendation: "revert_default",
        reason: `candidate is ${timeDeltaMs}ms slower on the critical path with equivalent outputs; ` +
          "revert its default for this workload and reconcile in-flight jobs under their original protocol",
      };
    }
    return {
      baseline: baselineArm, candidate: candidateArm, comparable: true, timeDeltaMs, slower,
      equivalentOutputs, recommendation: "keep",
      reason: `candidate is not slower (${timeDeltaMs}ms) with equivalent outputs`,
    };
  }

  /** Digest a payload for `digest()`; keeps the hex requirement local. */
  static fingerprint(value: unknown): string { return digest(value); }
}
