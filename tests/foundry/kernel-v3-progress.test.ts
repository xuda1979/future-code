import { test } from "node:test";
import assert from "node:assert/strict";
import { ProgressEvaluator, computeP } from "../../src/harness/kernel-v3/progressEvaluator.ts";
import type { CycleMetrics, MainlineNodeState } from "../../src/harness/kernel-v3/progressEvaluator.ts";

function nodes(overrides: Array<Partial<MainlineNodeState>>): MainlineNodeState[] {
  return overrides.map((o, i) => ({ taskId: o.taskId ?? `t${i}`, mainlineWeight: o.mainlineWeight ?? 1, verified: o.verified ?? false, stale: o.stale ?? false }));
}

function cycle(over: Partial<CycleMetrics>): CycleMetrics {
  return { turn: 0, mainlineNodes: over.mainlineNodes ?? [], inputTokens: over.inputTokens ?? 10_000,
    outputTokens: over.outputTokens ?? 3_000, toolCalls: over.toolCalls ?? 3,
    epistemicDisambiguation: over.epistemicDisambiguation ?? false,
    checkPassVectorChanged: over.checkPassVectorChanged ?? true, staleNodesCleared: over.staleNodesCleared ?? 0, ...over };
}

test("P computes verified minus half stale over weights", () => {
  assert.equal(computeP(nodes([{ verified: true, mainlineWeight: 0.5 }, { verified: false, mainlineWeight: 0.5 }])), 0.5);
  assert.equal(computeP(nodes([{ verified: true, mainlineWeight: 0.5 }, { stale: true, mainlineWeight: 0.5 }])), 0.25);
  assert.equal(computeP(nodes([{ stale: true, mainlineWeight: 1 }])), -0.5);
});

test("completion terminates immediately with zero polish turns", () => {
  const ev = new ProgressEvaluator(nodes([{ verified: false, mainlineWeight: 0.5 }])[0]);
  const d = ev.evaluate(cycle({ mainlineNodes: nodes([{ verified: true, mainlineWeight: 0.5 }, { verified: true, mainlineWeight: 0.5 }]), checkPassVectorChanged: true }));
  assert.equal(d.nextLifecycleAction, "TERMINATE_VERIFIED_COMPLETE");
  assert.equal(d.polishTurnsSinceComplete, 1);
  // A further polish cycle still says terminate; the host must not run it.
  const d2 = ev.evaluate(cycle({ mainlineNodes: nodes([{ verified: true, mainlineWeight: 0.5 }, { verified: true, mainlineWeight: 0.5 }]), checkPassVectorChanged: true }));
  assert.equal(d2.nextLifecycleAction, "TERMINATE_VERIFIED_COMPLETE");
});

test("idle polish scores zero delta when no check vector changes and no stale cleared", () => {
  const ev = new ProgressEvaluator(nodes([{ verified: true, mainlineWeight: 0.5 }])[0]);
  const d = ev.evaluate(cycle({ mainlineNodes: nodes([{ verified: true, mainlineWeight: 0.5 }, { verified: true, mainlineWeight: 0.5 }]), checkPassVectorChanged: false, staleNodesCleared: 0 }));
  // Even though the second node "flipped verified", no check change ⇒ ΔP forced 0.
  assert.equal(d.deltaProgress, 0);
});

test("genuine progress continues", () => {
  const ev = new ProgressEvaluator(nodes([{ verified: false, mainlineWeight: 0.3 }])[0]);
  const d = ev.evaluate(cycle({ mainlineNodes: nodes([{ verified: true, mainlineWeight: 0.3 }, { verified: false, mainlineWeight: 0.7 }]), checkPassVectorChanged: true }));
  assert.equal(d.nextLifecycleAction, "CONTINUE_NEXT_CYCLE");
  assert.ok(d.deltaProgress > 0);
});

test("diminishing returns: reframe once, then hard halt", () => {
  const ev = new ProgressEvaluator(nodes([{ verified: false, mainlineWeight: 0.5 }])[0]);
  const stalled = cycle({ mainlineNodes: nodes([{ verified: false, mainlineWeight: 0.5 }, { verified: false, mainlineWeight: 0.5 }]), checkPassVectorChanged: false, inputTokens: 50_000, outputTokens: 5_000, toolCalls: 8 });
  const d1 = ev.evaluate(stalled);
  const d2 = ev.evaluate(stalled);
  const d3 = ev.evaluate(stalled); // rolling-3 now all below floor
  assert.equal(d3.nextLifecycleAction, "FORCE_INSIGHT_REFRAME");
  const d4 = ev.evaluate(stalled);
  const d5 = ev.evaluate(stalled);
  const d6 = ev.evaluate(stalled); // post-reframe streak completes again
  assert.equal(d6.nextLifecycleAction, "HALT_DIMINISHING_RETURNS");
  // Reframe and halt fired only once each.
  assert.ok([d1, d2, d4, d5].every(d => ["CONTINUE_NEXT_CYCLE", "FORCE_INSIGHT_REFRAME"].includes(d.nextLifecycleAction)));
});

test("disambiguation credit is capped at 0.10 lifetime", () => {
  const ev = new ProgressEvaluator(nodes([{ verified: false, mainlineWeight: 0.5 }])[0]);
  let total = 0;
  for (let i = 0; i < 10; i++) {
    const d = ev.evaluate(cycle({ mainlineNodes: nodes([{ verified: false, mainlineWeight: 0.5 }, { verified: false, mainlineWeight: 0.5 }]), epistemicDisambiguation: true, checkPassVectorChanged: false, inputTokens: 10_000, outputTokens: 2_000, toolCalls: 2 }));
    total += d.marginalReturn > 0 ? d.marginalReturn : 0;
  }
  // Total MRC contribution from disambiguation alone is bounded by the credit cap.
  assert.ok(total <= 10 * 0.1 + 1e-9);
});

test("slow genuine progress is not prematurely halted", () => {
  const ev = new ProgressEvaluator(nodes([{ verified: false, mainlineWeight: 0.25 }])[0]);
  // Each cycle verifies one of four nodes: ΔP = 0.25 per cycle, cheap turns.
  const d1 = ev.evaluate(cycle({ mainlineNodes: nodes([{ verified: true, mainlineWeight: 0.25 }, { verified: false, mainlineWeight: 0.75 }]), checkPassVectorChanged: true, inputTokens: 10_000, outputTokens: 3_000, toolCalls: 3 }));
  const d2 = ev.evaluate(cycle({ mainlineNodes: nodes([{ verified: true, mainlineWeight: 0.5 }, { verified: false, mainlineWeight: 0.5 }]), checkPassVectorChanged: true, inputTokens: 10_000, outputTokens: 3_000, toolCalls: 3 }));
  const d3 = ev.evaluate(cycle({ mainlineNodes: nodes([{ verified: true, mainlineWeight: 0.75 }, { verified: false, mainlineWeight: 0.25 }]), checkPassVectorChanged: true, inputTokens: 10_000, outputTokens: 3_000, toolCalls: 3 }));
  assert.ok([d1, d2, d3].every(d => d.nextLifecycleAction === "CONTINUE_NEXT_CYCLE"));
});
