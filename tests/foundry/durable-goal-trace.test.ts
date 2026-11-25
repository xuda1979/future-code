import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GOAL_TRACE_ENV,
  GOAL_TRACE_SCHEMA,
  GOAL_TRACE_TRUST,
  GoalTrace,
  MILESTONE_ORDER,
  TRACE_PHASES,
  TRACE_PROVENANCE,
  goalTraceEnabled,
} from "../../src/harness/foundry/swarm/durable/goalTrace.ts";
import { digest } from "../../src/harness/foundry/kernel.ts";
import { StateStore } from "../../src/harness/foundry/swarm/durable/stateStore.ts";

const T0 = Date.parse("2026-11-24T10:00:00.000Z");
const at = (offsetMs: number): string => new Date(T0 + offsetMs).toISOString();
const D = (label: string): string => digest({ label });
const S = 1_000;

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "goal-trace-"));
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Overwrite one arm's record at the storage layer, bypassing the writer's
 * monotonic guard, so a record produced by a different writer can be replayed
 * into this one. */
function writeRawArm(dir: string, arm: string, milestones: Record<string, string>): void {
  const store = new StateStore(join(dir, ".future-code"), "goal-trace");
  store.put(`arm.${arm}`, {
    schema: 1,
    trust: GOAL_TRACE_TRUST,
    arm,
    provenance: "live",
    milestones,
    segments: [],
    digests: [],
    verdicts: [],
    resources: { cpuMs: 0, wallMs: 0, sampleCount: 0 },
    createdAt: at(0),
    updatedAt: at(0),
  });
}

/** A fully scored arm: all six milestones and no overlapping segments. */
function scoredArm(trace: GoalTrace, arm: string, provenance: "live" | "replay" | "simulation" = "live") {
  trace.begin({ arm, provenance, at: at(0) });
  trace.milestone(arm, "submission", at(2 * S));
  trace.milestone(arm, "first_useful_step", at(10 * S));
  trace.milestone(arm, "durable_checkpoint", at(40 * S));
  trace.milestone(arm, "independent_score", at(90 * S));
  trace.milestone(arm, "final_acceptance", at(100 * S));
  trace.segment(arm, { phase: "queue", start: at(0), end: at(2 * S) });
  trace.segment(arm, { phase: "setup", start: at(2 * S), end: at(10 * S) });
  trace.segment(arm, { phase: "useful", start: at(10 * S), end: at(40 * S) });
  trace.segment(arm, { phase: "evaluation", start: at(40 * S), end: at(90 * S) });
  trace.segment(arm, { phase: "recovery", start: at(90 * S), end: at(100 * S) });
  trace.verdict(arm, { metric: "score", value: 0.9, evaluator: "verifier", accepted: true }, at(90 * S));
  return trace;
}

test("goal trace is off unless the env flag is exactly 1", () => {
  assert.equal(GOAL_TRACE_ENV, "FUTURE_CODE_GOAL_TRACE");
  assert.equal(goalTraceEnabled({}), false);
  assert.equal(goalTraceEnabled({ [GOAL_TRACE_ENV]: "true" }), false);
  assert.equal(goalTraceEnabled({ [GOAL_TRACE_ENV]: "yes" }), false);
  assert.equal(goalTraceEnabled({ [GOAL_TRACE_ENV]: "1" }), true);
  assert.equal(GOAL_TRACE_SCHEMA, 1);
  assert.equal(GOAL_TRACE_TRUST, "OBSERVATION_NOT_ACCEPTANCE");
});

test("declared vocabularies follow the plan's scoring rule", () => {
  assert.deepEqual([...MILESTONE_ORDER], [
    "goal_start", "submission", "first_useful_step",
    "durable_checkpoint", "independent_score", "final_acceptance",
  ]);
  assert.deepEqual([...TRACE_PHASES], ["queue", "setup", "useful", "evaluation", "recovery"]);
  assert.deepEqual([...TRACE_PROVENANCE], ["live", "replay", "simulation"]);
});

test("begin records the goal start and stamps observation trust", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  const record = trace.begin({ arm: "arm-a", provenance: "live", at: at(0) });
  assert.equal(record.schema, 1);
  assert.equal(record.trust, "OBSERVATION_NOT_ACCEPTANCE");
  assert.equal(record.arm, "arm-a");
  assert.equal(record.provenance, "live");
  assert.equal(record.milestones.goal_start, at(0));
  assert.deepEqual(record.segments, []);
  assert.deepEqual(record.resources, { cpuMs: 0, wallMs: 0, sampleCount: 0 });
  assert.deepEqual(trace.read("arm-a"), record);
}));

