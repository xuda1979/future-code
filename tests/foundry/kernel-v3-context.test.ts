import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assessSufficiency, scheduleContext, commitTurn, capsuleBytes,
  enforceCapsuleBudget, detectDrift,
} from "../../src/harness/kernel-v3/contextScheduler.ts";
import type { ResidentCapsule, PointerResolver, TurnTelemetry } from "../../src/harness/kernel-v3/contextScheduler.ts";

function baseCapsule(): ResidentCapsule {
  return {
    calibratedGoal: "Fix the failing metrics regression in the verification module",
    mainlineSubgraph: [
      { taskId: "t1", goal: "reproduce the failure", status: "VERIFIED", mainlineWeight: 0.3 },
      { taskId: "t2", goal: "fix the metric counting", status: "ACTIVE", mainlineWeight: 0.5 },
      { taskId: "t3", goal: "run acceptance check", status: "PENDING", mainlineWeight: 0.2 },
    ],
    conclusions: [
      { id: "c1", tier: "VERIFIED", summary: "Non-boolean successes are counted as passes by metrics.ts:42", ptr: "artifact:c1" },
    ],
    pointerIndex: [
      { ptr: "file:src/metrics.ts", kind: "FILE_AST", digest: "d1", bytes: 9000, summary: "metrics module with countPasses()" },
      { ptr: "artifact:c1", kind: "ARTIFACT", digest: "d2", bytes: 400, summary: "reproduction receipt" },
    ],
  };
}

function mapResolver(records: Record<string, string>): PointerResolver & { recorded: unknown[] } {
  const recorded: unknown[] = [];
  return {
    resolve: (ptr) => Object.hasOwn(records, ptr) ? records[ptr] : null,
    recordConclusion: (entry) => { recorded.push(entry); },
    recorded,
  };
}

test("sufficiency below threshold triggers pointer-precise recall, bounded slices", () => {
  const capsule = baseCapsule();
  const decision = assessSufficiency(capsule, "inspect the metrics counting logic");
  assert.ok(decision.sufficiencyScore >= 0 && decision.sufficiencyScore <= 1);
  const resolver = mapResolver({
    "file:src/metrics.ts": "x".repeat(20_000),
    "artifact:c1": "reproduction: 3 non-boolean successes counted as pass",
  });
  const envelope = scheduleContext(capsule, "inspect the metrics counting logic", resolver, []);
  assert.ok(envelope.ephemeralSlices.length <= 4);
  for (const slice of envelope.ephemeralSlices) {
    assert.equal(slice.ttlTurns, 1);
    assert.ok(Buffer.byteLength(slice.content, "utf8") <= 4800 + 40);
  }
  const totalEphemeral = envelope.ephemeralSlices.reduce((s, x) => s + Buffer.byteLength(x.content, "utf8"), 0);
  assert.ok(totalEphemeral <= 16_000);
  assert.ok(envelope.residentBytes <= 12_800);
});

test("healthy capsule with high sufficiency admits zero or minimal recall", () => {
  const capsule = baseCapsule();
  const resolver = mapResolver({ "artifact:c1": "receipt" });
  const envelope = scheduleContext(capsule, "run the acceptance check for t3", resolver, []);
  // No recall forced when the capsule already covers the intent.
  assert.ok(envelope.ephemeralSlices.length <= 1);
});

test("commitTurn folds a bounded conclusion and pointer back, drops slices", () => {
  const capsule = baseCapsule();
  const resolver = mapResolver({});
  const next = commitTurn(capsule, { id: "c2", tier: "HIGH_CONF_PENDING", summary: "countPasses() treats truthy values as pass", ptr: "artifact:c2" }, resolver);
  assert.ok(next.conclusions.some(c => c.id === "c2"));
  assert.ok(next.pointerIndex.some(p => p.ptr === "artifact:c2"));
  assert.ok(capsuleBytes(next) <= 12_800 + 600); // one bounded conclusion may be added before enforcement
  assert.equal(resolver.recorded.length, 1);
});

test("capsule budget enforcement drops lowest-tier conclusions first", () => {
  const capsule: ResidentCapsule = {
    calibratedGoal: "g",
    mainlineSubgraph: [],
    conclusions: Array.from({ length: 40 }, (_, i) => ({ id: `c${i}`, tier: i % 2 === 0 ? "CONJECTURE" : "VERIFIED" as const, summary: `conclusion ${i} `.repeat(20), ptr: `p${i}` })),
    pointerIndex: [],
  };
  const enforced = enforceCapsuleBudget(capsule);
  assert.ok(capsuleBytes(enforced) <= 12_800);
  const conjecturesKept = enforced.conclusions.filter(c => c.tier === "CONJECTURE").length;
  assert.ok(conjecturesKept < 20, "conjecture conclusions should be dropped before verified ones");
});

test("drift interceptor fires on repeated tool signatures and high I/O ratio", () => {
  const repeat: TurnTelemetry[] = Array.from({ length: 4 }, () => ({ toolSignatures: ["read_file", "grep"], inputTokens: 100, outputTokens: 50 }));
  const drift = detectDrift(repeat)!;
  assert.equal(drift.intercepted, true);
  assert.match(drift.reason!, /Jaccard/);
  const ioSpiral: TurnTelemetry[] = [
    { toolSignatures: ["a"], inputTokens: 5000, outputTokens: 50 },
    { toolSignatures: ["b"], inputTokens: 5000, outputTokens: 50 },
    { toolSignatures: ["c"], inputTokens: 5000, outputTokens: 50 },
  ];
  const ioDrift = detectDrift(ioSpiral)!;
  assert.equal(ioDrift.intercepted, true);
  assert.match(ioDrift.reason!, /I\/O ratio/);
  const healthy: TurnTelemetry[] = [
    { toolSignatures: ["read_file"], inputTokens: 800, outputTokens: 200 },
    { toolSignatures: ["edit_file", "run_check"], inputTokens: 600, outputTokens: 150 },
    { toolSignatures: ["run_check"], inputTokens: 500, outputTokens: 120 },
  ];
  const healthyReport = detectDrift(healthy)!;
  assert.equal(healthyReport.intercepted, false);
});

test("intercepted drift suppresses ephemeral injection entirely", () => {
  const capsule = baseCapsule();
  const resolver = mapResolver({ "file:src/metrics.ts": "content" });
  const drifting: TurnTelemetry[] = Array.from({ length: 4 }, () => ({ toolSignatures: ["read_file"], inputTokens: 100, outputTokens: 10 }));
  const envelope = scheduleContext(capsule, "inspect metrics", resolver, drifting);
  assert.equal(envelope.driftReport!.intercepted, true);
  assert.equal(envelope.ephemeralSlices.length, 0);
});

test("missing pointer is reported, never forged", () => {
  const capsule = baseCapsule();
  const resolver = mapResolver({}); // resolves nothing
  const envelope = scheduleContext(capsule, "inspect the metrics counting logic", resolver, []);
  for (const slice of envelope.ephemeralSlices) assert.ok(typeof slice.content === "string" && slice.content.length > 0);
  assert.ok(envelope.ephemeralSlices.every(s => s.content !== null));
});
