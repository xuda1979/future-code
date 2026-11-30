import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseConvergentFeatures, CONVERGENT_FEATURES } from "../../src/harness/long-project/convergent/index.ts";
import {
  callClass, exclusionMatches, checkExclusions, hardGoalSatisfied, closureLimits,
  validateDeferredOptimizations, finalizeReceipt, MAX_DEFERRED_OPTIMIZATIONS,
} from "../../src/harness/long-project/convergent/contractClosure.ts";
import {
  emptyFactStore, recordFact, leaseStatus, sweepStore, dropFact, shortCircuit, renderFrozenFacts,
  restoreFactStore,
} from "../../src/harness/long-project/convergent/factLease.ts";
import {
  emptyBacklog, upsertBacklog, knownPitfallHint, symptomHash, aggregateFailure, emptyAggregator,
  activeIncidents, BATCH_WINDOW_MS,
} from "../../src/harness/long-project/convergent/backlog.ts";
import {
  blockerGate, triage, escalationFor, routeDeferred, admitTaskKind, type CausalCone,
} from "../../src/harness/long-project/convergent/steward.ts";
import { tau, phaseFor, policyFor, admitMission } from "../../src/harness/long-project/convergent/annealing.ts";
import {
  priority, rankCandidates, lambdaFor, stopLoss, stopLossFloor,
} from "../../src/harness/long-project/convergent/opportunityCost.ts";
import {
  emptyWatchdog, observe, projectedDiskExhaustMs, gradientExplosion, preempt, reclaimableCheckpoints,
} from "../../src/harness/long-project/convergent/telemetry.ts";
import { assessRisk, highRiskGate } from "../../src/harness/long-project/convergent/highRisk.ts";
import {
  classifyDispatch, system2WithinShare, chooseWinner, buildPostmortem, SYSTEM2_MAX_CANDIDATES,
} from "../../src/harness/long-project/convergent/lookahead.ts";
import { validateTasks } from "../../src/harness/foundry/kernel.ts";
import type { Contract, Task } from "../../src/harness/foundry/types.ts";

const D = (c: string) => c.repeat(64).slice(0, 64);

// ── flags ────────────────────────────────────────────────────────────────────
test("convergent feature flags parse; unknown names ignored", () => {
  assert.deepEqual([...parseConvergentFeatures(undefined)], []);
  assert.deepEqual([...parseConvergentFeatures("fact_lease, nope, steward")], ["fact_lease", "steward"]);
  assert.equal(CONVERGENT_FEATURES.length, 8);
});

// ── Layer 1: contract closure ────────────────────────────────────────────────
test("exclusion matching covers globs, dirs and extensions", () => {
  assert.ok(exclusionMatches("docs/readme.md", "docs/**"));
  assert.ok(exclusionMatches("docs", "docs"));
  assert.ok(exclusionMatches("pkg/yarn.lock", "*.lock"));
  assert.ok(!exclusionMatches("src/a.ts", "docs/**"));
  assert.ok(!exclusionMatches("src/docsx/a.ts", "docs/**"));
});

test("checkExclusions blocks path, tool and class, not reads", () => {
  const v = checkExclusions({ tool: "write_file", args: { path: "docs/x.md" }, exclusions: ["docs/**"] });
  assert.equal(v.blocked, true);
  assert.equal(v.kind, "path");
  const t = checkExclusions({ tool: "delete_file", args: { path: "src/a.ts" }, exclusions: ["delete_file"] });
  assert.equal(t.blocked, true);
  assert.equal(t.kind, "tool");
  const c = checkExclusions({ tool: "run_job", args: {}, exclusions: ["job_submit"] });
  assert.equal(c.blocked, true);
  assert.equal(c.kind, "class");
  const ok = checkExclusions({ tool: "read_file", args: { path: "src/a.ts" }, exclusions: ["docs/**"] });
  assert.equal(ok.blocked, false);
});

test("callClass classifies the tool vocabulary", () => {
  assert.equal(callClass("write_file"), "mutate");
  assert.equal(callClass("run_check"), "verify");
  assert.equal(callClass("read_file"), "read");
  assert.equal(callClass("run_job"), "job_submit");
  assert.equal(callClass("spawn_tasks"), "spawn");
});

