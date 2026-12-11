import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseLongProjectFeatures, driftMode, LONG_PROJECT_FEATURES,
} from "../../src/harness/long-project/types.ts";
import { DriftGuard, normaliseFailure, emptyDriftState } from "../../src/harness/long-project/driftGuard.ts";
import { emptyLeaseUsage, spendTurn, spendActiveTime, retirementOutcome, DEFAULT_LEASE } from "../../src/harness/long-project/lease.ts";
import { flatVerdict, HYPOTHESIS_FLAT_CAP, SUBGOAL_FLAT_CAP, branchDelayReview } from "../../src/harness/long-project/flatCap.ts";
import { threeClockDecision, k4InputFromStatus } from "../../src/harness/long-project/threeClock.ts";
import { FalsifiedLedger, MAX_LEDGER_BYTES } from "../../src/harness/long-project/falsifiedLedger.ts";
import { expandClosure, DIRECT_SCOPE_CAP } from "../../src/harness/long-project/importClosure.ts";
import { attribute } from "../../src/harness/long-project/accounting.ts";
import { shouldRouteToFoundry, mintFrame, advanceFrame, steerFrame, validateFrame } from "../../src/harness/long-project/objectiveHandoff.ts";
import { FrameStore } from "../../src/harness/long-project/frameStore.ts";
import { tierFor, decideTier1, decideTier2, dependencyHash, dependencyCurrent } from "../../src/harness/long-project/crystalTiers.ts";
import { prefetchAllowed, isCheapRung } from "../../src/harness/long-project/rungGate.ts";

const D = (c: string) => c.repeat(64).slice(0, 64);
const evalAt = (over: Partial<{ hypothesisId: string; subgoalId: string; delta: number; recovery: boolean; n: number }> = {}) => ({
  subgoalId: over.subgoalId ?? "sg1",
  hypothesisId: over.hypothesisId ?? "h1",
  changeDigest: D("a"),
  delta: over.delta ?? -0.1,
  recovery: over.recovery,
  at: new Date(Date.UTC(2026, 0, 1, 0, over.n ?? 0)).toISOString(),
});

test("feature flags parse and drift mode is off without the feature", () => {
  assert.deepEqual([...parseLongProjectFeatures(undefined)], []);
  assert.deepEqual([...parseLongProjectFeatures("drift_guard, nope, flat_cap")], ["drift_guard", "flat_cap"]);
  assert.equal(driftMode(new Set(), false), "off");
  assert.equal(driftMode(new Set(["drift_guard"]), true), "shadow");
  assert.equal(driftMode(new Set(["drift_guard"]), false), "hard");
  assert.equal(LONG_PROJECT_FEATURES.length, 8);
});

test("unverified mutation run fires only after the 4th mutating group", () => {
  const g = new DriftGuard();
  const mutate = { kind: "mutate" as const, activeMs: 1000 };
  for (let i = 0; i < 3; i++) assert.deepEqual(g.observe(mutate, "hard"), []);
  const signals = g.observe(mutate, "hard");
  assert.equal(signals[0]?.trigger, "unverified_mutation_run");
  assert.equal(signals[0]?.counter, 4);
  // a check resets the counter
  g.observe({ kind: "verify", activeMs: 100, checkPassed: true, evidenceRelevant: true }, "hard");
  assert.equal(g.snapshot().mutationsSinceVerify, 0);
  assert.deepEqual(g.observe(mutate, "hard"), []);
});

test("read loop fires on the second identical span but not across an edit", () => {
  const g = new DriftGuard();
  const read = { kind: "read" as const, activeMs: 100, spanKey: "src/a.ts:1-40", evidenceRelevant: true };
  assert.deepEqual(g.observe(read, "hard"), []);
  assert.equal(g.observe(read, "hard")[0]?.trigger, "read_loop_stagnation");
  const g2 = new DriftGuard();
  g2.observe(read, "hard");
  g2.observe({ kind: "mutate", activeMs: 100, patchHash: D("b") }, "hard");
  assert.deepEqual(g2.observe(read, "hard"), [], "edit between reads is not stagnation");
});

