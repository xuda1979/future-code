/**
 * v4.4 M0/M1 addendum: restartable `BrainRunner`.
 *
 * Extracts prompt rendering and decision selection from `SwarmDriver` behind a
 * read-only `SnapshotPort`. Each step:
 *   1. reads a committed `BrainSnapshot` (cursor, pinned next check, four-attempt
 *      history, job handles, receipts) — no in-process state;
 *   2. renders a canonical prompt envelope from that snapshot alone;
 *   3. selects a typed decision via the pure `selectNextCheck` selector;
 *   4. emits a v44 `Decision` bound to the snapshot's thread cursor + fence and
 *      to the recorded model reply + clock inputs + policy version.
 *
 * All brain-local memory is disposable: recreating a `BrainRunner` from the same
 * snapshot + recorded reply + clocks + policy reproduces the same decision (M0
 * replay gate). Nothing is cached across `decide()` calls.
 */
import { canonical, digest, invariant } from "../../kernel.ts";
import type { Capsule } from "../../types.ts";
import type { ThreadState } from "../session.ts";
import { selectNextCheck } from "../nextCheck.ts";
import type { SelectionInput, ThreeClocks } from "../nextCheck.ts";
import type { SnapshotPort, BrainSnapshot } from "./snapshot.ts";
import { assertSnapshotCurrent, snapshotDigest } from "./snapshot.ts";
import {
  decodeCounter, encodeCounter, encodeDecision, encodeFence, encodeNextCheck, type Counter, type Decision, type Fence,
  type NextCheck as WireNextCheck,
} from "./wire.ts";

/** Policy version pin: a decision is only reproduced under the same policy. */
export type PolicyVersion = string;

/** All external, committed inputs a single decision depends on. */
export interface BrainInputs {
  /** Clocks at the dispatch/resume entry (deterministic for replay). */
  clocks: ThreeClocks;
  /** Digest of the recorded model reply, when the selector consumed one. */
  modelReplyHash: string | null;
  /** Policy/recipe version pin. */
  policyVersion: PolicyVersion;
  /** Deadline policy for a freshly dispatched check. */
  budget: { parkMs: number; maxWakeMs: number };
  /** Planned due time for a fresh dispatch; defaults per selector. */
  dueMs?: number;
}

/** What a `BrainRunner` emits: the decision plus the identity it is bound to. */
export interface BrainDecision {
  decision: Decision;
  /** Stable digest of the decision-relevant inputs (snapshot + reply + clocks + policy). */
  decisionHash: string;
  boundTo: {
    runId: string;
    milestoneId: string;
    journalSeq: number;
    fence: Fence;
    snapshotHash: string;
    modelReplyHash: string | null;
    policyVersion: PolicyVersion;
  };
}

/** Snapshot → the selector's SelectionInput, using a string-counter fence
 * projection (nextCheck.ts types). The v44 Decision re-binds the bigint fence. */
function selectionInput(snapshot: BrainSnapshot, inputs: BrainInputs): SelectionInput {
  const toStr = (f: Fence) => ({ ownerGeneration: encodeCounter(f.ownerGeneration),
    leaseGeneration: encodeCounter(f.leaseGeneration) });
  // The live fence the check is compared against is the snapshot's identity
  // fence. The pinned check keeps its OWN stored fence so a fenced-out check
  // (stored fence != live fence) is detected and reconciled.
  const fenceStr = toStr(snapshot.identity.fence);
  const check = snapshot.nextCheck
    ? { ...snapshot.nextCheck, fence: toStr(snapshot.nextCheck.fence) } as unknown as SelectionInput["check"]
    : null;
  return {
    objectiveHash: snapshot.objectiveHash,
    runId: snapshot.identity.runId,
    logicalId: `${snapshot.identity.runId}:${snapshot.identity.milestoneId}`,
    check,
    jobKey: snapshot.jobs[0]?.key,
    requiredInputHash: null,
    fence: fenceStr as never,
    clocks: inputs.clocks,
    budget: inputs.budget,
    ...(inputs.dueMs !== undefined ? { dueMs: inputs.dueMs } : {}),
  };
}

/** Project a nextCheck.ts Decision (string counters) to a v44 wire Decision
 * (bigint branded fence) bound to the snapshot identity. */
function toWireDecision(selected: ReturnType<typeof selectNextCheck>, snapshot: BrainSnapshot): Decision {
  switch (selected.kind) {
    case "dispatch": {
      const c = selected.check;
      const wire: WireNextCheck = {
        runId: c.runId,
        milestoneId: c.milestoneId,
        objectiveHash: c.objectiveHash as never,
        checkHash: c.checkHash as never,
        // The selector emits "" for a fresh dispatch (no required input); pin it
        // to the objective so the emitted wire NextCheck stays a valid digest.
        inputHash: (c.inputHash || snapshot.objectiveHash) as never,
        fence: snapshot.identity.fence,
        dueMs: c.dueMs,
        ...(c.jobKey !== undefined ? { jobKey: c.jobKey } : {}),
      };
      return { kind: "dispatch", logicalId: selected.logicalId, check: wire };
    }
    case "wait":
      return { kind: "wait", wakeMs: selected.wakeMs, ...(selected.jobKey !== undefined ? { jobKey: selected.jobKey } : {}) };
    case "reconcile":
      return { kind: "reconcile", logicalId: selected.logicalId };
    case "verify":
      return { kind: "verify", candidate: selected.candidate as never };
  }
}

