import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InvariantsRatchet, deriveInvariantChecks } from "../../src/harness/invariants-ratchet.ts";
import { VelocityGovernor } from "../../src/harness/velocity-governor.ts";
import { ContractRegistry, phase0Budget } from "../../src/harness/swarm-skeleton.ts";
import { MergeTrain } from "../../src/harness/merge-train.ts";
import { ImpactSlicer } from "../../src/harness/impact-slicer.ts";
import { ResidentSavs, dedupCheckpoint } from "../../src/harness/resident-savs.ts";
import { parseLHFlags, LH_FLAG_NAMES } from "../../src/harness/long-horizon-types.ts";

function workdir() {
  const dir = mkdtempSync(join(tmpdir(), "lh-ratchet-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  return dir;
}

test("invariant ratchet appends deterministic <200ms checks and runs them", (t) => {
  const dir = workdir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "src", "kernel.ts"), "export function write() {}\nexport const SIZE = 4;\n");
  const ratchet = new InvariantsRatchet(dir);
  const checks = deriveInvariantChecks(["src/kernel.ts"], 3,
    (p: string) => readFileSync(join(dir, p), "utf8"));
  assert.ok(checks.length >= 1);
  for (const check of checks) {
    assert.ok(check.budgetMs <= 200);
    ratchet.append(check);
  }
  // clean state: no trips
  const clean = ratchet.run(new Set(["src/kernel.ts"]));
  assert.deepEqual(clean.tripped, []);
  assert.ok(clean.withinBudget);
  // rename the exported symbol: trip with bounded trace
  writeFileSync(join(dir, "src", "kernel.ts"), "export function write2() {}\nexport const SIZE = 4;\n");
  const tripped = ratchet.run(new Set(["src/kernel.ts"]));
  assert.ok(tripped.tripped.length >= 1);
  const trace = ratchet.provenanceTrace(tripped.tripped);
  assert.ok(trace.startsWith("INVARIANT_RATCHET_TRIP"));
  assert.ok(trace.includes("epoch 3"));
  // trace stays compact (<=150 tokens ~ 600 chars)
  assert.ok(trace.length <= 600, `trace too long: ${trace.length}`);
});

test("json schema invariants detect type drift", (t) => {
  const dir = workdir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ port: 8080, name: "svc" }));
  const ratchet = new InvariantsRatchet(dir);
  const checks = deriveInvariantChecks(["config.json"], 1,
    (p: string) => readFileSync(join(dir, p), "utf8"));
  ratchet.append(checks[0]!);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ port: "8080", name: "svc" }));
  const result = ratchet.run(new Set(["config.json"]));
  assert.equal(result.tripped.length, 1);
});

test("ratchet lock file is kernel-guarded append-only state", (t) => {
  const dir = workdir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ratchet = new InvariantsRatchet(dir);
  ratchet.append({ id: "assert:global:metric", kind: "fast_assertion", spec: "value >= 0", establishedEpoch: 0, budgetMs: 10 });
  const raw = JSON.parse(readFileSync(join(dir, ".control", "invariants.lock"), "utf8"));
  assert.equal(raw.checks.length, 1);
  assert.equal(raw.checks[0].id, "assert:global:metric");
  // reloaded ratchet keeps the check
  const reloaded = new InvariantsRatchet(dir);
  assert.equal(reloaded.size, 1);
});

test("over-budget invariant checks are rejected at append", (t) => {
  const dir = workdir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ratchet = new InvariantsRatchet(dir);
  assert.throws(() => ratchet.append({ id: "x:y:z", kind: "ast_regex", spec: "a", establishedEpoch: 0, budgetMs: 500 }));
});

test("LH flags parse known names and ignore unknown", () => {
  const flags = parseLHFlags("invariant_ratchet, merge_train, bogus_flag");
  assert.equal(flags.has("invariant_ratchet"), true);
  assert.equal(flags.has("merge_train"), true);
  assert.equal(flags.has("bogus_flag"), false);
  assert.equal(flags.size, 2);
  assert.deepEqual(parseLHFlags(undefined).size, 0);
  assert.deepEqual([...LH_FLAG_NAMES].length, 5);
});