test("hard goal passes only on a clean PASS with no FAIL/UNKNOWN", () => {
  assert.equal(hardGoalSatisfied({ hardGoalPredicateId: "dod", checks: [{ id: "dod", verdict: "PASS" }] }), true);
  assert.equal(hardGoalSatisfied({ hardGoalPredicateId: "dod", checks: [
    { id: "dod", verdict: "PASS" }, { id: "lint", verdict: "FAIL" }] }), false);
  assert.equal(hardGoalSatisfied({ hardGoalPredicateId: "dod", checks: [{ id: "dod", verdict: "UNKNOWN" }] }), false);
  assert.equal(hardGoalSatisfied({ hardGoalPredicateId: undefined, checks: [] }), false);
});

test("deferred optimizations are capped and a premature PASS is downgraded", () => {
  const limits = closureLimits({ maxDeferredOptimizations: 2 });
  assert.equal(limits.maxDeferredOptimizations, 2);
  assert.throws(() => validateDeferredOptimizations([
    { summary: "a", path: "src/a.ts" }, { summary: "b", path: "src/b.ts" }, { summary: "c", path: "src/c.ts" },
  ], limits), /at most 2/);
  const receipt = finalizeReceipt({ taskId: "t", fence: 1, outcome: "PASS",
    deferredOptimizations: [{ summary: "refactor helper", path: "src/x.ts" }] }, false, closureLimits(undefined));
  assert.equal(receipt.outcome, "PARTIAL_RETIRED");
  assert.equal(receipt.deferredOptimizations.length, 1);
  assert.throws(() => closureLimits({ maxDeferredOptimizations: MAX_DEFERRED_OPTIMIZATIONS + 1 }), /within the kernel/);
});

// ── Layer 1: fact lease ──────────────────────────────────────────────────────
test("fact lease serves a valid fact then expires on ttl", () => {
  let store = recordFact(emptyFactStore(), { key: "ssh:cluster_A", value: "alive", verifiedAtMs: 1000, ttlMs: 10_000 });
  assert.equal(leaseStatus(store.leases["ssh:cluster_A"], { nowMs: 5000 }).valid, true);
  const expired = leaseStatus(store.leases["ssh:cluster_A"], { nowMs: 12_000 });
  assert.equal(expired.valid, false);
  assert.equal((expired as any).reason, "expired");
  store = dropFact(store, "ssh:cluster_A");
  assert.equal(store.leases["ssh:cluster_A"], undefined);
});

test("fact lease invalidates on watched-file change and error code", () => {
  const store = recordFact(emptyFactStore(), { key: "dataset:sha", value: "abc", verifiedAtMs: 0,
    watchedFileHashes: { "data/split.json": "h1" }, invalidatingErrorCodes: ["E_MOUNT_LOST"] });
  const lease = store.leases["dataset:sha"];
  assert.equal(leaseStatus(lease, { nowMs: 1, liveFileHashes: { "data/split.json": "h1" } }).valid, true);
  assert.equal(leaseStatus(lease, { nowMs: 1, liveFileHashes: { "data/split.json": "h2" } }).valid, false);
  assert.equal(leaseStatus(lease, { nowMs: 1, seenErrorCodes: ["E_MOUNT_LOST"] }).valid, false);
});

test("sweep drops dead leases and short-circuit returns cached value", () => {
  let store = recordFact(emptyFactStore(), { key: "disk:/work", value: "120GB free", verifiedAtMs: 0, ttlMs: 100 });
  const { state, dropped } = sweepStore(store, { nowMs: 500 });
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].reason, "expired");
  store = recordFact(emptyFactStore(), { key: "disk:/work", value: "120GB free", verifiedAtMs: 0, ttlMs: 10_000 });
  const hit = shortCircuit({ call: { name: "run_probe", arguments: { name: "df" } },
    mappings: [{ tool: "run_probe", keyOf: a => a.name === "df" ? "disk:/work" : null }],
    state: store, ctx: { nowMs: 1000 } });
  assert.equal(hit.shortCircuited, true);
  assert.equal((hit as any).value, "120GB free");
  assert.match(renderFrozenFacts(store, { nowMs: 1000 }), /FROZEN FACTS/);
  assert.equal(renderFrozenFacts(state, { nowMs: 1000 }), "");
});

test("fact store restores only well-formed leases", () => {
  const restored = restoreFactStore({ schema: 1, leases: {
    ok: { key: "ok", value: "v", verifiedAtMs: 1 }, bad: { key: "bad" } } });
  assert.deepEqual(Object.keys(restored.leases), ["ok"]);
  assert.deepEqual(restoreFactStore("garbage"), emptyFactStore());
});