test("identical failure hash normalises volatile parts and ignores a changed cone", () => {
  const a = normaliseFailure("TypeError at train.py:12:3 id=deadbeef99");
  const b = normaliseFailure("TypeError at train.py:99:7 id=cafebabe11");
  assert.equal(a, b);
  const g = new DriftGuard();
  const cone = { "train.py": D("1") };
  assert.deepEqual(g.observe({ kind: "verify", activeMs: 10, failureSignature: a, coneDigests: cone, evidenceRelevant: true }, "hard"), []);
  assert.equal(g.observe({ kind: "verify", activeMs: 10, failureSignature: b, coneDigests: cone, evidenceRelevant: true }, "hard")[0]?.trigger,
    "identical_failure_hash");
  assert.deepEqual(g.observe({ kind: "verify", activeMs: 10, failureSignature: a,
    coneDigests: { "train.py": D("2") }, evidenceRelevant: true }, "hard"), [], "changed input file is a new failure");
});

test("evidence deadline fires once per crossing and non-evidence reads accumulate", () => {
  const g = new DriftGuard({ evidenceDeadlineMs: 10 * 60_000 });
  assert.deepEqual(g.observe({ kind: "read", activeMs: 4 * 60_000, spanKey: "log1", evidenceRelevant: false }, "hard"), []);
  assert.deepEqual(g.observe({ kind: "read", activeMs: 4 * 60_000, spanKey: "log2", evidenceRelevant: false }, "hard"), []);
  const fired = g.observe({ kind: "read", activeMs: 4 * 60_000, spanKey: "log3", evidenceRelevant: false }, "hard");
  assert.equal(fired.find(s => s.trigger === "evidence_deadline")?.trigger, "evidence_deadline");
  assert.deepEqual(g.observe({ kind: "read", activeMs: 4 * 60_000, spanKey: "log4", evidenceRelevant: false }, "hard"), [],
    "further time past the deadline does not re-fire");
  // an evidence-relevant action resets the clock
  g.observe({ kind: "verify", activeMs: 1, checkPassed: true, evidenceRelevant: true }, "hard");
  assert.equal(g.snapshot().activeMsSinceEvidence, 0);
});

test("drift state round-trips so a restart resumes instead of resetting", () => {
  const g = new DriftGuard();
  g.observe({ kind: "mutate", activeMs: 5 }, "hard");
  g.observe({ kind: "mutate", activeMs: 5 }, "hard");
  const resumed = new DriftGuard({}, JSON.parse(JSON.stringify(g.snapshot())));
  assert.equal(resumed.snapshot().mutationsSinceVerify, 2);
  assert.deepEqual(resumed.observe({ kind: "mutate", activeMs: 5 }, "hard"), [], "3rd mutation is still allowed");
  assert.equal(resumed.observe({ kind: "mutate", activeMs: 5 }, "hard")[0]?.trigger, "unverified_mutation_run");
  assert.equal(emptyDriftState().mutationsSinceVerify, 0);
});

test("lease budget is non-renewable and retires with a classified outcome", () => {
  const u = emptyLeaseUsage();
  for (let i = 0; i < DEFAULT_LEASE.maxTurns - 1; i++)
    assert.equal(spendTurn(u).kind, "active");
  const spent = spendTurn(u);
  assert.equal(spent.kind, "exhausted");
  assert.equal((spent as any).reason, "turns");
  assert.equal(u.turns, DEFAULT_LEASE.maxTurns, "counter never exceeds the budget");
  const t = emptyLeaseUsage();
  const byTime = spendActiveTime(t, DEFAULT_LEASE.maxActiveMs);
  assert.equal(byTime.kind, "exhausted");
  assert.equal((byTime as any).reason, "active_ms");
  assert.equal(retirementOutcome({ hasBlockerWitness: true, detachedValidatedJob: true }), "BLOCKER");
  assert.equal(retirementOutcome({ hasBlockerWitness: false, detachedValidatedJob: true }), "CANARY_DETACHED");
  assert.equal(retirementOutcome({ hasBlockerWitness: false, detachedValidatedJob: false }), "PARTIAL_EVIDENCE");
});

