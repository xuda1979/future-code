import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LIVENESS_ENV, livenessEnabled, eventKey, validateEvent, effectiveWorkRatio, percentile,
  stragglerSkew, slowUnits, objectiveVelocity, ControlChannel, assessLiveness, StallSupervisor,
} from "../../src/harness/foundry/swarm/durable/liveness.ts";
import type { LivenessEvent } from "../../src/harness/foundry/swarm/durable/liveness.ts";

const T0 = Date.parse("2026-11-24T10:00:00.000Z");
const at = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

function ev(over: Partial<LivenessEvent> = {}): LivenessEvent {
  return {
    schema: 1, jobId: "job-1", attempt: 1, sequence: 1, phase: "build", kind: "heartbeat",
    at: at(0), resource: { cpuMs: 10, wallMs: 20 }, sampleCount: 1, ...over,
  };
}

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "liveness-"));
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("liveness is opt-in through the environment", () => {
  assert.equal(livenessEnabled({}), false);
  assert.equal(livenessEnabled({ [LIVENESS_ENV]: "1" }), true);
  assert.equal(livenessEnabled({ [LIVENESS_ENV]: "true" }), false);
});

test("the event envelope carries job, attempt, sequence, phase, time, resources and samples", () => {
  validateEvent(ev());
  assert.equal(eventKey(ev()), "job-1.1.1");
  assert.throws(() => validateEvent({ ...ev(), jobId: "" }), /invalid liveness job id/);
  assert.throws(() => validateEvent({ ...ev(), attempt: 0 }), /invalid liveness attempt/);
  assert.throws(() => validateEvent({ ...ev(), sequence: -1 }), /invalid liveness sequence/);
  assert.throws(() => validateEvent({ ...ev(), at: "not-a-date" }), /invalid liveness timestamp/);
  assert.throws(() => validateEvent({ ...ev(), sampleCount: 1.5 }), /invalid liveness sample count/);
  assert.throws(() => validateEvent({ ...ev(), resource: { cpuMs: -1, wallMs: 2 } }), /invalid liveness resource counters/);
  // Work ratios need a positive denominator, observable units and no inflation.
  assert.throws(() => validateEvent({ ...ev(), work: { accepted: 0, attempted: 0, unit: "step" } }),
    /positive denominator/);
  assert.throws(() => validateEvent({ ...ev(), work: { accepted: 3, attempted: 2, unit: "step" } }),
    /cannot exceed/);
  assert.throws(() => validateEvent({ ...ev(), work: { accepted: 1, attempted: 2, unit: "" } }), /comparable units/);
  assert.throws(() => validateEvent({ ...ev(), durationsMs: [0] }), /must be positive/);
  assert.throws(() => validateEvent({ ...ev(), score: { value: 1, evaluator: "" } }), /invalid evaluator identity/);
});

test("effective work ratio opens a diagnosis but does not veto expected rejections", () => {
  const healthy = effectiveWorkRatio({ phase: "verify", accepted: 90, attempted: 100, unit: "test" });
  assert.equal(healthy.ratio, 0.9);
  assert.equal(healthy.opensDiagnosis, false);
  const poor = effectiveWorkRatio({ phase: "verify", accepted: 2, attempted: 10, unit: "test" });
  assert.equal(poor.opensDiagnosis, true);
  assert.match(poor.reason, /accepted 2\/10 test/);
  assert.throws(() => effectiveWorkRatio({ phase: "verify", accepted: 0, attempted: 0, unit: "test" }),
    /positive denominator/);
  assert.throws(() => effectiveWorkRatio({ phase: "verify", accepted: 1, attempted: 2, unit: "" }), /invalid work unit/);
  assert.throws(() => effectiveWorkRatio({ phase: "verify", accepted: 1, attempted: 2, unit: "x" }, { minRatio: 2 }),
    /invalid minimum work ratio/);
});

test("percentiles are nearest-rank and reject empty samples or bad p", () => {
  const sorted = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(percentile(sorted, 0.5), 5);
  assert.equal(percentile(sorted, 0.99), 10);
  assert.equal(percentile([7], 1), 7);
  assert.throws(() => percentile([], 0.5), /needs samples/);
  assert.throws(() => percentile(sorted, 0), /invalid percentile/);
  assert.throws(() => percentile(sorted, 1.5), /invalid percentile/);
});