test("begin refuses to overwrite an existing arm without reset", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  trace.begin({ arm: "arm-a", provenance: "live", at: at(0) });
  assert.throws(() => trace.begin({ arm: "arm-a", provenance: "live", at: at(0) }), /already exists/);
  const reset = trace.begin({ arm: "arm-a", provenance: "live", at: at(5 * S), reset: true });
  assert.equal(reset.milestones.goal_start, at(5 * S));
  assert.deepEqual(reset.segments, []);
}));

test("begin rejects bad arm names, provenance and timestamps", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  assert.throws(() => trace.begin({ arm: "", provenance: "live" }), /arm/);
  assert.throws(() => trace.begin({ arm: "has space", provenance: "live" }), /arm/);
  assert.throws(() => trace.begin({ arm: "a", provenance: "fake" as never }), /provenance/);
  assert.throws(() => trace.begin({ arm: "a", provenance: "live", at: "not-a-date" }), /start/);
}));

test("milestones validate names and never move backwards", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  trace.begin({ arm: "a", provenance: "live", at: at(0) });
  trace.milestone("a", "submission", at(2 * S));
  assert.throws(() => trace.milestone("a", "submission", at(3 * S)), /already recorded/);
  // Same timestamp is idempotent.
  trace.milestone("a", "submission", at(2 * S));
  assert.throws(() => trace.milestone("a", "first_useful_step", at(1 * S)), /predates/);
  assert.throws(() => trace.milestone("a", "nope" as never, at(4 * S)), /milestone name/);
}));

test("segments cannot overlap: critical-path time is never double counted", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  trace.begin({ arm: "a", provenance: "live", at: at(0) });
  trace.segment("a", { phase: "useful", start: at(10 * S), end: at(40 * S) });
  // Full containment.
  assert.throws(
    () => trace.segment("a", { phase: "evaluation", start: at(20 * S), end: at(30 * S) }),
    /overlaps|double counted/i,
  );
  // Partial overlap on the tail.
  assert.throws(
    () => trace.segment("a", { phase: "recovery", start: at(39 * S), end: at(45 * S) }),
    /overlaps/i,
  );
  // Adjacent (end == start) is allowed: no shared instant.
  trace.segment("a", { phase: "evaluation", start: at(40 * S), end: at(50 * S) });
  assert.equal(trace.read("a")!.segments.length, 2);
}));

test("segments validate phase, duration, notes, and stay inside the goal window", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  trace.begin({ arm: "a", provenance: "live", at: at(10 * S) });
  assert.throws(
    () => trace.segment("a", { phase: "idle" as never, start: at(10 * S), end: at(20 * S) }),
    /phase/,
  );
  assert.throws(
    () => trace.segment("a", { phase: "useful", start: at(20 * S), end: at(20 * S) }),
    /positive duration/,
  );
  assert.throws(
    () => trace.segment("a", { phase: "useful", start: at(0), end: at(20 * S) }),
    /before goal_start/,
  );
  trace.milestone("a", "final_acceptance", at(30 * S));
  assert.throws(
    () => trace.segment("a", { phase: "useful", start: at(20 * S), end: at(31 * S) }),
    /after final_acceptance/,
  );
  trace.segment("a", { phase: "useful", start: at(10 * S), end: at(20 * S), note: "primary work" });
  assert.equal(trace.read("a")!.segments[0]!.note, "primary work");
}));

test("criticalPath breaks time into non-overlapping phases that sum to the total", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  scoredArm(trace, "arm-a");
  const report = trace.criticalPath("arm-a");
  assert.equal(report.totalMs, 100 * S);
  assert.equal(report.effectiveStart, at(0));
  assert.equal(report.effectiveEnd, at(100 * S));
  assert.equal(report.unaccountedMs, 0);
  const byPhase = Object.fromEntries(report.phases.map(p => [p.phase, p.ms]));
  assert.deepEqual(byPhase, {
    queue: 2 * S, setup: 8 * S, useful: 30 * S, evaluation: 50 * S, recovery: 10 * S,
  });
  const sum = report.phases.reduce((acc, p) => acc + p.ms, 0);
  assert.equal(sum, report.totalMs);
  assert.equal(report.phases.find(p => p.phase === "evaluation")!.share, 0.5);
  assert.deepEqual(report.missingMilestones, []);
  assert.deepEqual(report.outOfOrder, []);
  assert.equal(report.scored, true);
  assert.equal(report.provenance, "live");
}));