test("velocity governor enforces spike budgets and clean-task bypass", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lh-gov-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gov = new VelocityGovernor(dir, "task-1");
  // spike budgets enforced
  assert.throws(() => gov.recordSpike("risky-assumption", "falsified", 200, 5));
  assert.throws(() => gov.recordSpike("risky-assumption", "falsified", 100, 12));
  const receipt = gov.recordSpike("risky-assumption", "falsified", 120, 6);
  assert.equal(receipt.verdict, "falsified");
  assert.ok(receipt.loc <= 150 && receipt.turns <= 10);
  // clean short tasks bypass the governor entirely
  assert.equal(VelocityGovernor.shouldGovern(5), false);
  assert.equal(VelocityGovernor.shouldGovern(12), true);
});

test("velocity governor EMA breaker bans after sustained zero-velocity window", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lh-gov-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gov = new VelocityGovernor(dir, "task-2");
  let banned = 0;
  for (let i = 0; i < 10; i++) {
    const ban = gov.sample({ verifiedDelta: 0, expenditure: 50, atMs: i * 1000 });
    if (ban) banned++;
  }
  assert.ok(banned >= 1, "sustained zero velocity must trip the breaker");
  assert.ok(gov.currentEma() !== null && gov.currentEma()! < 0.02);
  // healthy velocity never trips
  const healthyDir = mkdtempSync(join(tmpdir(), "lh-gov-"));
  t.after(() => rmSync(healthyDir, { recursive: true, force: true }));
  const healthy = new VelocityGovernor(healthyDir, "task-3");
  let healthyBans = 0;
  for (let i = 0; i < 20; i++) {
    const ban = healthy.sample({ verifiedDelta: 2, expenditure: 10, atMs: i * 1000 });
    if (ban) healthyBans++;
  }
  assert.equal(healthyBans, 0);
  // bans persist in intervention memory for restarted workers
  const reloaded = new VelocityGovernor(dir, "task-2");
  assert.ok(reloaded.bannedMechanisms().length >= 1);
});

test("skeleton swarm phase-0 emits contracts and locks read-only", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lh-swarm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "src", "alpha"), { recursive: true });
  const registry = new ContractRegistry(dir);
  registry.emit({ schema: 1, module: "alpha",
    exports: { run: { signature: "export\\s+function\\s+run\\b" } },
    imports: {}, fixtures: ["run.test.ts"], lockedAt: new Date().toISOString() });
  registry.emitFixture("alpha", "run.test.ts", "import assert from 'node:assert';\n");
  registry.lock();
  assert.ok(registry.isLocked());
  // locked registry refuses contract edits with a typed fault
  assert.throws(() => registry.emit({ schema: 1, module: "beta", exports: {}, imports: {}, fixtures: [], lockedAt: new Date().toISOString() }), /RAISE_INTERFACE_FAULT/);
  assert.throws(() => registry.emitFixture("beta", "x", "y"), /RAISE_INTERFACE_FAULT/);
  // validation against implementation
  writeFileSync(join(dir, "src", "alpha", "index.ts"), "export function run() { return 1; }\n");
  registry.validate("alpha", () => "export function run() { return 1; }");
  assert.throws(() => registry.validate("alpha", () => "export function walk() {}"), /RAISE_INTERFACE_FAULT/);
  // phase-0 budget is a bounded fraction of planned turns
  assert.ok(phase0Budget(100) <= 6);
  assert.equal(phase0Budget(50), 3);
  registry.unlock();
  assert.ok(!registry.isLocked());
});

test("merge train lands clean batches and evicts only the breaking commit", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lh-train-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const failing = new Set(["c2"]);
  const ran: string[] = [];
  const runTests = async (tests: readonly string[]) => {
    ran.push(...tests);
    return !tests.some(t => failing.has(t));
  };
  const train = new MergeTrain(dir, runTests);
  for (const id of ["c1", "c2", "c3"]) train.queue({ id, message: `m-${id}`, queuedAt: Date.now() });
  // slice resolution: all tests map 1:1 to commit ids for this test
  const res = await train.dispatch([], ["c1", "c2", "c3"]);
  assert.deepEqual(res.evicted, ["c2"]);
  assert.ok(res.landed.includes("c1") && res.landed.includes("c3"));
  assert.ok(res.bisected);
  assert.equal(train.queued(), 0);
  // clean batch lands without bisection
  train.queue({ id: "c4", message: "m4", queuedAt: Date.now() });
  const clean = await train.dispatch([], ["c4"]);
  assert.deepEqual(clean.landed, ["c4"]);
  assert.equal(clean.bisected, false);
});