test("straggler skew flags only over two full windows and keeps the small-sample fallback", () => {
  // 1,000 units: below two windows, so never flagged even with a huge tail.
  const oneWindow = [...Array(999).fill(100), 100_000];
  const small = stragglerSkew(oneWindow);
  assert.equal(small.flagged, false);
  assert.match(small.reason, /only 1000 comparable units/);

  // Two full windows of comparable units with a genuine slow tail: flagged.
  // The tail must reach p99 (nearest rank), i.e. the slowest >=1% of units.
  const twoWindows = [...Array(1_970).fill(100), ...Array(30).fill(100_000)];
  const flagged = stragglerSkew(twoWindows);
  assert.equal(flagged.flagged, true);
  assert.ok(flagged.ratio > 15);
  assert.match(flagged.reason, /own concurrency and time budget/);

  // Two windows but tame tail: not flagged.
  const tame = [...Array(1_970).fill(100), ...Array(30).fill(500)];
  assert.equal(stragglerSkew(tame).flagged, false);

  assert.throws(() => stragglerSkew([]), /needs samples/);
  assert.throws(() => stragglerSkew([100], { flagFactor: 0 }), /invalid skew factor/);
});

test("overdue units and deadline misses are inspected separately from percentiles", () => {
  const report = slowUnits([
    { id: "fast", durationMs: 100, deadlineMs: 1000 },
    { id: "near", durationMs: 950, deadlineMs: 1000 },
    { id: "late", durationMs: 1200, deadlineMs: 1000 },
  ], T0);
  assert.deepEqual(report.overdue, ["near"]);
  assert.deepEqual(report.missed, ["late"]);
  assert.throws(() => slowUnits([{ id: "bad", durationMs: 1, deadlineMs: 0 }], T0), /invalid deadline/);
});

test("objective velocity is signed, needs one frozen evaluator, and treats sparse or stale scores as unknown", () => {
  const score = (offsetMs: number, value: number, evaluator = "eval.accuracy") =>
    ({ at: at(offsetMs), value, evaluator });
  const moving = objectiveVelocity([score(0, 0.5), score(3_600_000, 0.6), score(7_200_000, 0.7)],
    { basis: "wall", now: T0 + 7_200_000 });
  assert.equal(moving.state, "moving");
  assert.ok(Math.abs(moving.signedChange! - 0.2) < 1e-9);
  assert.ok(Math.abs(moving.perHour! - 0.1) < 1e-9);

  // Regressions keep their sign: velocity may be negative.
  const regressing = objectiveVelocity([score(0, 0.7), score(3_600_000, 0.65), score(7_200_000, 0.6)],
    { now: T0 + 7_200_000 });
  assert.equal(regressing.state, "moving");
  assert.ok(regressing.signedChange! < 0);

  // A sparse score is unknown.
  assert.equal(objectiveVelocity([score(0, 0.5)], {}).state, "unknown");
  // A stale score is unknown even when the shape is right.
  const stale = objectiveVelocity([score(0, 0.5), score(3_600_000, 0.6), score(7_200_000, 0.7)],
    { now: T0 + 7_200_000 + 3_600_000, staleMs: 60_000 });
  assert.equal(stale.state, "unknown");
  assert.match(stale.reason, /stale score is unknown/);
  // Mixed evaluators cannot be compared.
  assert.throws(() => objectiveVelocity([score(0, 0.5), score(3_600_000, 0.6),
    score(7_200_000, 0.7, "eval.other")], {}), /one frozen evaluator identity/);
  // Zero-length span is unknown rather than infinite.
  assert.equal(objectiveVelocity([score(0, 0.5), score(0, 0.6), score(0, 0.7)], {}).state, "unknown");

  // Device-hour velocity uses cumulative counters and refuses to go backwards.
  const device = [
    { ...score(0, 0.5), deviceHours: 0 },
    { ...score(3_600_000, 0.6), deviceHours: 2 },
    { ...score(7_200_000, 0.7), deviceHours: 4 },
  ];
  const byDevice = objectiveVelocity(device, { basis: "device", now: T0 + 7_200_000 });
  assert.ok(Math.abs(byDevice.perHour! - 0.05) < 1e-9);
  assert.throws(() => objectiveVelocity([{ ...score(0, 0.5), deviceHours: 1 },
    { ...score(3_600_000, 0.6), deviceHours: 0 }, { ...score(7_200_000, 0.7), deviceHours: 2 }],
  { basis: "device" }), /must not decrease/);
});