test("gaps between segments are unaccounted, not attributed to a phase", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  trace.begin({ arm: "a", provenance: "live", at: at(0) });
  trace.milestone("a", "final_acceptance", at(100 * S));
  trace.segment("a", { phase: "queue", start: at(0), end: at(10 * S) });
  trace.segment("a", { phase: "useful", start: at(30 * S), end: at(60 * S) });
  const report = trace.criticalPath("a");
  assert.equal(report.totalMs, 100 * S);
  assert.equal(report.unaccountedMs, 100 * S - 10 * S - 30 * S);
  const sum = report.phases.reduce((acc, p) => acc + p.ms, 0);
  assert.equal(sum, 40 * S);
}));

test("milestone offsets are measured from the recorded goal start", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  trace.begin({ arm: "a", provenance: "live", at: at(5 * S) });
  trace.milestone("a", "submission", at(7 * S));
  trace.milestone("a", "independent_score", at(50 * S));
  const report = trace.criticalPath("a");
  const offsets = Object.fromEntries(report.milestones.map(m => [m.name, m.sinceStartMs]));
  assert.equal(offsets.goal_start, 0);
  assert.equal(offsets.submission, 2 * S);
  assert.equal(offsets.independent_score, 45 * S);
  assert.deepEqual(report.missingMilestones, [
    "first_useful_step", "durable_checkpoint", "final_acceptance",
  ]);
  assert.equal(report.scored, false);
}));

test("a late milestone recorded before an earlier one reports out of order", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  trace.begin({ arm: "a", provenance: "live", at: at(0) });
  // `milestone` refuses to stamp backwards, so an inconsistent record can
  // only arrive from an older writer; inject it through the store the same
  // way a merged record would arrive.
  writeRawArm(dir, "a", {
    goal_start: at(0),
    submission: at(20 * S),
    first_useful_step: at(5 * S),
  });
  const report = trace.criticalPath("a");
  assert.deepEqual(report.outOfOrder, ["first_useful_step"]);
}));

test("digests, verdicts and resource counters are kept per arm", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  trace.begin({ arm: "a", provenance: "live", at: at(0) });
  trace.begin({ arm: "b", provenance: "live", at: at(0) });
  trace.digest("a", { kind: "artifact", value: D("a") }, at(10 * S));
  trace.digest("a", { kind: "inputs", value: D("in") }, at(11 * S));
  trace.verdict("a", { metric: "score", value: 0.8, evaluator: "verifier", accepted: true }, at(20 * S));
  trace.verdict("a", { metric: "cost", value: 12, evaluator: "meter", accepted: true }, at(21 * S));
  trace.resource("a", { cpuMs: 500, wallMs: 1200, sampleCount: 3 });
  trace.resource("a", { cpuMs: 250, wallMs: 800, sampleCount: 1 });

  const a = trace.read("a")!;
  const b = trace.read("b")!;
  assert.equal(a.digests.length, 2);
  assert.equal(a.digests[0]!.value, D("a"));
  assert.equal(a.verdicts.length, 2);
  assert.deepEqual(a.resources, { cpuMs: 750, wallMs: 2000, sampleCount: 4 });
  assert.deepEqual(b.digests, []);
  assert.deepEqual(b.resources, { cpuMs: 0, wallMs: 0, sampleCount: 0 });
}));

test("digest values must be lowercase hex sha256", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  trace.begin({ arm: "a", provenance: "live", at: at(0) });
  assert.throws(() => trace.digest("a", { kind: "artifact", value: "ABC" }), /sha256/);
  assert.throws(() => trace.digest("a", { kind: "", value: D("x") }), /digest kind/);
  assert.throws(() => trace.resource("a", { cpuMs: -1 }), /counter/);
  assert.throws(() => trace.resource("a", { cpuMs: 1.5 }), /counter/);
}));

test("verdicts reject malformed fields", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  trace.begin({ arm: "a", provenance: "live", at: at(0) });
  assert.throws(() => trace.verdict("a", { metric: "s c", value: 1, evaluator: "v", accepted: true }), /metric/);
  assert.throws(() => trace.verdict("a", { metric: "s", value: NaN, evaluator: "v", accepted: true }), /value/);
  assert.throws(() => trace.verdict("a", { metric: "s", value: 1, evaluator: "", accepted: true }), /evaluator/);
}));

