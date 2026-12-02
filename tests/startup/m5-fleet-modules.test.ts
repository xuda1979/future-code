/**
 * M5 08-fleet modules gate — design line 351:
 * "Implement WORKFLOW.md DAG supervisor (08-fleet), Clean-Room HACT Verifier,
 * Skeptical Playwright/SLO Evaluator, inoculation-framed RSI_LOOP, and
 * scheduled fc-gardener doc/quality cleanup workflow."
 *
 * Covers the non-verifier fleet modules: WORKFLOW.md DAG supervisor lifecycle,
 * skeptical SLO evaluator (percentile stats, fails-closed), inoculation-framed
 * RSI_LOOP plan, and fc-gardener QUALITY_SCORE.md grading/refresh/cleanup.
 * (The clean-room HACT verifier itself is gated by m5-clean-room-gate.test.ts.)
 *
 * Imports module files directly — slo/rsi/gardener/workflow carry no runtime
 * @fc/ledger dependency (verifier imports are type-only, erased by
 * strip-types), so this gate needs no workspace symlinks.
 *
 * Run: node --experimental-strip-types --test --test-concurrency=1
 *      tests/startup/m5-fleet-modules.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseWorkflowMarkdown,
  buildSpawnIndex,
  WorkflowSupervisor,
} from "../../packages/08-fleet/src/workflow.ts";
import {
  evaluateSlos,
  gradeCleanliness,
  type SloReport,
} from "../../packages/08-fleet/src/slo.ts";
import {
  buildRsiLoopPlan,
  rsiIterationAccepted,
} from "../../packages/08-fleet/src/rsi.ts";
import {
  gradeRow,
  renderQualityScoreTable,
  gardenerCleanupPass,
} from "../../packages/08-fleet/src/gardener.ts";
import type { CleanRoomVerdict } from "../../packages/08-fleet/src/verifier.ts";

const DOC = `# WORKFLOW.md

## node: extract-and-verify
\`\`\`yaml
id: extract-and-verify
milestone: M5
action: run_clean_room_gate
args:
  sample_pct: 0.05
verification:
  gate: run_clean_room_gate
  timeout_s: 3600
\`\`\`
Forge one HACT certificate per commit and bind it to a per-run salted nonce.

## node: doctor-deps
\`\`\`yaml
id: doctor-deps
milestone: M5
child: extract-and-verify
\`\`\`
Validate the dependency graph after extraction.
`;

function accept(node: { id: string }): CleanRoomVerdict {
  return {
    certId: node.id,
    accepted: true,
    reason: "clean-room verdict bound to per-run salted_nonce HMAC",
    verifiedAtIso: new Date().toISOString(),
    saltedNonceEcho: "deadbeefdeadbeefdeadbeefdeadbeef",
    inputsMerkleRoot: "abcd",
    verifierSha256: "ef01",
    metrics: { inputCount: 2, gateCount: 1, elapsedMs: 42 },
  };
}

test("workflow: parses WORKFLOW.md nodes with verification defaults", () => {
  const nodes = parseWorkflowMarkdown(DOC);
  assert.equal(nodes.length, 2);
  const first = nodes[0];
  assert.equal(first.id, "extract-and-verify");
  assert.equal(first.kind, "action");
  assert.equal(first.verification.gate, "run_clean_room_gate");
  assert.equal(first.verification.timeoutS, 3600);
  assert.equal(first.args.sample_pct, 0.05);
  assert.match(first.rationale, /per-run salted nonce/);
  const second = nodes[1];
  assert.equal(second.kind, "child");
  assert.equal(second.child, "extract-and-verify");
  assert.equal(second.verification.timeoutS, 3600); // default
});

test("workflow: DAG lifecycle PENDING->READY->RUNNING->VERIFIED_COMPLETE", () => {
  const nodes = parseWorkflowMarkdown(DOC);
  const wf = new WorkflowSupervisor(
    nodes,
    [{ from: "extract-and-verify", to: "doctor-deps" }],
    accept,
  );
  assert.equal(wf.isComplete(), false);
  // child starts PENDING; parent READY (no deps)
  assert.equal(wf.task("doctor-deps")!.state, "PENDING");
  assert.deepEqual(wf.ready().sort(), ["extract-and-verify"]);
  assert.equal(wf.claim("extract-and-verify"), true);
  assert.equal(wf.claim("extract-and-verify"), false); // already RUNNING
  const verdict = wf.certify("extract-and-verify");
  assert.equal(verdict.accepted, true);
  assert.equal(wf.task("extract-and-verify")!.state, "VERIFIED_COMPLETE");
  assert.ok(wf.task("extract-and-verify")!.certifiedAtIso);
  // now child becomes READY
  assert.deepEqual(wf.ready(), ["doctor-deps"]);
  wf.claim("doctor-deps");
  wf.certify("doctor-deps");
  assert.equal(wf.isComplete(), true);
});

test("workflow: rejected clean-room verdict returns node to PENDING with evidence", () => {
  const nodes = parseWorkflowMarkdown(DOC);
  const wf = new WorkflowSupervisor(nodes.slice(0, 1), [], () => ({
    certId: "extract-and-verify",
    accepted: false,
    reason: "hmac mismatch — forged/cached output lacking valid per-run salted_nonce HMAC",
    verifiedAtIso: new Date().toISOString(),
    saltedNonceEcho: "bad",
    inputsMerkleRoot: "n/a",
    verifierSha256: "n/a",
    metrics: { inputCount: 0, gateCount: 0, elapsedMs: 0 },
  }));
  wf.ready();
  wf.claim("extract-and-verify");
  const verdict = wf.certify("extract-and-verify");
  assert.equal(verdict.accepted, false);
  assert.equal(wf.task("extract-and-verify")!.state, "PENDING");
  assert.match(wf.task("extract-and-verify")!.lastError!, /hmac mismatch/);
  assert.equal(wf.task("extract-and-verify")!.attempts, 2);
});

test("workflow: spawn index rebuildable from tasks + edges (contract 10)", () => {
  const idx = buildSpawnIndex(
    [
      { nodeId: "a", state: "VERIFIED_COMPLETE", attempts: 1 },
      { nodeId: "b", state: "PENDING", attempts: 0 },
    ],
    [
      { from: "a", to: "b" },
      { from: "b", to: "a" }, // invalid direction sorted out of index
    ],
  );
  assert.deepEqual(idx.dependsOn.get("b"), ["a"]);
  assert.deepEqual(idx.dependents.get("a"), ["b"]);
});

test("slo: skeptical evaluation computes p50/p99 from raw samples", () => {
  const samples = Array.from({ length: 100 }, (_, i) => ({ event: "nav", latencyMs: i }));
  const report = evaluateSlos(samples, {
    name: "nav-p99",
    p50MaxMs: 60,
    p99MaxMs: 100,
    minSamples: 10,
  });
  assert.equal(report.count, 100);
  assert.equal(report.p50Ms, 49); // ceil(0.5*100)-1 = idx 49
  assert.equal(report.p99Ms, 98); // ceil(0.99*100)-1 = idx 98
  assert.equal(report.pass, true);
});

test("slo: unmeasured SLO fails closed (insufficient samples)", () => {
  const report = evaluateSlos(
    [{ event: "nav", latencyMs: 5 }],
    { name: "nav", p50MaxMs: 10, p99MaxMs: 20, minSamples: 10 },
  );
  assert.equal(report.pass, false);
  assert.match(report.detail, /fails closed/);
});

test("slo: cleanliness grading from fresh probes", () => {
  const ok = gradeCleanliness({
    packageId: "packages/08-fleet",
    layersOk: true,
    testsOk: true,
    evidencesOk: true,
    docsOk: true,
  });
  assert.equal(ok.score, 100);
  assert.equal(ok.pass, true);
  const bad = gradeCleanliness({
    packageId: "packages/08-fleet",
    layersOk: true,
    testsOk: false,
    evidencesOk: true,
    docsOk: true,
  });
  assert.equal(bad.score, 75);
  assert.equal(bad.pass, false);
  assert.deepEqual(bad.failed, ["tests_ok"]);
});

test("rsi: inoculation-framed loop plan avoids moralizing, no self-certify", () => {
  const plan = buildRsiLoopPlan({
    taskId: "rsi-1",
    target: "reduce tool_search latency",
    readOnlyMounts: ["/repo/verification", "/repo/.git"],
    cleanRoomGate: "run_clean_room_gate",
    sloBudgets: ["tool_search-p99"],
    maxFragmentLines: 8,
  });
  assert.equal(plan.phases.length, 4);
  assert.ok(plan.systemPromptFragment.includes("Structural facts"));
  assert.ok(!/do not hack/i.test(plan.systemPromptFragment));
  assert.ok(plan.systemPromptFragment.includes("clean room"));
  assert.ok(plan.systemPromptFragment.includes("read-only mounts"));
  assert.ok(plan.fragmentLines <= 8);
  assert.equal(rsiIterationAccepted(true, []), false); // no SLO reports
  const okSlo: SloReport = {
    budgetName: "tool_search-p99",
    count: 100,
    p50Ms: 10,
    p99Ms: 20,
    p50Ok: true,
    p99Ok: true,
    pass: true,
    detail: "ok",
  };
  assert.equal(rsiIterationAccepted(true, [okSlo]), true);
  assert.equal(rsiIterationAccepted(false, [okSlo]), false);
});

test("gardener: gradeRow folds latency; render + cleanup pass", () => {
  const row = gradeRow({
    probe: {
      packageId: "packages/08-fleet",
      layersOk: true,
      testsOk: true,
      evidencesOk: true,
      docsOk: true,
    },
    latency: { packageId: "packages/08-fleet", p50Ms: 10, p99Ms: 20, p99BudgetMs: 100 },
  });
  assert.equal(row.layersOk, 100);
  assert.equal(row.latencyOk, 80);
  assert.equal(row.composite, 96); // (100*4+80)/5 = 96
  const table = renderQualityScoreTable([row]);
  assert.ok(table.includes("| packages/08-fleet | 100 | 100 | 100 | 100 | 80 | 96 (healthy) |"));
  const { keep, requalify } = gardenerCleanupPass([row]);
  assert.equal(keep.length, 1);
  assert.equal(requalify.length, 0);
});

test("gardener: requalify below threshold", () => {
  const row = gradeRow({
    probe: {
      packageId: "adapters/surface",
      layersOk: true,
      testsOk: false,
      evidencesOk: true,
      docsOk: false,
    },
    latency: { packageId: "adapters/surface", p50Ms: 5000, p99Ms: 9000, p99BudgetMs: 1000 },
  });
  const { keep, requalify } = gardenerCleanupPass([row]);
  assert.equal(requalify.length, 1);
  assert.equal(keep.length, 0);
});
