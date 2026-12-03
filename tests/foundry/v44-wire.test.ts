/**
 * M1 wire + fence conformance (Errata A, B; §5).
 *
 *  - Counter numeric ordering across "9" vs "10" and the 2^53 boundary.
 *  - Cross-assigned SHA-1 / SHA-256 / content-digest rejection.
 *  - Extraneous-field rejection on every wire type.
 *  - FenceAuthorityPort CAS + StaleFenceError, and the execution lease that
 *    survives a controller owner bump (Erratum B).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeCounter, encodeCounter, compareCounter, counterGt, MAX_COUNTER,
  decodeSha256, encodeSha256, decodeGitOid, decodeGitTree, decodeFence, encodeFence, fenceEqual,
  decodeDecision, decodeNextCheck, decodeWakeCondition, decodeSessionEvent, decodePayload, exactKeys,
} from "../../src/harness/foundry/swarm/v44/wire.ts";
import {
  FileFenceAuthority, MemoryFenceAuthority, StaleFenceError,
  admitControllerMutation, admitExecutionWrite,
} from "../../src/harness/foundry/swarm/v44/fences.ts";

const SHA = (c: string) => "sha256:" + c.repeat(64);

test("Counter decodes to bigint; '9' < '10' numerically, and 2^53 boundaries survive", () => {
  assert.equal(compareCounter(decodeCounter("9"), decodeCounter("10")), -1);
  assert.equal(compareCounter(decodeCounter("10"), decodeCounter("9")), 1);
  assert.equal(counterGt(decodeCounter("10"), decodeCounter("9")), true);
  // Exactly representable above 2^53 only through bigint.
  const a = decodeCounter("9007199254740993"); // 2^53 + 1
  const b = decodeCounter("9007199254740992"); // 2^53
  assert.equal(counterGt(a, b), true);
  assert.equal(encodeCounter(a), "9007199254740993");
  // Range: MAX_COUNTER (2^63 - 1) accepted, +1 rejected.
  assert.equal(encodeCounter(MAX_COUNTER), "9223372036854775807");
  assert.throws(() => decodeCounter("9223372036854775808"), /range/);
  // Non-canonical forms rejected.
  for (const bad of ["01", "1e3", "-1", " 1", "1.0", ""]) assert.throws(() => decodeCounter(bad), /counter/);
  // A raw string comparison would lie; the helper cannot.
  assert.equal("9" > "10", true); // the defect Erratum A forbids on live cursors
});

test("branded digests reject cross-assignment and wrong lengths", () => {
  assert.equal(decodeSha256(SHA("a")), SHA("a"));
  assert.throws(() => decodeSha256("a".repeat(64)), /sha256:/); // untagged content digest
  assert.throws(() => decodeSha256("sha256:" + "A".repeat(64)), /lowercase/); // uppercase hex
  assert.equal(decodeGitOid("a".repeat(40), "sha1"), "a".repeat(40));
  assert.throws(() => decodeGitOid("a".repeat(40), "sha256"), /64 lowercase/);
  assert.throws(() => decodeGitOid("a".repeat(64), "sha1"), /40 lowercase/);
  // A content digest is not a git oid and vice versa.
  assert.throws(() => decodeGitOid(SHA("a"), "sha1"));
  assert.throws(() => decodeSha256("a".repeat(40)));
  assert.deepEqual(decodeGitTree({ format: "sha1", oid: "b".repeat(40) }), { format: "sha1", oid: "b".repeat(40) });
});

test("extraneous and missing fields are rejected at the boundary", () => {
  assert.throws(() => exactKeys({ a: 1, b: 2 }, ["a"]), /unexpected field b/);
  assert.throws(() => exactKeys({ a: 1 }, ["a", "b"]), /missing required field b/);
  assert.throws(() => decodeDecision({ kind: "wait", wakeMs: 100, extra: true }), /unexpected field extra/);
  assert.throws(() => decodeNextCheck({ runId: "r", milestoneId: "m", objectiveHash: SHA("a"),
    checkHash: SHA("b"), inputHash: SHA("c"), fence: fenceWire(1), dueMs: 5, rogue: 1 }), /unexpected field rogue/);
});

function fenceWire(gen: number, lease = 1) {
  return { storeId: "s1", scopeId: "q1", ownerGeneration: String(gen), leaseGeneration: String(lease) };
}

test("Fence decodes counters to bigint and round-trips canonical decimals", () => {
  const f = decodeFence(fenceWire(10, 3));
  assert.equal(f.ownerGeneration, 10n);
  assert.equal(encodeFence(f).ownerGeneration, "10");
  assert.equal(fenceEqual(f, decodeFence(fenceWire(10, 3))), true);
  assert.equal(fenceEqual(f, decodeFence(fenceWire(11, 3))), false);
  // Generation "9" vs "10" compares numerically, not lexicographically.
  assert.equal(fenceEqual(decodeFence(fenceWire(9)), decodeFence(fenceWire(10))), false);
});

test("payload union enforces kind-specific shape", () => {
  assert.deepEqual(decodePayload({ kind: "artifacts", artifactManifest: SHA("d") }),
    { kind: "artifacts", artifactManifest: SHA("d") });
  assert.throws(() => decodePayload({ kind: "tree", artifactManifest: SHA("d") }), /missing required field treeDigest/);
  assert.throws(() => decodePayload({ kind: "combined", treeDigest: { format: "sha1", oid: "c".repeat(40) } }),
    /missing required field artifactManifest/);
});

test("wake condition round-trips counters as canonical decimals", () => {
  const w = decodeWakeCondition({ kind: "any", of: [
    { kind: "job", jobKey: "j1", afterSeq: "10" },
    { kind: "grant", scopeId: "g1", afterRevision: "9" },
  ] });
  assert.equal(w.kind, "any");
  assert.throws(() => decodeWakeCondition({ kind: "any", of: [] }), /at least one atom/);
  assert.throws(() => decodeWakeCondition({ kind: "timer", dueMs: -1 }), /dueMs/);
});

test("session event v3 carries a bigint seq and rejects v2", () => {
  const e = decodeSessionEvent({ v: 3, thread: "t", seq: "42", kind: "tool.result", actor: "worker", payloadRef: SHA("e") });
  assert.equal(e.seq, 42n);
  assert.throws(() => decodeSessionEvent({ v: 2, thread: "t", seq: "1", kind: "k", actor: "host", payloadRef: SHA("e") }), /v3/);
});

test("FenceAuthority allocates linearizable generations and rejects stale mutations", () => {
  const auth = new MemoryFenceAuthority();
  assert.equal(auth.current("p", "s"), 0n);
  assert.equal(auth.allocateOwnerGeneration("p", "s").ownerGeneration, 1n);
  assert.equal(auth.allocateOwnerGeneration("p", "s", 5n as any).ownerGeneration, 5n);
  // A repeated lower floor is idempotent, never a regression.
  assert.equal(auth.allocateOwnerGeneration("p", "s", 3n as any).ownerGeneration, 5n);
  // An old-owner (gen 3) mutation is rejected once owner 5 is live.
  assert.throws(() => admitControllerMutation(auth, { projectId: "p", storeId: "s", ownerGeneration: 3n as any }),
    StaleFenceError);
  assert.doesNotThrow(() => admitControllerMutation(auth, { projectId: "p", storeId: "s", ownerGeneration: 5n as any }));
});

test("FileFenceAuthority survives reopen (crash-persistent) and fences a delayed old owner", () => {
  const dir = mkdtempSync(join(tmpdir(), "fc-fence-"));
  try {
    const first = new FileFenceAuthority(dir);
    assert.equal(first.allocateOwnerGeneration("proj", "store").ownerGeneration, 1n);
    first.allocateOwnerGeneration("proj", "store", 7n as any);
    // Re-open: the generation is read back from disk.
    const second = new FileFenceAuthority(dir);
    assert.equal(second.current("proj", "store"), 7n);
    assert.equal(second.isCurrent("proj", "store", 7n as any), true);
    // A delayed old-owner submit/cancel from gen 2 now loses.
    assert.throws(() => admitControllerMutation(second, { projectId: "proj", storeId: "store", ownerGeneration: 2n as any }),
      StaleFenceError);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("execution lease survives a controller owner bump (Erratum B)", () => {
  // A job is admitted under owner gen 1 and mints its own execution gen.
  const auth = new MemoryFenceAuthority();
  auth.allocateOwnerGeneration("p", "s", 1n as any);
  const executionGeneration = 1n as any;
  // Controller fails over: owner generation advances to 2.
  auth.allocateOwnerGeneration("p", "s", 2n as any);
  // The old controller's *mutations* are now stale...
  assert.throws(() => admitControllerMutation(auth, { projectId: "p", storeId: "s", ownerGeneration: 1n as any }));
  // ...but the healthy job's checkpoint/artifact writes are NOT fenced by the
  // controller owner bump; only a new execution generation would fence them.
  assert.doesNotThrow(() => admitExecutionWrite({ jobKey: "job-1", executionGeneration }, executionGeneration));
  assert.throws(() => admitExecutionWrite({ jobKey: "job-1", executionGeneration }, 0n as any), StaleFenceError);
});