test("a sustained flat score is a plateau that asks for evaluator verification", () => {
  const flat = objectiveVelocity([
    { at: at(0), value: 0.6, evaluator: "eval.accuracy" },
    { at: at(20 * 60_000), value: 0.6, evaluator: "eval.accuracy" },
    { at: at(40 * 60_000), value: 0.6, evaluator: "eval.accuracy" },
  ], { now: T0 + 40 * 60_000, plateauSpanMs: 30 * 60_000 });
  assert.equal(flat.state, "plateau");
  assert.match(flat.reason, /verify the evaluator/);
  // A short flat stretch is not yet a plateau.
  const brief = objectiveVelocity([
    { at: at(0), value: 0.6, evaluator: "eval.accuracy" },
    { at: at(60_000), value: 0.6, evaluator: "eval.accuracy" },
    { at: at(120_000), value: 0.6, evaluator: "eval.accuracy" },
  ], { now: T0 + 120_000, plateauSpanMs: 30 * 60_000 });
  assert.equal(brief.state, "moving");
});

test("control requests persist identity and replay by sequence instead of applying twice", () => {
  withDir(dir => {
    const channel = new ControlChannel(dir);
    const request = { jobId: "job-1", attempt: 1, owner: 2, sequence: 5, setting: "maxWorkers", value: 4,
      now: T0, ttlMs: 60_000 };
    const first = channel.request(request);
    assert.equal(first.replayed, false);
    assert.equal(first.record.status, "REQUESTED");
    assert.equal(first.record.expiresAt, at(60_000));

    // A lost reply is reconciled by re-sending the same sequence.
    const replay = channel.request(request);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.record, first.record);
    // Same sequence with different content is drift, not a duplicate.
    assert.throws(() => channel.request({ ...request, value: 8 }), /control request replay drift/);
    // Sequence must increase.
    assert.throws(() => channel.request({ ...request, sequence: 4, value: 2 }), /must increase/);
    // Owner generation must not regress.
    assert.throws(() => channel.request({ ...request, sequence: 6, owner: 1 }), /must not regress/);
  });
});

test("only reversible settings apply, only at a safe boundary, and the ack records the config version", () => {
  withDir(dir => {
    const channel = new ControlChannel(dir);
    const request = { jobId: "job-1", attempt: 1, owner: 1, sequence: 1, setting: "maxWorkers", value: 4, now: T0 };

    assert.equal(channel.acknowledge({ jobId: "job-1", attempt: 1, sequence: 9, owner: 1,
      configVersion: 1, atSafeBoundary: true, now: T0 }).applied, false);

    channel.request(request);
    // No acknowledgement before a safe boundary.
    const early = channel.acknowledge({ jobId: "job-1", attempt: 1, sequence: 1, owner: 1,
      configVersion: 2, atSafeBoundary: false, now: T0 + 1000 });
    assert.equal(early.applied, false);
    assert.match(early.reason, /not at a safe boundary/);

    const applied = channel.acknowledge({ jobId: "job-1", attempt: 1, sequence: 1, owner: 1,
      configVersion: 2, atSafeBoundary: true, now: T0 + 2000 });
    assert.equal(applied.applied, true);
    assert.equal(applied.record!.status, "APPLIED");
    assert.equal(applied.record!.configVersion, 2);
    assert.equal(applied.record!.appliedAt, at(2000));

    // A replayed acknowledgement returns the same version; a different one is drift.
    assert.equal(channel.acknowledge({ jobId: "job-1", attempt: 1, sequence: 1, owner: 1,
      configVersion: 2, atSafeBoundary: true, now: T0 + 3000 }).applied, true);
    assert.throws(() => channel.acknowledge({ jobId: "job-1", attempt: 1, sequence: 1, owner: 1,
      configVersion: 3, atSafeBoundary: true, now: T0 + 3000 }), /replay drift/);

    // An older owner cannot acknowledge the newer request.
    channel.request({ ...request, sequence: 2, owner: 2, setting: "maxWorkers", value: 6 });
    const oldOwner = channel.acknowledge({ jobId: "job-1", attempt: 1, sequence: 2, owner: 1,
      configVersion: 4, atSafeBoundary: true, now: T0 + 4000 });
    assert.equal(oldOwner.applied, false);
    assert.match(oldOwner.reason, /older owner generation/);
  });
});