/**
 * Render the canonical prompt envelope from a snapshot alone. Pure: identical
 * snapshots render byte-identical prompts (M0 replay precondition).
 */
export function renderPrompt(snapshot: BrainSnapshot): string {
  return canonical({
    v: "v4.4-brain-prompt/1",
    run: snapshot.identity.runId,
    milestone: snapshot.identity.milestoneId,
    objectiveHash: snapshot.objectiveHash,
    journalSeq: snapshot.identity.journalSeq,
    nextCheck: snapshot.nextCheck === null ? null : encodeNextCheck(snapshot.nextCheck),
    attempts: snapshot.attempts.map(a => ({
      inputHash: a.inputHash, failure: a.failureFingerprint, decisive: a.decisiveCursor,
    })),
    jobs: snapshot.jobs,
    receipts: snapshot.receipts,
    contextLimit: snapshot.contextLimit,
    step: snapshot.step,
  });
}

/**
 * The restartable brain runner. Holds only a `SnapshotPort`; every `decide()`
 * re-reads the committed snapshot and recomputes from scratch. Disposing this
 * object and building a new one changes nothing.
 */
export class BrainRunner {
  private readonly port: SnapshotPort;
  constructor(port: SnapshotPort) {
    this.port = port;
  }

  /** Read the current committed snapshot for this capsule/fence. */
  snapshot(c: Capsule, fence: Fence): BrainSnapshot {
    return this.port.read(c, fence);
  }

  /** Produce a typed decision from a snapshot and its external inputs. Pure. */
  static decide(snapshot: BrainSnapshot, inputs: BrainInputs): BrainDecision {
    const selected = selectNextCheck(selectionInput(snapshot, inputs));
    const decision = toWireDecision(selected, snapshot);
    // Round-trip through the wire encoder to guarantee the decision is
    // structurally valid and canonical.
    const wire = encodeDecision(decision);
    const decisionHash = `sha256:${digest({
      snapshot: snapshotDigest(snapshot),
      reply: inputs.modelReplyHash,
      policy: inputs.policyVersion,
      clocks: inputs.clocks,
      decision: wire,
    })}`;
    return {
      decision,
      decisionHash,
      boundTo: {
        runId: snapshot.identity.runId,
        milestoneId: snapshot.identity.milestoneId,
        journalSeq: snapshot.identity.journalSeq,
        fence: snapshot.identity.fence,
        snapshotHash: snapshot.identity.snapshotHash,
        modelReplyHash: inputs.modelReplyHash,
        policyVersion: inputs.policyVersion,
      },
    };
  }

  /** Read a fresh snapshot, then decide. */
  step(c: Capsule, fence: Fence, inputs: BrainInputs): BrainDecision {
    return BrainRunner.decide(this.snapshot(c, fence), inputs);
  }

  /**
   * Validate that a previously emitted decision may still be applied: the
   * snapshot it was derived from must match the live committed cursor + fence.
   * This is what makes a resumed brain safe — a decision from a stale snapshot
   * is rejected rather than applied to advanced state.
   */
  static admitFresh(decision: BrainDecision, snapshot: BrainSnapshot, live: { journalSeq: number; fence: Fence }): void {
    invariant(decision.boundTo.snapshotHash === snapshot.identity.snapshotHash, "decision does not match snapshot");
    assertSnapshotCurrent(snapshot, live);
  }
}

/** A recorded brain step, sufficient to replay it exactly (M0 replay gate). */
export interface BrainRecord {
  schema: 1;
  capsule: { runId: string; taskId: string };
  snapshot: BrainSnapshot;
  inputs: BrainInputs;
  decisionHash: string;
  decision: Decision;
}

/** Replay a decision from a recorded step. Pure; no port or model call. */
export function replayDecision(record: BrainRecord): BrainDecision {
  const decision = BrainRunner.decide(record.snapshot, record.inputs);
  invariant(decision.decisionHash === record.decisionHash,
    `replay divergence: expected ${record.decisionHash}, got ${decision.decisionHash}`);
  invariant(canonical(encodeDecision(decision.decision)) === canonical(encodeDecision(record.decision)),
    "replay divergence: decision payload changed");
  return decision;
}

/** Small helper: a ThreadState-shaped hint for callers wiring this into the
 * driver. The snapshot is the source of truth; this only mirrors `contextLimit`
 * and `turns` so an adapter can keep the envelope pinned. */
export function snapshotThreadHints(snapshot: BrainSnapshot): Pick<ThreadState, "contextLimit"> & { turns: number } {
  return { contextLimit: snapshot.contextLimit, turns: snapshot.step };
}

export { decodeCounter, type Counter };