test("unknown arms are refused everywhere", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  assert.throws(() => trace.milestone("ghost", "submission"), /unknown trace arm/);
  assert.throws(() => trace.segment("ghost", { phase: "useful", start: at(1), end: at(2) }), /unknown trace arm/);
  assert.throws(() => trace.criticalPath("ghost"), /unknown trace arm/);
}));

test("records persist across instances", () => withDir((dir) => {
  const first = new GoalTrace(dir);
  scoredArm(first, "arm-a");
  const second = new GoalTrace(dir);
  const report = second.criticalPath("arm-a");
  assert.equal(report.totalMs, 100 * S);
  assert.deepEqual(second.all().map(t => t.arm), ["arm-a"]);
}));

test("all retains every arm record for a later trial", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  trace.begin({ arm: "arm-a", provenance: "live", at: at(0) });
  trace.begin({ arm: "arm-b", provenance: "simulation", at: at(S) });
  trace.begin({ arm: "arm-c", provenance: "replay", at: at(2 * S) });
  assert.deepEqual(trace.all().map(t => t.arm), ["arm-a", "arm-b", "arm-c"]);
  assert.deepEqual(trace.all().map(t => t.provenance), ["live", "simulation", "replay"]);
}));

test("compareRuns keeps a feature that is not slower with equivalent outputs", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  scoredArm(trace, "baseline");
  scoredArm(trace, "candidate");
  const report = trace.compareRuns("baseline", "candidate");
  assert.equal(report.comparable, true);
  assert.equal(report.equivalentOutputs, true);
  assert.equal(report.timeDeltaMs, 0);
  assert.equal(report.slower, false);
  assert.equal(report.recommendation, "keep");
}));

test("compareRuns reverts a slower default with equivalent outputs", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  scoredArm(trace, "baseline");
  trace.begin({ arm: "candidate", provenance: "live", at: at(0) });
  trace.milestone("candidate", "submission", at(2 * S));
  trace.milestone("candidate", "first_useful_step", at(10 * S));
  trace.milestone("candidate", "durable_checkpoint", at(50 * S));
  trace.milestone("candidate", "independent_score", at(110 * S));
  trace.milestone("candidate", "final_acceptance", at(120 * S));
  trace.segment("candidate", { phase: "useful", start: at(0), end: at(120 * S) });
  trace.verdict("candidate", { metric: "score", value: 0.9, evaluator: "verifier", accepted: true }, at(110 * S));
  const report = trace.compareRuns("baseline", "candidate");
  assert.equal(report.comparable, true);
  assert.equal(report.timeDeltaMs, 20 * S);
  assert.equal(report.slower, true);
  assert.equal(report.recommendation, "revert_default");
  assert.match(report.reason, /reconcile in-flight jobs/);
}));

test("compareRuns honours a time tolerance", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  scoredArm(trace, "baseline");
  trace.begin({ arm: "candidate", provenance: "live", at: at(0) });
  trace.milestone("candidate", "submission", at(2 * S));
  trace.milestone("candidate", "first_useful_step", at(10 * S));
  trace.milestone("candidate", "durable_checkpoint", at(41 * S));
  trace.milestone("candidate", "independent_score", at(91 * S));
  trace.milestone("candidate", "final_acceptance", at(102 * S));
  trace.segment("candidate", { phase: "useful", start: at(0), end: at(102 * S) });
  trace.verdict("candidate", { metric: "score", value: 0.9, evaluator: "verifier", accepted: true }, at(91 * S));
  assert.equal(trace.compareRuns("baseline", "candidate").recommendation, "revert_default");
  assert.equal(trace.compareRuns("baseline", "candidate", { toleranceMs: 5 * S }).recommendation, "keep");
}));

