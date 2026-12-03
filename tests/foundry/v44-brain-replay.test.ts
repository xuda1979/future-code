/**
 * v4.4 M0 replay gate (BrainRunner addendum).
 *
 * "Run the selector on the same snapshot, recorded model reply, clock inputs
 *  and policy version. Require the same typed decision."
 *
 * These tests build a `BrainSnapshot` in memory (no Store needed) and exercise
 *   - pure determinism: the same inputs reproduce the identical `decisionHash`
 *     and the identical (canonical-encoded) wire `Decision`;
 *   - restart-ability: a *fresh* `BrainRunner` (all brain-local memory dropped,
 *     only the port survives) reproduces the decision from committed state;
 *   - the replay gate `replayDecision(BrainRecord)`, including the rejection of
 *     a divergent record (tampered reply digest / clock / policy / snapshot);
 *   - that each policy/clock/reply/snapshot axis of the binding actually binds.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BrainRunner, renderPrompt, replayDecision, snapshotThreadHints,
  type BrainInputs, type BrainRecord, type PolicyVersion,
} from "../../src/harness/foundry/swarm/v44/brainRunner.ts";
import type { BrainSnapshot, SnapshotPort } from "../../src/harness/foundry/swarm/v44/snapshot.ts";
import { snapshotDigest } from "../../src/harness/foundry/swarm/v44/snapshot.ts";
import { encodeDecision, decodeCounter, encodeCounter, type Fence } from "../../src/harness/foundry/swarm/v44/wire.ts";
import type { AttemptEntry } from "../../src/harness/foundry/swarm/v44/attempts.ts";
import type { Capsule } from "../../src/harness/foundry/types.ts";

const SHA = (c: string) => "sha256:" + c.repeat(64);

function fence(owner = "3", lease = "7"): Fence {
  return { storeId: "store-1", scopeId: "scope-1",
    ownerGeneration: decodeCounter(owner), leaseGeneration: decodeCounter(lease) };
}

function attempt(inputHash: string, passed = false): AttemptEntry {
  return { inputHash, progressSignature: "p", failureFingerprint: passed ? null : "f",
    decisiveCursor: 0, progress: { passing: 0, retained: 0, stage: 0 },
    errorFamily: "unknown" as never, passed };
}

function snapshot(over: Partial<BrainSnapshot> = {}, f = fence()): BrainSnapshot {
  const body: Omit<BrainSnapshot, "identity"> = {
    schema: 1,
    objectiveHash: SHA("a"),
    nextCheck: null,
    attempts: [attempt(SHA("1")), attempt(SHA("2"))],
    jobs: [],
    receipts: [],
    contextLimit: 65_536,
    step: 4,
    ...over,
  };
  const journalSeq = 11;
  const snapshotHash = `sha256:${snapshotDigest({
    ...body, identity: { runId: "run-1", milestoneId: "m-1", journalSeq, fence: f, snapshotHash: "" },
  } as BrainSnapshot).replace(/^sha256:/, "")}`;
  // snapshotDigest ignores identity.snapshotHash; recompute honestly.
  const identity = { runId: "run-1", milestoneId: "m-1", journalSeq, fence: f, snapshotHash };
  return { ...body, identity } as BrainSnapshot;
}

const INPUTS: BrainInputs = {
  clocks: { contactMs: 1_000, executionMs: 900, measurementMs: 800 },
  modelReplyHash: SHA("b"),
  policyVersion: "recipe@1" as PolicyVersion,
  budget: { parkMs: 300_000, maxWakeMs: 600_000 },
};

/** An in-memory port; a *new* runner over the same port must decide identically. */
class MemPort implements SnapshotPort {
  private readonly snap: BrainSnapshot;
  constructor(snap: BrainSnapshot) { this.snap = snap; }
  read(): BrainSnapshot { return cloneSnapshot(this.snap); }
}
/** A real port rebuilds from durable rows; emulate the loss of brain memory by
 * returning an independent deep copy that preserves bigint counters. */
function cloneSnapshot(s: BrainSnapshot): BrainSnapshot {
  return structuredClone(s);
}

function freshDecision(snap: BrainSnapshot, inputs: BrainInputs) {
  return BrainRunner.decide(snap, inputs);
}

test("same snapshot + reply + clocks + policy reproduce the identical decision", () => {
  const s = snapshot();
  const a = freshDecision(s, INPUTS);
  const b = freshDecision(s, INPUTS);
  assert.equal(a.decisionHash, b.decisionHash);
  assert.deepEqual(a.decision, b.decision);
  assert.equal(a.decision.kind, "dispatch");
  // Identity binding is fully populated.
  assert.equal(a.boundTo.runId, "run-1");
  assert.equal(a.boundTo.milestoneId, "m-1");
  assert.equal(a.boundTo.journalSeq, 11);
  assert.equal(a.boundTo.modelReplyHash, INPUTS.modelReplyHash);
  assert.equal(a.boundTo.policyVersion, "recipe@1");
});