test("expired control requests never apply, and data/scoring changes become a new arm", () => {
  withDir(dir => {
    const channel = new ControlChannel(dir);
    channel.request({ jobId: "job-1", attempt: 1, owner: 1, sequence: 1, setting: "batchSize", value: 8,
      now: T0, ttlMs: 1000 });
    const late = channel.acknowledge({ jobId: "job-1", attempt: 1, sequence: 1, owner: 1,
      configVersion: 2, atSafeBoundary: true, now: T0 + 5000 });
    assert.equal(late.applied, false);
    assert.match(late.reason, /expired/);

    const reconciled = channel.reconcile("job-1", 1, T0 + 5000);
    assert.equal(reconciled!.status, "EXPIRED");

    // Changing data, scoring or scientific conditions is a new experimental arm.
    const arm = channel.request({ jobId: "job-2", attempt: 1, owner: 1, sequence: 1, setting: "dataset",
      value: "v2", kind: "experimental-arm", now: T0 });
    assert.equal(arm.record.status, "REJECTED");
    assert.match(arm.record.reason!, /new experimental arm/);
    const ack = channel.acknowledge({ jobId: "job-2", attempt: 1, sequence: 1, owner: 1,
      configVersion: 3, atSafeBoundary: true, now: T0 + 10 });
    assert.equal(ack.applied, false);
    assert.equal(channel.get("job-2", 1)!.status, "REJECTED");
    // An unanswered request expires; a rejected arm is not resurrected by reconcile.
    channel.request({ jobId: "job-3", attempt: 1, owner: 1, sequence: 1, setting: "batchSize", value: 4,
      now: T0, ttlMs: 1000 });
    assert.equal(channel.reconcile("job-3", 1, T0).status, "REQUESTED");
    assert.equal(channel.reconcile("job-3", 1, T0 + 5000).status, "EXPIRED");
  });
});

test("each contact type has its own deadline, dedupe is by (job, attempt, sequence), and older attempts are ignored", () => {
  const events: LivenessEvent[] = [
    ev({ sequence: 1, kind: "heartbeat", at: at(0) }),
    ev({ sequence: 2, kind: "progress", at: at(1000) }),
    ev({ sequence: 3, kind: "evaluation", at: at(2000), score: { value: 0.5, evaluator: "eval.accuracy" } }),
    // A replayed event must not be double-counted.
    ev({ sequence: 3, kind: "evaluation", at: at(2000), score: { value: 0.5, evaluator: "eval.accuracy" } }),
    // An older attempt is history, not the current generation.
    ev({ attempt: 1, sequence: 1, kind: "heartbeat", at: at(0) }),
  ];
  const fresh = assessLiveness(events, {
    now: T0 + 3000,
    deadlines: { heartbeatMs: 10_000, progressMs: 10_000, evaluationMs: 10_000 },
  });
  assert.deepEqual(fresh.current, { jobId: "job-1", attempt: 1 });
  assert.equal(fresh.heartbeat, "fresh");
  assert.equal(fresh.progress, "fresh");
  assert.equal(fresh.evaluation, "fresh");
  assert.deepEqual(fresh.diagnoses, []);

  // Heartbeat alone, within the progress deadline, is not yet a stall: contact
  // is established, execution is merely unknown.
  const contactOnly = assessLiveness([
    ev({ sequence: 1, kind: "heartbeat", at: at(0) }),
    ev({ sequence: 5, kind: "heartbeat", at: at(9000) }),
  ], { now: T0 + 9000, deadlines: { heartbeatMs: 10_000, progressMs: 10_000, evaluationMs: 10_000 } });
  assert.equal(contactOnly.progress, "unknown");
  assert.deepEqual(contactOnly.diagnoses, []);

  // If progress never appears, its own deadline still runs from first contact.
  const noProgress = assessLiveness([
    ev({ sequence: 1, kind: "heartbeat", at: at(0) }),
    ev({ sequence: 5, kind: "heartbeat", at: at(9000) }),
  ], { now: T0 + 12_000, deadlines: { heartbeatMs: 10_000, progressMs: 5000, evaluationMs: 10_000 } });
  assert.equal(noProgress.heartbeat, "fresh");
  assert.equal(noProgress.progress, "stale");
  assert.match(noProgress.diagnoses.join("\n"), /progress deadline missed/);

  // Once the progress deadline passes, contact is no longer enough.
  const stalled = assessLiveness([
    ev({ sequence: 1, kind: "heartbeat", at: at(0) }),
    ev({ sequence: 2, kind: "progress", at: at(500) }),
    ev({ sequence: 3, kind: "heartbeat", at: at(8000) }),
  ], { now: T0 + 8000, deadlines: { heartbeatMs: 10_000, progressMs: 5000, evaluationMs: 10_000 } });
  assert.equal(stalled.heartbeat, "fresh");
  assert.equal(stalled.progress, "stale");
  assert.match(stalled.diagnoses.join("\n"), /a heartbeat alone does not establish execution progress/);
});

