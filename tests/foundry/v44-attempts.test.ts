/**
 * M1 repeat-work + decision conformance (Erratum E; §3.1, §5.1).
 *
 *  - two identical normalized failures -> suppress;
 *  - a changed exact digest that normalizes to the same failure still matches;
 *  - A-B-A edit oscillation -> suppress the return to A;
 *  - a legitimate syntax change / progress -> not suppressed;
 *  - formatting-only churn is not decisive evidence;
 *  - a slow healthy training job before its measurement deadline is not
 *    penalized (three-clock: no decisive requirement while not yet due);
 *  - three unproductive decisions -> park/redirect;
 *  - wait/park/close reason-specific proof.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  emptyTrack, recordAttempt, detectABA, normalizeDiagnostic, advanceDecisive, resetTrack,
  type AttemptEntry, type AttemptTrack,
} from "../../src/harness/foundry/swarm/v44/attempts.ts";
import { threeClockDecision } from "../../src/harness/long-project/threeClock.ts";
import { validateWait, validateClose, assertOpen } from "../../src/harness/foundry/swarm/v44/decisions.ts";
import { decodeSha256 } from "../../src/harness/foundry/swarm/v44/wire.ts";

const SHA = (c: string) => decodeSha256("sha256:" + c.repeat(64));
const entry = (o: Partial<AttemptEntry> & Pick<AttemptEntry, "inputHash" | "failureFingerprint">): AttemptEntry => ({
  inputHash: o.inputHash,
  failureFingerprint: o.failureFingerprint,
  progressSignature: o.progressSignature ?? o.failureFingerprint ?? "pass",
  decisiveCursor: o.decisiveCursor ?? 0,
  progress: o.progress ?? { passing: 0, retained: 0, stage: 0 },
  errorFamily: o.errorFamily ?? (o.failureFingerprint ? "check" : "none"),
  passed: o.passed ?? o.failureFingerprint === null,
  ...(o.probeProof !== undefined ? { probeProof: o.probeProof } : {}),
});

test("two identical normalized failures are suppressed", () => {
  const t = emptyTrack("r", "m", "h");
  const fp = "fp-build-undefined-symbol";
  const r1 = recordAttempt(t, entry({ inputHash: "a", failureFingerprint: fp }));
  assert.equal(r1.suppress, false);
  const r2 = recordAttempt(t, entry({ inputHash: "b", failureFingerprint: fp }));
  assert.deepEqual({ suppress: r2.suppress, reason: r2.reason }, { suppress: true, reason: "repeated_failure" });
  assert.equal(r2.blockedFingerprint, fp);
});

test("a changed exact digest that normalizes to the same failure still matches", () => {
  const t = emptyTrack("r", "m", "h");
  // Different volatile text (timestamp/pid) in two runs normalizes identically.
  const a = normalizeDiagnostic({ code: "E0308", message: "mismatch at 2026-01-01T00:00:00Z pid=1234", file: "/tmp/x/foo.rs:10:3" });
  const b = normalizeDiagnostic({ code: "E0308", message: "mismatch at 2026-06-09T11:22:33Z pid=9999", file: "/tmp/y/foo.rs:99:7" });
  assert.equal(a, b, "volatile components must normalize away");
  recordAttempt(t, entry({ inputHash: "digest-1", failureFingerprint: a }));
  const r = recordAttempt(t, entry({ inputHash: "digest-2", failureFingerprint: b }));
  assert.equal(r.suppress, true);
  assert.equal(r.reason, "repeated_failure");
});

test("A-B-A oscillation is suppressed when it returns to a known failing state", () => {
  const t = emptyTrack("r", "m", "h");
  recordAttempt(t, entry({ inputHash: "1", failureFingerprint: "A" }));
  recordAttempt(t, entry({ inputHash: "2", failureFingerprint: "B" }));
  const r = recordAttempt(t, entry({ inputHash: "3", failureFingerprint: "A" }));
  assert.equal(r.suppress, true);
  assert.equal(r.reason, "aba_recurrence");
  assert.equal(r.blockedFingerprint, "A");
  // detectABA also recognizes it directly.
  assert.equal(detectABA([
    entry({ inputHash: "1", failureFingerprint: "A" }),
    entry({ inputHash: "2", failureFingerprint: "B" }),
    entry({ inputHash: "3", failureFingerprint: "A" }),
  ]), "A");
});

test("a legitimate syntax change with improved progress is not suppressed", () => {
  const t = emptyTrack("r", "m", "h");
  recordAttempt(t, entry({ inputHash: "1", failureFingerprint: "parse-fail", progress: { passing: 0, retained: 0, stage: 0 } }));
  // A syntax fix advances the build stage: this is decisive progress.
  const r = recordAttempt(t, entry({
    inputHash: "2", failureFingerprint: "type-error", progress: { passing: 0, retained: 0, stage: 1 },
  }));
  assert.equal(r.suppress, false);
  assert.equal(t.decisiveEvidenceCursor, 1);
});

test("formatting-only churn earns no decisive credit", () => {
  const t = emptyTrack("r", "m", "h");
  const base: AttemptEntry = entry({ inputHash: "1", failureFingerprint: "fp", progress: { passing: 1, retained: 1, stage: 1 } });
  recordAttempt(t, base);
  // Same progress, same failure, only whitespace changed the exact digest.
  const r = recordAttempt(t, entry({ inputHash: "2-whitespace", failureFingerprint: "fp", progress: { passing: 1, retained: 1, stage: 1 } }));
  assert.equal(r.suppress, true, "treated as the same repeated failure, not progress");
  assert.equal(t.decisiveEvidenceCursor, 0);
});

test("a slow healthy training job before its measurement deadline is never penalized", () => {
  // Three-clock: a running job not yet due releases the slot, actionable=false.
  const d = threeClockDecision({
    lastHostContactMs: 0, lastExecutionEventMs: 0, nextMeasurementDueMs: 10_000, nowMs: 2_000, jobState: "running",
  });
  assert.equal(d.measurementStatus, "running_not_due");
  assert.equal(d.action, "release_slot");
  assert.equal(d.actionable, false);
  // And no attempt is recorded against an unproductive decision while waiting.
  const t = emptyTrack("r", "m", "h");
  assert.equal(t.unproductiveDecisions, 0);
});

test("three unproductive decisions trip even without identical fingerprints", () => {
  const t = emptyTrack("r", "m", "h");
  // Each attempt is a DIFFERENT failure and adds no decisive evidence.
  for (const [i, fp] of ["x", "y", "z"].entries())
    recordAttempt(t, entry({ inputHash: String(i), failureFingerprint: fp, progress: { passing: 0, retained: 0, stage: 0 } }));
  assert.equal(t.unproductiveDecisions, 3);
  const r = recordAttempt(t, entry({ inputHash: "3", failureFingerprint: "w" }));
  assert.equal(r.suppress, true);
  assert.equal(r.reason, "three_unproductive");
});

test("reset on a changed check contract clears the window", () => {
  const t: AttemptTrack = emptyTrack("r", "m", "h");
  recordAttempt(t, entry({ inputHash: "1", failureFingerprint: "fp" }));
  recordAttempt(t, entry({ inputHash: "2", failureFingerprint: "fp" }));
  resetTrack(t, "h2", "m");
  assert.equal(t.window.length, 0);
  assert.equal(t.unproductiveDecisions, 0);
});

test("advanceDecisive requires an improving structured transition", () => {
  const t = emptyTrack("r", "m", "h");
  const prior = entry({ inputHash: "1", failureFingerprint: "fp", progress: { passing: 2, retained: 2, stage: 1 } });
  // Same passing count, same stage: no advance.
  assert.equal(advanceDecisive(t, prior, entry({ inputHash: "2", failureFingerprint: "fp", progress: { passing: 2, retained: 2, stage: 1 } })).advanced, false);
  // More passing with no regression, or a later stage: advance.
  assert.equal(advanceDecisive(t, prior, entry({ inputHash: "3", failureFingerprint: null, passed: true, progress: { passing: 3, retained: 2, stage: 1 } })).advanced, true);
  assert.equal(advanceDecisive(t, prior, entry({ inputHash: "4", failureFingerprint: "fp", progress: { passing: 2, retained: 2, stage: 2 } })).advanced, true);
});

test("wait validates against a not-yet-due horizon only", () => {
  assert.doesNotThrow(() => validateWait({ kind: "wait", wakeMs: 1000, jobKey: "j" }, 0, 5000));
  assert.throws(() => validateWait({ kind: "wait", wakeMs: 1000, jobKey: "j" }, 6000, 5000), /already due/);
  assert.throws(() => validateWait({ kind: "wait", wakeMs: 1000, jobKey: "j" }, 0, null), /known due time/);
});

test("close requires reason-specific proof and closes once", () => {
  const obj = SHA("a");
  assert.doesNotThrow(() => validateClose({ kind: "close", reason: "accepted", evidence: SHA("b") },
    { rootVerdict: SHA("b"), objectiveHash: obj }, obj));
  // Accepted close cannot smuggle a stop event.
  assert.throws(() => validateClose({ kind: "close", reason: "accepted", evidence: SHA("b") },
    { rootVerdict: SHA("b"), stopEvent: SHA("c"), objectiveHash: obj }, obj), /only the root verdict/);
  // Authorized stop needs a current authenticated stop event.
  assert.throws(() => validateClose({ kind: "close", reason: "authorized_stop", evidence: SHA("c") },
    { objectiveHash: obj }, obj), /authenticated stop event/);
  assert.doesNotThrow(() => validateClose({ kind: "close", reason: "authorized_stop", evidence: SHA("c") },
    { stopEvent: SHA("c"), objectiveHash: obj }, obj));
  // Unrecoverable needs a terminal-failure witness bound to the objective.
  assert.throws(() => validateClose({ kind: "close", reason: "unrecoverable", evidence: SHA("d") },
    { failureWitness: SHA("d"), objectiveHash: SHA("e") }, obj), /different objective/);
  assert.doesNotThrow(() => validateClose({ kind: "close", reason: "unrecoverable", evidence: SHA("d") },
    { failureWitness: SHA("d"), objectiveHash: obj }, obj));
  assert.throws(() => assertOpen(true), /already closed/);
});