// ── Layer 2/3: steward + backlog ─────────────────────────────────────────────
const cone: CausalCone = { upstreamPrefixes: ["src/model", "src/train", "config"], sinkPrefixes: ["src/plots", "dashboard"] };

test("counterfactual blocker gate admits only authenticated upstream necessary failures", () => {
  const base = { outcome: "BLOCKED_COUNTERFACTUAL" as const, receiptAuthenticated: true, cone,
    hardGoalStillFailsWhenStubbed: true };
  const admitted = blockerGate({ ...base, blockerWitness: { file: "src/model/loader.ts", reproCmdId: "r1", errorSignature: "E" } });
  assert.equal(admitted.admit, true);

  const downstream = blockerGate({ ...base, blockerWitness: { file: "src/plots/render.ts", reproCmdId: "r1", errorSignature: "E" } });
  assert.equal(downstream.admit, false);
  assert.equal((downstream as any).disposition, "stub_sink");

  const outside = blockerGate({ ...base, blockerWitness: { file: "scripts/tool.py", reproCmdId: "r1", errorSignature: "E" } });
  assert.equal((outside as any).disposition, "backlog");

  const bypassable = blockerGate({ ...base, hardGoalStillFailsWhenStubbed: false,
    blockerWitness: { file: "src/model/loader.ts", reproCmdId: "r1", errorSignature: "E" } });
  assert.equal((bypassable as any).disposition, "stub_sink");

  const unauth = blockerGate({ ...base, receiptAuthenticated: false,
    blockerWitness: { file: "src/model/loader.ts", reproCmdId: "r1", errorSignature: "E" } });
  assert.equal((unauth as any).disposition, "backlog");
});

test("blocker gate escalates external faults without speculative debugging", () => {
  const v = blockerGate({ outcome: "BLOCKED_EXTERNAL", receiptAuthenticated: true, cone, hardGoalStillFailsWhenStubbed: true });
  assert.equal(v.admit, false);
  assert.equal((v as any).disposition, "escalate");
});

test("epistemic triage routes known / known-unknown / unknown-unknown", () => {
  assert.equal(triage({ factKnown: true, hasFalsifiableProbe: true, unknownUnknownSignals: [] }).epistemicClass, "KNOWN_FROZEN");
  assert.equal(triage({ factKnown: false, hasFalsifiableProbe: true, unknownUnknownSignals: [] }).probeBudget, 1);
  const uu = triage({ factKnown: false, hasFalsifiableProbe: true,
    unknownUnknownSignals: ["driver hang, non-reproducible"] });
  assert.equal(uu.epistemicClass, "UNKNOWN_ESCALATE");
  assert.equal(uu.escalate, true);
  assert.equal(uu.probeBudget, 0);
});

test("escalation + deferred routing are bounded", () => {
  const esc = escalationFor({ errorSignature: "ECC uncorrectable", diagnosticBundleRef: "bundle-1", nowMs: 5 });
  assert.equal(esc.code, "BLOCKED_EXTERNAL_ESCALATION");
  const routed = routeDeferred([{ summary: "rename helper", path: "src/x/util.ts", witnessHash: D("a") }]);
  assert.equal(routed[0].pathPrefix, "src/x");
  assert.equal(admitTaskKind("refactor_only", ["task_kind"]).admit, false);
});

test("tier-2 pitfall hint injects a single bounded hint on symptom match", () => {
  const err = "Error: cannot find module './foo' at /home/x/src/model/a.ts:12:3";
  const symptom = symptomHash(err);
  let state = upsertBacklog(emptyBacklog(), { kind: "pitfall", symptom, pathPrefix: "src/model",
    hint: "benign: the optional dep is stubbed in CI", nowMs: 1000 });
  const hint = knownPitfallHint(state.state, { errorSignature: err, path: "src/model/loader.ts" });
  assert.match(hint, /KNOWN PITFALL/);
  assert.ok(Buffer.byteLength(hint) <= 256);
  // unrelated path prefix → no hint
  assert.equal(knownPitfallHint(state.state, { errorSignature: err, path: "src/other/x.ts" }), "");
});