test("flat caps separate hypothesis level from subgoal level and exempt recovery", () => {
  assert.equal(flatVerdict([]).retire, false);
  const one = flatVerdict([evalAt()]);
  assert.equal(one.retire, false);
  const two = flatVerdict([evalAt({ n: 0 }), evalAt({ n: 1 })]);
  assert.equal(two.retire, true);
  assert.equal((two as any).level, "hypothesis");
  // a win counts as an improvement, not a flat trial
  const winMixed = flatVerdict([evalAt({ delta: 0.2, n: 0 }), evalAt({ n: 1 })]);
  assert.equal(winMixed.retire, false);
  const twoFlats = flatVerdict([evalAt({ delta: 0.2, n: 0 }), evalAt({ n: 1 }), evalAt({ n: 2 })]);
  assert.equal(twoFlats.retire, true, "two non-improving trials retire even after an earlier win");
  // recovery runs do not count toward the hypothesis cap
  const recovered = flatVerdict([evalAt({ n: 0 }), evalAt({ n: 1, recovery: true }), evalAt({ n: 2 })]);
  assert.equal(recovered.retire, true);
  assert.equal((recovered as any).flatTrials, 2, "two real trials, the recovery exempt");
  const onlyRecoveries = flatVerdict([evalAt({ n: 0 }), evalAt({ n: 1, recovery: true }), evalAt({ n: 2, recovery: true })]);
  assert.equal(onlyRecoveries.retire, false, "recovery runs alone never retire a hypothesis");
  // distinct hypotheses under one subgoal accumulate subgoal-level flats;
  // the current hypothesis is still under its own cap, so the subgoal cap wins
  const hist = Array.from({ length: SUBGOAL_FLAT_CAP }, (_, i) =>
    evalAt({ subgoalId: "sg1", hypothesisId: `h${i}`, n: i }));
  const sub = flatVerdict(hist);
  assert.equal(sub.retire, true);
  assert.equal((sub as any).level, "subgoal");
  assert.equal((sub as any).flatTrials, SUBGOAL_FLAT_CAP);
  assert.equal(HYPOTHESIS_FLAT_CAP, 2);
  assert.equal(branchDelayReview(89 * 60_000), false);
  assert.equal(branchDelayReview(90 * 60_000), true);
});

test("three clocks keep a healthy job alive and route overdue measurements", () => {
  const now = 1_000_000;
  const running = threeClockDecision({ lastHostContactMs: now, lastExecutionEventMs: now, nextMeasurementDueMs: now + 60_000, jobState: "running", nowMs: now });
  assert.equal(running.measurementStatus, "running_not_due");
  assert.equal(running.actionable, false);
  assert.equal(k4InputFromStatus(running.measurementStatus).suppressReframe, true);
  const overdue = threeClockDecision({ lastHostContactMs: now, lastExecutionEventMs: now, nextMeasurementDueMs: now, jobState: "running", nowMs: now });
  assert.equal(overdue.measurementStatus, "measurement_overdue");
  const unknown = threeClockDecision({ lastHostContactMs: now, lastExecutionEventMs: now, jobState: "unknown", nowMs: now });
  assert.equal(unknown.measurementStatus, "transport_unknown");
  const flat = threeClockDecision({ lastHostContactMs: now, lastExecutionEventMs: now, jobState: "none", nowMs: now }, { delta: 0, comparable: true });
  assert.equal(flat.measurementStatus, "result_flat");
  assert.equal(flat.actionable, true);
  const better = threeClockDecision({ lastHostContactMs: now, lastExecutionEventMs: now, jobState: "none", nowMs: now }, { delta: 0.3, comparable: true });
  assert.equal(better.measurementStatus, "result_improved_or_regressed");
});

test("falsified ledger dedups, renders within budget and rejects re-proposals", () => {
  const l = new FalsifiedLedger();
  l.record({ epoch: 1, hypothesisId: "h1", changeDigest: D("a"), comparableDelta: -0.2, failureReason: "loss diverged" });
  l.record({ epoch: 1, hypothesisId: "h1", changeDigest: D("a"), comparableDelta: -0.2, failureReason: "loss diverged" });
  assert.equal(l.size(), 1);
  assert.equal(l.isFalsified("h1", D("a")), true);
  assert.equal(l.isFalsified("h2", D("a")), false);
  for (let e = 2; e <= 40; e++) {
    l.record({ epoch: Math.ceil(e / 4), hypothesisId: `h${e}`, changeDigest: e.toString(16).padStart(64, "0"),
      comparableDelta: -0.1, failureReason: `reason ${e % 7}` });
  }
  const text = l.render();
  assert.ok(Buffer.byteLength(text) <= MAX_LEDGER_BYTES + 512, `ledger too big: ${Buffer.byteLength(text)}`);
  assert.match(text, /RETIRED HYPOTHESES/);
  assert.match(l.projectionDigest(), /^[a-f0-9]{64}$/);
});