test("assessed signals surface ratio, skew, velocity and a plateau on the current attempt", () => {
  const events: LivenessEvent[] = [];
  for (let i = 0; i < 3; i++) {
    events.push(ev({
      sequence: i + 1, kind: "evaluation", at: at(i * 20 * 60_000),
      score: { value: 0.6, evaluator: "eval.accuracy" },
      resource: { cpuMs: 100, wallMs: 100, deviceMs: i * 3_600_000 },
    }));
  }
  events.push(ev({ sequence: 10, kind: "progress", phase: "verify", at: at(1_000),
    work: { accepted: 2, attempted: 10, unit: "test" } }));
  events.push(ev({ sequence: 11, kind: "progress", phase: "verify", at: at(2_000),
    durationsMs: [...Array(1_970).fill(100), ...Array(30).fill(100_000)] }));

  const report = assessLiveness(events, {
    now: T0 + 40 * 60_000,
    // Generous deadlines: this case is about signal math, not missing deadlines.
    deadlines: { heartbeatMs: 60 * 60_000, progressMs: 60 * 60_000, evaluationMs: 60 * 60_000 },
    velocityBasis: "device", plateauSpanMs: 30 * 60_000,
  });
  assert.equal(report.workRatio!.opensDiagnosis, true);
  assert.equal(report.workRatio!.unit, "test");
  assert.equal(report.skew!.flagged, true);
  assert.equal(report.velocity!.state, "plateau");
  assert.equal(report.diagnoses.length, 3);

  // Mixing phases cannot be silently averaged.
  assert.throws(() => assessLiveness([
    ev({ sequence: 1, work: { accepted: 1, attempted: 2, unit: "test" }, phase: "a" }),
    ev({ sequence: 2, work: { accepted: 1, attempted: 2, unit: "test" }, phase: "b" }),
  ], { now: T0, deadlines: { heartbeatMs: 1, progressMs: 1, evaluationMs: 1 } }),
  /different phases or units are not comparable/);
});

test("the supervisor defaults to observation mode and needs budget and cooldown before acting", () => {
  withDir(dir => {
    const observe = new StallSupervisor(dir);
    assert.equal(observe.modeName, "observe");
    observe.record(ev({ sequence: 1, kind: "heartbeat", at: at(0) }));
    const observed = observe.assess("job-1", 1, {
      now: T0 + 60_000, deadlines: { heartbeatMs: 1000, progressMs: 1000, evaluationMs: 1000 },
    });
    assert.equal(observed.action, "none");
    assert.equal(observed.blocked, "observation-mode");
    assert.ok(observed.report.diagnoses.length > 0);
  });

  withDir(dir => {
    const acting = new StallSupervisor(dir, { mode: "act", falseAlarmBudget: 1, cooldownMs: 10_000 });
    acting.record(ev({ sequence: 1, kind: "heartbeat", at: at(0) }));
    const options = { now: T0 + 60_000, deadlines: { heartbeatMs: 1000, progressMs: 1000, evaluationMs: 1000 } } as const;
    const first = acting.assess("job-1", 1, options);
    assert.equal(first.action, "diagnose");
    assert.equal(acting.remainingFalseAlarmBudget, 0);

    // Same instant: cooldown would block, but the budget is already spent.
    const second = acting.assess("job-1", 1, options);
    assert.equal(second.action, "none");
    assert.equal(second.blocked, "false-alarm-budget");

    // A healthy trace consumes nothing.
    const healthy = new StallSupervisor(dir, { mode: "act", falseAlarmBudget: 2, cooldownMs: 10_000 });
    healthy.record(ev({ sequence: 1, kind: "heartbeat", at: at(0) }));
    healthy.record(ev({ sequence: 2, kind: "progress", at: at(500) }));
    healthy.record(ev({ sequence: 3, kind: "evaluation", at: at(800), score: { value: 1, evaluator: "e" } }));
    const ok = healthy.assess("job-1", 1, { now: T0 + 1000,
      deadlines: { heartbeatMs: 60_000, progressMs: 60_000, evaluationMs: 60_000 } });
    assert.equal(ok.action, "none");
    assert.equal(healthy.remainingFalseAlarmBudget, 2);
  });
});