test("backlog dedups by (symptom,pathPrefix) and accrues occurrences", () => {
  const symptom = symptomHash("boom");
  let s = upsertBacklog(emptyBacklog(), { kind: "deferred", symptom, pathPrefix: "src", hint: "h", nowMs: 1 });
  assert.equal(s.created, true);
  const again = upsertBacklog(s.state, { kind: "deferred", symptom, pathPrefix: "src", hint: "h2", nowMs: 2 });
  assert.equal(again.created, false);
  assert.equal(again.entry.occurrences, 2);
  assert.equal(again.state.entries.length, 1);
});

test("batch alert aggregator collapses 8 shard failures into 1 ticket", () => {
  let state = emptyAggregator();
  let tickets = 0;
  for (let i = 0; i < 8; i++) {
    const r = aggregateFailure(state, { exitCode: 137, topStackFrameHash: "frame", errorClass: "OOM",
      atMs: 1000 + i * 100, sourceId: `shard-${i}` });
    state = r.state;
    if (r.newTicket) tickets++;
  }
  assert.equal(tickets, 1);
  assert.equal(state.incidents.length, 1);
  assert.equal(state.incidents[0].members, 8);
  assert.equal(state.incidents[0].sources.length, 8);
  // a failure after the window opens a new incident
  const late = aggregateFailure(state, { exitCode: 137, topStackFrameHash: "frame", errorClass: "OOM",
    atMs: 1000 + BATCH_WINDOW_MS + 1, sourceId: "shard-9" });
  assert.equal(late.newTicket, true);
  assert.equal(activeIncidents(late.state, 1000 + BATCH_WINDOW_MS + 2).length, 1);
});

// ── Layer 2: annealing ───────────────────────────────────────────────────────
test("tau is the tightest of time/token/gpu ratios and drives phase", () => {
  assert.equal(tau({ time: { remaining: 90, total: 100 }, tokens: { remaining: 80, total: 100 } }), 0.8);
  assert.equal(tau({ time: { remaining: 90, total: 100 }, tokens: { remaining: 30, total: 100 } }), 0.3);
  assert.equal(phaseFor(0.8), "EXPLORE");
  assert.equal(phaseFor(0.5), "CONVERGE");
  assert.equal(phaseFor(0.2), "ENDGAME_LOCK");
});

test("endgame blocks hop-1, exploration and new hypotheses", () => {
  const endgame = admitMission(0.2, { hop: 1, activeBranches: 0, proposesNewHypothesis: false, explorationProbe: false });
  assert.equal(endgame.admit, false);
  assert.equal((endgame as any).code, "ENDGAME_NO_HOP1");
  assert.equal(admitMission(0.2, { hop: 0, activeBranches: 0, proposesNewHypothesis: true, explorationProbe: false }).admit, false);
  assert.equal(admitMission(0.5, { hop: 0, activeBranches: 0, proposesNewHypothesis: false, explorationProbe: true }).admit, false);
  assert.equal(admitMission(0.8, { hop: 1, activeBranches: 1, proposesNewHypothesis: true, explorationProbe: true }).admit, true);
});

test("branch cap scales with phase", () => {
  assert.equal(admitMission(0.8, { hop: 0, activeBranches: 5, proposesNewHypothesis: true, explorationProbe: false }).admit, false);
  assert.equal(admitMission(0.5, { hop: 0, activeBranches: 3, proposesNewHypothesis: true, explorationProbe: false }).admit, false);
  assert.equal(policyFor("CONVERGE").crystalRoiGate, 5);
  assert.equal(policyFor("ENDGAME_LOCK").abortTrailing, true);
});

// ── Layer 3: opportunity cost ────────────────────────────────────────────────
test("priority ranks cheap decisive candidates above expensive ones", () => {
  const prices = { gpuPrice: 2, criticalPathLambda: lambdaFor(0.8) };
  const cheap = { id: "cheap", passProbability: 0.9, goalValue: 10, agentCost: 1, gpuCost: 0, criticalPathDelta: 0 };
  const pricy = { id: "pricy", passProbability: 0.9, goalValue: 10, agentCost: 1, gpuCost: 20, criticalPathDelta: 0 };
  const ranked = rankCandidates([pricy, cheap], prices);
  assert.equal(ranked[0].candidate.id, "cheap");
  assert.ok(priority(cheap, prices) > priority(pricy, prices));
});