test("compareRuns refuses to ship when outputs differ", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  scoredArm(trace, "baseline");
  trace.begin({ arm: "candidate", provenance: "live", at: at(0) });
  trace.milestone("candidate", "submission", at(2 * S));
  trace.milestone("candidate", "first_useful_step", at(10 * S));
  trace.milestone("candidate", "durable_checkpoint", at(40 * S));
  trace.milestone("candidate", "independent_score", at(90 * S));
  trace.milestone("candidate", "final_acceptance", at(100 * S));
  trace.segment("candidate", { phase: "useful", start: at(0), end: at(100 * S) });
  // Lower score: a faster run that changed the output must not ship.
  trace.verdict("candidate", { metric: "score", value: 0.4, evaluator: "verifier", accepted: true }, at(90 * S));
  const report = trace.compareRuns("baseline", "candidate");
  assert.equal(report.comparable, true);
  assert.equal(report.equivalentOutputs, false);
  assert.equal(report.recommendation, "insufficient_evidence");
  assert.match(report.reason, /outputs differ/);
  // A declared value tolerance makes them equivalent again.
  assert.equal(trace.compareRuns("baseline", "candidate", { valueTolerance: 0.6 }).recommendation, "keep");
}));

test("compareRuns needs scored, ordered arms", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  scoredArm(trace, "baseline");
  trace.begin({ arm: "candidate", provenance: "live", at: at(0) });
  trace.milestone("candidate", "submission", at(2 * S));
  trace.verdict("candidate", { metric: "score", value: 0.9, evaluator: "verifier", accepted: true }, at(3 * S));
  const report = trace.compareRuns("baseline", "candidate");
  assert.equal(report.comparable, false);
  assert.equal(report.recommendation, "insufficient_evidence");

  trace.begin({ arm: "unordered", provenance: "live", at: at(0) });
  writeRawArm(dir, "unordered", {
    goal_start: at(0),
    submission: at(20 * S),
    first_useful_step: at(5 * S),
    durable_checkpoint: at(40 * S),
    independent_score: at(90 * S),
    final_acceptance: at(100 * S),
  });
  trace.verdict("unordered", { metric: "score", value: 0.9, evaluator: "verifier", accepted: true }, at(90 * S));
  assert.equal(trace.compareRuns("baseline", "unordered").comparable, false);
}));

test("compareRuns refuses to blend provenance labels", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  scoredArm(trace, "baseline", "live");
  scoredArm(trace, "replayed", "replay");
  assert.throws(() => trace.compareRuns("baseline", "replayed"), /replay, simulation and live/);
  scoredArm(trace, "sim", "simulation");
  assert.throws(() => trace.compareRuns("baseline", "sim"), /labelled separately/);
  // Comparing two replays is fine.
  scoredArm(trace, "replayed-2", "replay");
  assert.equal(trace.compareRuns("replayed", "replayed-2").recommendation, "keep");
}));

test("metric-scoped comparison ignores verdicts for other metrics", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  scoredArm(trace, "baseline");
  scoredArm(trace, "candidate");
  trace.verdict("baseline", { metric: "cost", value: 10, evaluator: "meter", accepted: true }, at(95 * S));
  trace.verdict("candidate", { metric: "cost", value: 99, evaluator: "meter", accepted: true }, at(95 * S));
  assert.equal(trace.compareRuns("baseline", "candidate").recommendation, "insufficient_evidence");
  assert.equal(trace.compareRuns("baseline", "candidate", { metric: "score" }).recommendation, "keep");
  assert.equal(trace.compareRuns("baseline", "candidate", { metric: "cost" }).recommendation, "insufficient_evidence");
  assert.throws(() => trace.compareRuns("baseline", "candidate", { metric: "bad metric" }), /compare metric/);
}));

test("compareRuns needs verdicts on both sides", () => withDir((dir) => {
  const trace = new GoalTrace(dir);
  scoredArm(trace, "baseline");
  trace.begin({ arm: "candidate", provenance: "live", at: at(0) });
  trace.milestone("candidate", "submission", at(2 * S));
  trace.milestone("candidate", "first_useful_step", at(10 * S));
  trace.milestone("candidate", "durable_checkpoint", at(40 * S));
  trace.milestone("candidate", "independent_score", at(90 * S));
  trace.milestone("candidate", "final_acceptance", at(100 * S));
  trace.segment("candidate", { phase: "useful", start: at(0), end: at(100 * S) });
  const report = trace.compareRuns("baseline", "candidate");
  assert.equal(report.recommendation, "insufficient_evidence");
  assert.match(report.reason, /no comparable verdicts/);
}));

test("fingerprint digests a payload canonically", () => {
  const a = GoalTrace.fingerprint({ b: 1, a: [2, 3] });
  const b = GoalTrace.fingerprint({ a: [2, 3], b: 1 });
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
});