test("import closure expands one hop, respects the cap and refuses overflow", () => {
  const files: Record<string, string> = {
    "src/a.ts": 'import { b } from "./b";\nimport "./c";\n',
    "src/b.ts": "export const b = 1;\n",
    "src/c.ts": "export const c = 1;\n",
    "src/a.test.ts": "import './a';\n",
    "src/user.ts": 'import "./a";\n',
    "config/protected.ts": "export const p = 1;\n",
  };
  const readFile = (p: string) => files[p] ?? null;
  const knownFiles = Object.keys(files);
  const out = expandClosure({ seeds: ["src/a.ts"], kind: "direct", knownFiles, readFile,
    protectedPaths: ["config/protected.ts"] });
  assert.equal(out.fits, true);
  assert.deepEqual(out.seeds, ["src/a.ts"]);
  assert.ok(out.expanded.includes("src/b.ts"));
  assert.ok(out.expanded.includes("src/c.ts"));
  assert.ok(out.expanded.includes("src/a.test.ts"));
  assert.ok(out.expanded.includes("src/user.ts"), "reverse importer included one hop");
  assert.ok(!out.scope.includes("config/protected.ts"));

  const many: Record<string, string> = { "seed.ts": "" };
  for (let i = 0; i < DIRECT_SCOPE_CAP + 3; i++) {
    many[`dep${i}.ts`] = "";
    many["seed.ts"] += `import "./dep${i}";\n`;
  }
  const overflow = expandClosure({ seeds: ["seed.ts"], kind: "direct", knownFiles: Object.keys(many),
    readFile: p => many[p] ?? null });
  assert.equal(overflow.fits, false);
  assert.match(overflow.reason, /over the 12-file direct cap/);
});

test("accounting credits only consumed prerequisites and never charges external waits", () => {
  const t0 = 0;
  const share = attribute([
    { class: "direct", startMs: t0, endMs: 1000 },
    { class: "prerequisite", startMs: 1000, endMs: 2000, consumed: true },
    { class: "prerequisite", startMs: 2000, endMs: 3000, consumed: false },
    { class: "exploration", startMs: 3000, endMs: 4000 },
    { class: "unrelated", startMs: 4000, endMs: 4500 },
    { class: "compute_wait", startMs: 0, endMs: 10_000 },
  ]);
  assert.equal(share.byClass.direct, 1000);
  assert.equal(share.byClass.prerequisite, 1000, "unconsumed prerequisite degrades to exploration");
  assert.equal(share.byClass.exploration, 2000);
  assert.equal(share.driftMs, 2500);
  assert.equal(share.controlledMs, 4500);
  assert.equal(share.byClass.compute_wait, 10_000);
  assert.ok(share.share > 0.5 && share.share < 0.6, `share ${share.share}`);
});

test("objective routing is deterministic and short goals stay direct", () => {
  assert.equal(shouldRouteToFoundry({ foundryFlag: true }).route, "foundry");
  assert.equal(shouldRouteToFoundry({ hasActiveFrame: true }).route, "foundry");
  assert.equal(shouldRouteToFoundry({ continuationCycle: 2 }).route, "foundry");
  assert.equal(shouldRouteToFoundry({ continuationCycle: 1 }).route, "direct");
  assert.equal(shouldRouteToFoundry({}).route, "direct");
  const frame = mintFrame({ rootId: "root", instruction: "ship it", acceptanceContract: { c: 1 },
    subgoalId: "sg1", subgoalText: "launch candidate", nowIso: "2026-11-26T00:00:00.000Z" });
  validateFrame(frame);
  const advanced = advanceFrame(frame, { subgoalId: "sg2", hypothesisId: "h2", changeDigest: D("c") });
  assert.equal(advanced.subgoalId, "sg2");
  assert.equal(advanced.rootId, "root");
  const steered = steerFrame(frame, 5);
  assert.equal(steered.rootRevision, 5);
  assert.throws(() => steerFrame(frame, 1), /advance the revision/);
});