test("stop-loss fires on hypothesis cap, subgoal cap and posterior floor", () => {
  assert.equal(stopLoss({ hypothesis: [{ delta: -0.1 }, { delta: 0 }], subgoalFlatDecisions: 0, posterior: 5, tauValue: 0.8 }).stop, true);
  assert.equal(stopLoss({ hypothesis: [{ delta: -0.1 }], subgoalFlatDecisions: 6, posterior: 5, tauValue: 0.8 }).stop, true);
  const floored = stopLoss({ hypothesis: [{ delta: 1 }], subgoalFlatDecisions: 0, posterior: 0.2, tauValue: 0.2 });
  assert.equal(floored.stop, true);
  assert.equal((floored as any).code, "POSTERIOR_FLOOR");
  // recovery runs don't count
  assert.equal(stopLoss({ hypothesis: [{ delta: -1, recovery: true }, { delta: 1 }], subgoalFlatDecisions: 0, posterior: 5, tauValue: 0.8 }).stop, false);
  assert.equal(stopLossFloor(0.8), 0);
  assert.equal(stopLossFloor(0.2), 1.5);
});

// ── Layer 3: telemetry ───────────────────────────────────────────────────────
test("disk derivative projects exhaustion and triggers GC before ENOSPC", () => {
  let s = emptyWatchdog();
  // 1% per minute → from 0.80 to full in ~20 min
  s = observe(s, { atMs: 0, diskUsed: 0.80 });
  s = observe(s, { atMs: 60_000, diskUsed: 0.81 });
  s = observe(s, { atMs: 120_000, diskUsed: 0.82 });
  const projected = projectedDiskExhaustMs(s);
  assert.ok(projected !== null && projected < 60 * 60_000);
  const actions = preempt(s, { atMs: 120_000, diskUsed: 0.82 });
  assert.ok(actions.some(a => a.kind === "DISK_GC"));
  assert.equal(actions.find(a => a.kind === "DISK_GC")!.stopRun, true);
});

test("NaN loss and gradient explosion stop the run early", () => {
  let s = emptyWatchdog();
  for (let i = 0; i < 6; i++) s = observe(s, { atMs: i * 1000, gradNorm: 1 + (i % 2) * 0.1 });
  const nan = preempt(s, { atMs: 6000, loss: NaN });
  assert.ok(nan.some(a => a.kind === "LOSS_NaN_STOP" && a.stopRun));
  const boom = preempt(s, { atMs: 6000, gradNorm: 100 });
  assert.ok(boom.some(a => a.kind === "GRADIENT_EXPLOSION_STOP" && a.stopRun));
  assert.equal(gradientExplosion(s, 1.05), false);
});

test("checkpoint retention keeps baseline/incumbent/latest, reclaims scratch", () => {
  const { keep, reclaim } = reclaimableCheckpoints([
    { id: "b", kind: "baseline", bytes: 10 },
    { id: "i", kind: "incumbent", bytes: 10 },
    { id: "s1", kind: "scratch", bytes: 100 },
    { id: "r", kind: "latest_resumable", bytes: 10 },
    { id: "s2", kind: "scratch", bytes: 100 },
  ]);
  assert.deepEqual(keep.map(c => c.id), ["b", "i", "r"]);
  assert.deepEqual(reclaim.map(c => c.id), ["s1", "s2"]);
});

// ── Layer 4: high-risk + lookahead ───────────────────────────────────────────
test("high-risk gate blocks destructive ops without snapshot+signoff", () => {
  const risk = assessRisk(["git", "reset", "--hard"], ["weights/baseline.pt"],
    { protectedPrefixes: ["weights"] });
  assert.equal(risk.risk, "HIGH");
  const noSnap = highRiskGate({ risk: "HIGH", executingWorkerId: "w1" });
  assert.equal(noSnap.allow, false);
  assert.equal((noSnap as any).code, "SNAPSHOT_REQUIRED");
  const snap = { snapshotRef: "snap-1", rollbackScriptHash: D("b"), verified: true };
  const noSign = highRiskGate({ risk: "HIGH", snapshot: snap, executingWorkerId: "w1" });
  assert.equal((noSign as any).code, "SIGNOFF_REQUIRED");
  const selfSign = highRiskGate({ risk: "HIGH", snapshot: snap, executingWorkerId: "w1",
    signOff: { by: "w1", independent: false, role: "verifier" } });
  assert.equal((selfSign as any).code, "NOT_INDEPENDENT");
  const ok = highRiskGate({ risk: "HIGH", snapshot: snap, executingWorkerId: "w1",
    signOff: { by: "verifier", independent: true, role: "verifier" } });
  assert.equal(ok.allow, true);
  // benign command on an unprotected path is LOW
  assert.equal(assessRisk(["ls"], ["src"], { protectedPrefixes: [] }).risk, "LOW");
});