test("impact slicer builds static edges and slices transitively", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lh-slicer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = ["src/kernel.ts", "tests/kernel.test.ts", "tests/other.test.ts"];
  const contents: Record<string, string> = {
    "tests/kernel.test.ts": `import { run } from "../src/kernel.ts";\n`,
    "tests/other.test.ts": `import { z } from "../src/other.ts";\n`,
  };
  const slicer = new ImpactSlicer(dir);
  slicer.buildStaticEdges(p => contents[p] ?? "", () => files);
  const slice = slicer.slice(["src/kernel.ts"], files);
  assert.ok(slice.includes("tests/kernel.test.ts"));
  assert.ok(!slice.includes("tests/other.test.ts"));
  // dynamic receipts extend coverage
  slicer.recordDynamic("tests/other.test.ts", "src/kernel.ts");
  const extended = slicer.slice(["src/kernel.ts"], files);
  assert.ok(extended.includes("tests/other.test.ts"));
});

test("resident savs prunes dominated jobs after warmup with evidence archive", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lh-savs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const savs = new ResidentSavs(dir);
  // incumbent job: strong metric stream; weakling is dominated.
  // mSPRT (delta=0.4, alpha=0.01) prunes a -0.8 gap at ~13 heartbeats.
  savs.register("incumbent", 30);
  savs.register("weakling", 30);
  let pruned = 0;
  for (let i = 0; i < 16; i++) {
    const a = savs.heartbeat({ jobId: "incumbent", atMs: i * 1000, metric: 0.9, healthy: true });
    if (a) pruned++;
    const b = savs.heartbeat({ jobId: "weakling", atMs: i * 1000, metric: 0.1, healthy: true });
    if (b) pruned++;
  }
  assert.ok(pruned >= 1, "dominated job must be pruned");
  assert.ok(!savs.activeJobs().includes("weakling"));
  assert.ok(savs.activeJobs().includes("incumbent"));
  // evidence archived
  assert.ok(existsSync(join(dir, ".control", "pruned-jobs", "weakling.json")));
  const evidence = JSON.parse(readFileSync(join(dir, ".control", "pruned-jobs", "weakling.json"), "utf8"));
  assert.equal(evidence.reason, "msprt");
  // heartbeat log written
  assert.ok(readFileSync(join(dir, "heartbeat.jsonl"), "utf8").split("\n").filter(Boolean).length >= 10);
  // warmup floor: no prune before 12% of planned samples
  const savs2 = new ResidentSavs(dir);
  savs2.register("quick", 100);
  let earlyPrune = null;
  for (let i = 0; i < 5; i++) {
    earlyPrune = savs2.heartbeat({ jobId: "quick", atMs: i * 1000, metric: 0.01, healthy: true });
  }
  assert.equal(earlyPrune, null, "no prune before warmup floor");
  // stall kills are non-statistical and immediate post-warmup
  const stall = savs2.heartbeat({ jobId: "quick", atMs: 6000, metric: 0.0, healthy: false });
  assert.ok(stall && stall.reason === "stall");
  // checkpoint dedup
  assert.deepEqual(dedupCheckpoint(["a", "b", "a", "c", "b"]), ["a", "b", "c"]);
});

test("shadow canary verdict evaluates rolling-window telemetry", async () => {
  const canary = await import("../../experiments/long-horizon-ablation/shadow-canary.mjs");
  // healthy window: shadow actions allowed, no faults, low tax
  const healthy = canary.canaryVerdict([
    { kind: "ratchet.trip", payload: { tripped: ["iface:src/a.ts:x"] }, at: new Date().toISOString() },
    { kind: "clean.tax", payload: { tax: 0.01 }, at: new Date().toISOString() },
    { kind: "savs.prune", payload: { jobId: "j1" }, at: new Date().toISOString() },
  ]);
  assert.equal(healthy.verdict, "HEALTHY");
  assert.equal(healthy.shadowActions, 2);
  // degraded: kernel fault
  const faulted = canary.canaryVerdict([
    { kind: "kernel.fault", payload: {}, at: new Date().toISOString() },
  ]);
  assert.equal(faulted.verdict, "DEGRADED");
  // degraded: clean-path tax above 3%
  const taxed = canary.canaryVerdict([
    { kind: "clean.tax", payload: { tax: 0.05 }, at: new Date().toISOString() },
  ]);
  assert.equal(taxed.verdict, "DEGRADED");
  // samples older than the window drop out of the verdict
  const stale = canary.canaryVerdict([
    { kind: "kernel.fault", payload: {}, at: new Date(Date.now() - 100 * 24 * 3600 * 1000).toISOString() },
  ]);
  assert.equal(stale.verdict, "HEALTHY");
  assert.equal(stale.samplesInWindow, 0);
});