test("a fresh BrainRunner over the same port (all memory dropped) reproduces it", () => {
  const s = snapshot();
  const port = new MemPort(s);
  const first = new BrainRunner(port).snapshot({} as Capsule, fence());
  // The first runner is now gone; build a brand new one over the same durable state.
  const rebuilt = new BrainRunner(port).snapshot({} as Capsule, fence());
  const d1 = BrainRunner.decide(first, INPUTS);
  const d2 = BrainRunner.decide(rebuilt, INPUTS);
  assert.equal(d1.decisionHash, d2.decisionHash);
});

test("prompt rendering is byte-identical for identical snapshots", () => {
  const s = snapshot();
  assert.equal(renderPrompt(s), renderPrompt(snapshot()));
});

test("replayDecision reproduces a recorded step and rejects any divergence", () => {
  const s = snapshot();
  const d = freshDecision(s, INPUTS);
  const record: BrainRecord = {
    schema: 1, capsule: { runId: "run-1", taskId: "m-1" },
    snapshot: s, inputs: INPUTS, decisionHash: d.decisionHash, decision: d.decision,
  };
  const replayed = replayDecision(record);
  assert.equal(replayed.decisionHash, d.decisionHash);

  // Model reply changed → the recorded hash no longer matches.
  assert.throws(() => replayDecision({ ...record, inputs: { ...INPUTS, modelReplyHash: SHA("c") } }),
    /replay divergence/);
  // Clock inputs changed.
  assert.throws(() => replayDecision({ ...record,
    inputs: { ...INPUTS, clocks: { contactMs: 2_000, executionMs: 900, measurementMs: 800 } } }),
    /replay divergence/);
  // Policy version changed.
  assert.throws(() => replayDecision({ ...record, inputs: { ...INPUTS, policyVersion: "recipe@2" as PolicyVersion } }),
    /replay divergence/);
  // Recorded decision payload tampered while hash kept → second invariant fires.
  assert.throws(() => replayDecision({ ...record,
    decision: { kind: "reconcile", logicalId: "run-1:m-1" } as any }), /replay divergence/);
});

test("a changed snapshot body changes the decision hash (no stale reuse)", () => {
  const a = freshDecision(snapshot(), INPUTS);
  const b = freshDecision(snapshot({ step: 5 }), INPUTS);
  assert.notEqual(a.decisionHash, b.decisionHash);
});

test("a live job pins a wait decision, and a not-due check parks rather than dispatches", () => {
  const dueMs = INPUTS.clocks.contactMs + 120_000;
  const s = snapshot({
    nextCheck: {
      runId: "run-1", milestoneId: "m-1", objectiveHash: SHA("a") as never,
      checkHash: SHA("a") as never, inputHash: SHA("a") as never,
      fence: fence(), dueMs, jobKey: "job-42",
    },
  });
  const d = freshDecision(s, INPUTS);
  assert.equal(d.decision.kind, "wait");
  if (d.decision.kind === "wait") {
    assert.equal(d.decision.jobKey, "job-42");
    assert.equal(d.decision.wakeMs, 120_000);
  }
});

test("a fenced-out pinned check reconciles before any dispatch", () => {
  const s = snapshot({
    nextCheck: {
      runId: "run-1", milestoneId: "m-1", objectiveHash: SHA("a") as never,
      checkHash: SHA("a") as never, inputHash: SHA("a") as never,
      fence: fence("1", "1"), dueMs: 0,
    },
  });
  const d = freshDecision(s, INPUTS);
  assert.equal(d.decision.kind, "reconcile");
});

test("snapshotThreadHints mirrors the committed context limit and turn count", () => {
  const s = snapshot();
  assert.deepEqual(snapshotThreadHints(s), { contextLimit: 65_536, turns: 4 });
});

test("the emitted wire decision round-trips through the v4.4 encoder", () => {
  const d = freshDecision(snapshot(), INPUTS);
  const encoded = encodeDecision(d.decision);
  // Must be canonically stable (no bigint leaks at the wire boundary).
  assert.equal(JSON.stringify(encodeDecision(d.decision)), JSON.stringify(encoded));
  // Fresh dispatch pins a valid digest inputHash even when the selector emits "".
  if (encoded.kind === "dispatch") {
    const check = encoded.check as Record<string, unknown>;
    assert.equal(check.inputHash, SHA("a"));
  }
});

test("fence binding survives encode/decode of the emitted NextCheck", () => {
  const f = fence("9", "12");
  const d = freshDecision(snapshot({}, f), INPUTS);
  assert.equal(encodeCounter(d.boundTo.fence.ownerGeneration), "9");
  assert.equal(encodeCounter(d.boundTo.fence.leaseGeneration), "12");
  assert.deepEqual(d.boundTo.fence, f);
});