test("system-2 lookahead fires only on the four triggers", () => {
  assert.equal(classifyDispatch({ tauValue: 0.8 }).system, 1);
  assert.equal(classifyDispatch({ tauValue: 0.8, day0Lock: true }).trigger, "DAY0_LOCK");
  assert.equal(classifyDispatch({ tauValue: 0.8, epochPivot: true }).trigger, "EPOCH_PIVOT");
  assert.equal(classifyDispatch({ tauValue: 0.8, rung2DeviceHours: 3 }).trigger, "RUNG2_COMPUTE");
  assert.equal(classifyDispatch({ tauValue: 0.2, openHardGoal: true }).trigger, "ENDGAME_CRUNCH");
  assert.equal(classifyDispatch({ tauValue: 0.2, openHardGoal: false }).system, 1);
});

test("system-2 share governor holds the ≤10% invariant under a burst", () => {
  assert.equal(system2WithinShare(0, 0), true);
  // after many routine dispatches, one more is fine
  assert.equal(system2WithinShare(1, 100), true);
  // a burst of lookaheads is throttled
  assert.equal(system2WithinShare(5, 10), false);
});

test("lookahead chooses one winner within the K bound", () => {
  const r = chooseWinner([
    { id: "a", passProbability: 0.6, costPressure: 1, criticalPathDelta: 0, falsifier: "f" },
    { id: "b", passProbability: 0.9, costPressure: 5, criticalPathDelta: 2, falsifier: "f" },
  ]);
  assert.equal(r.winner.id, "b");
  assert.throws(() => chooseWinner(new Array(SYSTEM2_MAX_CANDIDATES + 1).fill(0).map((_, i) =>
    ({ id: `c${i}`, passProbability: 0.5, costPressure: 1, criticalPathDelta: 0, falsifier: "f" }))), /capped/);
});

test("epoch postmortem emits structured artifacts only, never prose", () => {
  const arts = buildPostmortem({ triggeredBy: "branch_retired", hypothesisId: "h1", changeDigest: D("c"),
    comparableDelta: -0.2, failureReason: "no gain" }, { scopeExclusion: "docs/**" });
  assert.equal(arts.proseDropped, true);
  assert.equal(arts.falsified?.hypothesisId, "h1");
  assert.equal(arts.scopeExclusion, "docs/**");
  const root = buildPostmortem({ triggeredBy: "root_completed" });
  assert.equal(root.falsified, undefined);
});

// ── integration: closure task validation + admission ────────────────────────
const contract: Contract = {
  schema: 1, name: "c", verifierId: "v", workerId: "w", environmentId: "e", requiredChecks: ["dod"],
  slos: [], limits: { parallelism: 1, attempts: 1, contextBytes: 10000, outputBytes: 10000, timeoutMs: 10000, tasks: 10 },
};

test("a task with closure exclusions is admitted, and the field is validated", () => {
  const task: Task = { id: "t1", goal: "g", acceptance: ["a"], dependencies: [], writeScope: ["src"], input: null,
    closure: { hardGoalPredicateId: "dod", scopeExclusions: ["docs/**", "delete_file"], maxDeferredOptimizations: 3 } };
  assert.doesNotThrow(() => validateTasks(contract, [task]));
  const bad: Task = { ...task, closure: { scopeExclusions: [42 as unknown as string] } };
  assert.throws(() => validateTasks(contract, [bad]), /invalid closure exclusions/);
  const tooMany: Task = { ...task, closure: { maxDeferredOptimizations: 9 } };
  assert.throws(() => validateTasks(contract, [tooMany]), /deferred-optimization cap/);
  // legacy task without closure is unaffected
  assert.doesNotThrow(() => validateTasks(contract, [{ id: "t2", goal: "g", acceptance: ["a"], dependencies: [], writeScope: ["src"], input: null }]));
});

test("integration: exclusion gate blocks a docs edit but admits a src edit under closure", () => {
  const exclusions = ["docs/**", "delete_file"];
  assert.equal(checkExclusions({ tool: "write_file", args: { path: "docs/x.md" }, exclusions }).blocked, true);
  assert.equal(checkExclusions({ tool: "write_file", args: { path: "src/x.ts" }, exclusions }).blocked, false);
});
