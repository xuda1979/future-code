import { test } from "node:test";
import assert from "node:assert/strict";
import { runActiveFalsification, knownNegative } from "../../src/harness/kernel-v3/falsificationLoop.ts";
import type { FalsificationRequest } from "../../src/harness/kernel-v3/falsificationLoop.ts";

/** A real verifier: checks a candidate defines an add function correctly. */
const realCheck = (candidate: string): boolean => candidate.includes("return a + b;");
/** A tautological verifier: accepts everything. */
const tautologicalCheck = (): boolean => true;

function request(over: Partial<FalsificationRequest> = {}): FalsificationRequest {
  return {
    subjectNodeId: "node-1",
    candidateArtifact: "function add(a, b) { return a + b; }",
    calibratedGoal: "implement integer addition",
    invariants: ["result must be a + b for all integers"],
    pinnedAcceptanceChecks: [{ id: "behavior", run: realCheck }],
    negativeControlMutation: (c) => c.replace("a + b", "a - b"),
    probes: [
      { vector: "BOUNDARY_DEGENERATE", run: (c) => ({ counterexampleFound: !c.includes("return a + b;") }) },
      { vector: "INVARIANT_STRESS", run: () => ({ counterexampleFound: false }) },
    ],
    ...over,
  };
}

test("genuine pass with negative control and clean probes promotes to VERIFIED", () => {
  const verdict = runActiveFalsification(request());
  assert.equal(verdict.resultingTier, "VERIFIED");
  assert.equal(verdict.independentVerifierPass, true);
  assert.equal(verdict.negativeControlRejectedBroken, true);
  assert.equal(verdict.refutationRecordPtr, null);
});

test("tautological verifier is caught: UNDETERMINED, never VERIFIED", () => {
  const verdict = runActiveFalsification(request({ pinnedAcceptanceChecks: [{ id: "always", run: tautologicalCheck }] }));
  assert.equal(verdict.resultingTier, "UNDETERMINED");
  assert.equal(verdict.negativeControlRejectedBroken, false);
  assert.match(verdict.refutationRecordPtr!, /tautology/);
  assert.equal(knownNegative("node-1")!.failureMode.includes("tautology"), true);
});

test("probe counterexample vetoes: REFUTED with negative-knowledge record", () => {
  const verdict = runActiveFalsification(request({
    probes: [
      { vector: "COUNTEREXAMPLE_SEARCH", run: () => ({ counterexampleFound: true, detail: "add(0.1, 0.2) !== 0.3 for float inputs" }) },
    ],
  }));
  assert.equal(verdict.resultingTier, "REFUTED");
  assert.match(verdict.refutationRecordPtr!, /float inputs/);
  assert.equal(knownNegative("node-1")!.probeVector, "COUNTEREXAMPLE_SEARCH");
});

test("failed acceptance check blocks VERIFIED: probes find the counterexample, verdict REFUTED", () => {
  const verdict = runActiveFalsification(request({
    candidateArtifact: "function add(a, b) { return a * b; }",
    negativeControlMutation: (c) => c.replace("a * b", "a - b"),
  }));
  // The negative control seeds a - b which the real check rejects, so the
  // control is fine, but the pristine candidate itself fails the pinned check
  // and the boundary probe flags the counterexample ⇒ one-vote veto.
  assert.equal(verdict.independentVerifierPass, false);
  assert.equal(verdict.negativeControlRejectedBroken, true);
  assert.equal(verdict.resultingTier, "REFUTED");
});

test("identical mutant (no-op mutation) cannot count as a passing negative control", () => {
  const verdict = runActiveFalsification(request({ negativeControlMutation: (c) => c }));
  assert.equal(verdict.negativeControlRejectedBroken, false);
  assert.equal(verdict.resultingTier, "UNDETERMINED");
});

test("missing mutation function is rejected outright", () => {
  assert.throws(() => runActiveFalsification(request({ negativeControlMutation: undefined as unknown as (c: string) => string })), /negative control mutation required/);
});