test("frame store round-trips and refuses a stale revision", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lp-frame-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new FrameStore(dir);
  assert.equal(store.read(), null);
  const frame = mintFrame({ rootId: "root", instruction: "x", acceptanceContract: {}, subgoalId: "sg",
    subgoalText: "y", nowIso: new Date().toISOString() });
  store.write(frame);
  assert.equal(store.has(), true);
  assert.equal(store.read()?.rootId, "root");
  store.write({ ...frame, rootRevision: 3 });
  assert.throws(() => store.write({ ...frame, rootRevision: 2 }), /stale objective frame write/);
  store.write({ ...frame, rootRevision: 3 }); // same revision is an idempotent refresh
});

test("crystal tiers fast-track pure effects and gate mutating ones on recorded receipts", () => {
  const base = { replayPassed: 3, replayTotal: 3, negativeControlRejected: true, contractReplayPassed: true, sandboxed: true };
  assert.equal(tierFor("METRIC_EXTRACT"), 1);
  assert.equal(tierFor("EXTERNAL_SUBMIT"), 2);
  assert.equal(decideTier1("METRIC_EXTRACT", base).promote, true);
  assert.equal(decideTier1("READ_ONLY", { ...base, negativeControlRejected: false }).promote, false);
  assert.equal(decideTier2("WORKSPACE_MUTATE", { ...base, dryRunMatchesRecordedReceipt: false }).promote, false);
  assert.equal(decideTier2("WORKSPACE_MUTATE", { ...base, dryRunMatchesRecordedReceipt: true }).promote, true);
  const binding = { dependencyInputs: ["config/metrics.schema.json"], digests: { "config/metrics.schema.json": "abc" } };
  assert.match(dependencyHash(binding), /metrics\.schema\.json:abc/);
  assert.equal(dependencyCurrent(binding, { "config/metrics.schema.json": "abc" }), true);
  assert.equal(dependencyCurrent(binding, { "config/metrics.schema.json": "changed" }), false);
});

test("rung gate treats 0/1 as cheap and restricts prefetch to cheap rungs", () => {
  assert.equal(isCheapRung(0), true);
  assert.equal(isCheapRung(1), true);
  assert.equal(isCheapRung(2), false);
  assert.equal(prefetchAllowed({ candidateB: { candidateDigest: D("a"), rung: 1 }, runningBranchId: "A" }).allowed, true);
  assert.equal(prefetchAllowed({ candidateB: { candidateDigest: D("a"), rung: 2 }, runningBranchId: "A" }).allowed, false);
});

test("three-clock status suppresses the diminishing-returns breaker for a waiting job", async () => {
  const { ProgressEvaluator } = await import("../../src/harness/kernel-v3/progressEvaluator.ts");
  const nodes = [{ taskId: "a", mainlineWeight: 0.5, verified: false, stale: false }];
  const cycle = (status?: string) => ({ turn: 1, mainlineNodes: nodes, inputTokens: 100_000,
    outputTokens: 1000, toolCalls: 3, epistemicDisambiguation: false, checkPassVectorChanged: false,
    staleNodesCleared: 0, ...(status ? { measurementStatus: status as any } : {}) });
  // Without a status the flat cycles halt after one reframe, as before.
  const plain = new ProgressEvaluator(nodes[0]);
  const actions = [1, 2, 3, 4].map(() => plain.evaluate(cycle()).nextLifecycleAction);
  assert.ok(actions.includes("FORCE_INSIGHT_REFRAME") || actions.includes("HALT_DIMINISHING_RETURNS"),
    `legacy flat cycles should trip the breaker: ${actions}`);
  // With a healthy waiting job they keep continuing instead.
  const waiting = new ProgressEvaluator(nodes[0]);
  for (let i = 0; i < 6; i++)
    assert.equal(waiting.evaluate(cycle("running_not_due")).nextLifecycleAction, "CONTINUE_NEXT_CYCLE");
});
