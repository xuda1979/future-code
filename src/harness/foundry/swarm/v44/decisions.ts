/**
 * v4.4 §5.1 decision gate for `wait`, `park` and `close`.
 *
 * These are the state transitions the host applies to a durable run; they are
 * pure policy here so the M1 tests can drive them without a live model.
 *
 *  - wait: a healthy job not yet due keeps its compute lease; the host releases
 *    the planning slot and schedules a real timer wake. No job cancellation.
 *  - park: persist the blocker and its wake condition under the current fence.
 *    Registration is gap-safe (see `wakes.ts`); if the trigger already
 *    committed the task becomes ready after commit.
 *  - close: host only. `accepted` requires the independent integrated-root
 *    verdict; `authorized_stop` requires a current authenticated stop event;
 *    `unrecoverable` requires a pinned terminal-failure witness. Validation is
 *    reason-specific and closes exactly once.
 */
import { invariant } from "../../kernel.ts";
import type { Sha256 } from "./wire.ts";
import { decodeSha256 } from "./wire.ts";

export interface WaitDecision {
  kind: "wait";
  wakeMs: number;
  jobKey?: string;
}

/** A wait is legitimate only for a not-yet-due horizon. An overdue or
 * missing job must not be turned into a silent wait. */
export function validateWait(wait: WaitDecision, nowMs: number, dueMs: number | null): void {
  invariant(Number.isFinite(wait.wakeMs) && wait.wakeMs >= 0, "wait wakeMs must be finite and non-negative");
  if (wait.jobKey === undefined) return;
  invariant(dueMs !== null, "waiting on a job requires a known due time");
  invariant(nowMs < dueMs, "cannot wait for a job whose evidence is already due");
}

export interface CloseProof {
  /** The independent integrated-root verdict digest (accepted only). */
  rootVerdict?: Sha256;
  /** A current authenticated stop event digest (authorized_stop only). */
  stopEvent?: Sha256;
  /** A pinned terminal-failure witness digest (unrecoverable only). */
  failureWitness?: Sha256;
  /** Objective identity the proof is bound to; must match the run objective. */
  objectiveHash: Sha256;
}

export interface CloseDecision {
  kind: "close";
  reason: "accepted" | "authorized_stop" | "unrecoverable";
  evidence: Sha256;
}

/**
 * Validate a close against its reason-specific proof. The objective must match,
 * and only the proof kind the reason names may be present (no smuggling an
 * accepted close on a stop event, or vice versa).
 */
export function validateClose(
  close: CloseDecision,
  proof: CloseProof,
  objectiveHash: Sha256,
): void {
  decodeSha256(close.evidence);
  invariant(proof.objectiveHash === objectiveHash, "close proof is bound to a different objective");
  if (close.reason === "accepted") {
    invariant(proof.rootVerdict !== undefined, "accepted close requires the integrated-root verdict");
    invariant(proof.rootVerdict === close.evidence, "accepted close evidence must be the root verdict");
    invariant(proof.stopEvent === undefined && proof.failureWitness === undefined, "accepted close carries only the root verdict");
  } else if (close.reason === "authorized_stop") {
    invariant(proof.stopEvent !== undefined, "authorized_stop requires a current authenticated stop event");
    invariant(proof.stopEvent === close.evidence, "authorized_stop evidence must be the stop event");
    invariant(proof.rootVerdict === undefined && proof.failureWitness === undefined, "stop close carries only the stop event");
  } else {
    invariant(proof.failureWitness !== undefined, "unrecoverable requires a pinned terminal-failure witness");
    invariant(proof.failureWitness === close.evidence, "unrecoverable evidence must be the failure witness");
    invariant(proof.rootVerdict === undefined && proof.stopEvent === undefined, "failure close carries only the failure witness");
  }
}

/** Close-once guard: a run that has already closed cannot close again. */
export function assertOpen(closed: boolean): void {
  invariant(!closed, "run is already closed; close is a once-only transition");
}