test("the cooldown blocks a second diagnosis after the false-alarm budget allows the first", () => {
  withDir(dir => {
    const supervisor = new StallSupervisor(dir, { mode: "act", falseAlarmBudget: 5, cooldownMs: 60_000 });
    supervisor.record(ev({ sequence: 1, kind: "heartbeat", at: at(0) }));
    const deadlines = { heartbeatMs: 1000, progressMs: 1000, evaluationMs: 1000 } as const;
    const first = supervisor.assess("job-1", 1, { now: T0 + 60_000, deadlines });
    assert.equal(first.action, "diagnose");
    // A new heartbeat arrives: contact is re-established but progress is still
    // stale, so the stall diagnosis stands — and the cooldown still blocks acting.
    supervisor.record(ev({ sequence: 2, kind: "heartbeat", at: at(60_500) }));
    const blocked = supervisor.assess("job-1", 1, { now: T0 + 70_000, deadlines });
    assert.ok(blocked.report.diagnoses.length > 0);
    assert.equal(blocked.action, "none");
    assert.equal(blocked.blocked, "cooldown");
    assert.equal(blocked.cooldownRemainingMs, 50_000);
  });
});

test("replayed events dedupe, drift throws, and healthy traces set the false-alarm budget", () => {
  withDir(dir => {
    const supervisor = new StallSupervisor(dir);
    assert.equal(supervisor.record(ev({ sequence: 1, kind: "heartbeat", at: at(0) })), true);
    assert.equal(supervisor.record(ev({ sequence: 1, kind: "heartbeat", at: at(0) })), false);
    assert.throws(() => supervisor.record(ev({ sequence: 1, kind: "heartbeat", at: at(999) })),
      /liveness event replay drift/);
    // Reconnect replays out of order still dedupe by (job, attempt, sequence).
    supervisor.record(ev({ sequence: 3, kind: "progress", at: at(3000) }));
    supervisor.record(ev({ sequence: 2, kind: "progress", at: at(2000) }));
    assert.deepEqual(supervisor.events("job-1", 1).map(e => e.sequence), [1, 2, 3]);

    const healthyTrace = [
      ev({ sequence: 1, kind: "heartbeat", at: at(0) }),
      ev({ sequence: 2, kind: "progress", at: at(1000) }),
      ev({ sequence: 3, kind: "evaluation", at: at(2000), score: { value: 0.4, evaluator: "e" } }),
    ];
    const faultyTrace = [ev({ sequence: 1, kind: "heartbeat", at: at(0) })];
    const replay = supervisor.replayHealthy([healthyTrace, faultyTrace], trace => ({
      now: trace.length === 3 ? T0 + 3000 : T0 + 60_000,
      deadlines: { heartbeatMs: 10_000, progressMs: 10_000, evaluationMs: 10_000 },
    }));
    assert.equal(replay.traces, 2);
    assert.equal(replay.falseAlarms, 1);
    // Default budget is zero, so even one healthy false alarm exceeds it.
    assert.equal(replay.withinBudget, false);
    const generous = new StallSupervisor(dir, { falseAlarmBudget: 1 });
    assert.equal(generous.replayHealthy([healthyTrace, faultyTrace], trace => ({
      now: trace.length === 3 ? T0 + 3000 : T0 + 60_000,
      deadlines: { heartbeatMs: 10_000, progressMs: 10_000, evaluationMs: 10_000 },
    })).withinBudget, true);
  });
});
