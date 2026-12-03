/**
 * v4.4 M0/M1 addendum: read-only brain snapshot port.
 *
 * `BrainRunner` may be recreated at any step from committed state. To make that
 * possible it must never read mutable in-process state — only a `BrainSnapshot`
 * materialised from the durable journal. This module defines the snapshot shape
 * and a `SnapshotPort` that reconstructs it from the `Store`/`SessionJournal`
 * WITHOUT mutating anything (no reserve, no checkpoint, no lease assertion that
 * would advance a cursor).
 *
 * The snapshot carries exactly what §addendum lists: the committed journal
 * cursor, the pinned next check, the four-attempt history, job handles, and the
 * relevant receipts. Every field is read from a committed artifact/row so the
 * same snapshot + recorded model reply + clock inputs + policy version reproduce
 * the same typed decision (M0 replay gate).
 */
import { canonical, digest, invariant } from "../../kernel.ts";
import type { Json } from "../../types.ts";
import type { Store } from "../../store.ts";
import type { Capsule } from "../../types.ts";
import { ATTEMPT_WINDOW, type AttemptEntry } from "./attempts.ts";
import { decodeNextCheck, encodeFence, encodeNextCheck, type Fence, type NextCheck } from "./wire.ts";

/** The durable identity a snapshot binds to. A decision emitted from a snapshot
 * is valid only for this thread cursor and fence. */
export interface SnapshotIdentity {
  runId: string;
  milestoneId: string;
  /** Last committed agent_events seq the snapshot observed (the journal cursor). */
  journalSeq: number;
  /** Owner/lease generations at read time. */
  fence: Fence;
  /** Digest over the entire snapshot body; the decision binds to this. */
  snapshotHash: string;
}

/** A recovered external job the worker may still be awaiting. */
export interface JobHandle {
  key: string;
  status: string;
  jobId: string | null;
  /** Poll/measurement horizon from the committed row (ms epoch). */
  dueMs: number;
  resultHash: string | null;
}

/** Relevant receipts: verification feedback, tool effects, check results. */
export interface ReceiptRef {
  hash: string;
  kind: "feedback" | "tool_effect" | "check" | "job_result";
}

export interface BrainSnapshot {
  schema: 1;
  identity: SnapshotIdentity;
  objectiveHash: string;
  /** The pinned next check already committed to the thread, if any. */
  nextCheck: NextCheck | null;
  /** The 4-entry attributable attempt window (repeat detector input). */
  attempts: AttemptEntry[];
  /** Recovered external jobs the brain may await. */
  jobs: JobHandle[];
  /** Receipt digests relevant to the current decision point. */
  receipts: ReceiptRef[];
  /** Immutable admitted provider-input envelope (context limit). */
  contextLimit: number;
  /** Monotone turn counter for replay keying. */
  step: number;
}

/**
 * The read-only port. Implementations MUST NOT mutate the journal: no budget
 * reservation, no host-update flush, no fence bump. A snapshot is a pure read
 * of committed state.
 */
export interface SnapshotPort {
  read(c: Capsule, fence: Fence): BrainSnapshot;
}

/** A snapshot port backed directly by the Store's committed rows. */
export class StoreSnapshotPort implements SnapshotPort {
  private readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }

  read(c: Capsule, fence: Fence): BrainSnapshot {
    const db = this.store.db;
    // Committed journal cursor + state artifact (read-only; no open()).
    const thread = db.prepare("SELECT fence, seq, state FROM agent_threads WHERE run=? AND task=?")
      .get(c.runId, c.task.id) as { fence: number; seq: number; state: string } | undefined;
    const journalSeq = thread?.seq ?? 0;
    const state = thread ? this.store.readArtifact(thread.state) as Record<string, Json> : {};
    const contextLimit = typeof state.contextLimit === "number" ? state.contextLimit : 0;
    const step = typeof state.turns === "number" ? state.turns : 0;

    // Pinned next check: the last committed nextCheck.* projection, if any.
    const nextCheck = this.readNextCheck(c, journalSeq);

    // Four-attempt history: the durable attempt journal projection.
    const attempts = this.readAttempts(c);

    // Recovered external jobs still eligible to be awaited.
    const jobs = this.readJobs(c);

    // Relevant receipts: the verified feedback + tool-effect digests on record.
    const receipts = this.readReceipts(c);

    const objectiveHash = `sha256:${digest({ runId: c.runId, task: c.task.id, goal: c.task.goal })}`;
    const body = {
      runId: c.runId, milestoneId: c.task.id, journalSeq, fence: encodeFence(fence),
      objectiveHash,
      nextCheck: nextCheck === null ? null : encodeNextCheck(nextCheck),
      attempts, jobs, receipts, contextLimit, step,
    };
    const snapshotHash = `sha256:${digest(body)}`;
    return {
      schema: 1,
      identity: { runId: c.runId, milestoneId: c.task.id, journalSeq, fence, snapshotHash },
      objectiveHash, nextCheck, attempts, jobs, receipts, contextLimit, step,
    };
  }

  private readNextCheck(c: Capsule, uptoSeq: number): NextCheck | null {
    const row = this.store.db.prepare(
      "SELECT payload FROM agent_events WHERE run=? AND task=? AND seq<=? " +
      "AND kind LIKE 'nextCheck.%' AND kind != 'nextCheck.decision.shadow' ORDER BY seq DESC LIMIT 1")
      .get(c.runId, c.task.id, uptoSeq) as { payload: string } | undefined;
    if (!row) return null;
    try {
      // The committed projection stores string counters at the wire boundary;
      // decode back to branded bigint so the snapshot holds the in-memory type.
      return decodeNextCheck(this.store.readArtifact(row.payload));
    } catch { return null; }
  }

  private readAttempts(c: Capsule): AttemptEntry[] {
    const rows = this.store.db.prepare(
      "SELECT payload FROM agent_events WHERE run=? AND task=? AND kind='attempt.record' ORDER BY seq DESC LIMIT ?")
      .all(c.runId, c.task.id, ATTEMPT_WINDOW) as { payload: string }[];
    // Newest-first in SQL → chronological (oldest-first) for the window.
    return rows.map(r => this.store.readArtifact(r.payload) as unknown as AttemptEntry).reverse();
  }

  private readJobs(c: Capsule): JobHandle[] {
    const has = this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='research_jobs'").get();
    if (!has) return [];
    const rows = this.store.db.prepare(
      "SELECT key, status, job_id, poll_at, result_hash FROM research_jobs WHERE run=? AND task=? " +
      "AND status NOT IN ('done','failed','cancelled') ORDER BY key").all(c.runId, c.task.id) as {
        key: string; status: string; job_id: string | null; poll_at: number; result_hash: string | null;
      }[];
    return rows.map(r => ({ key: r.key, status: r.status, jobId: r.job_id, dueMs: r.poll_at, resultHash: r.result_hash }));
  }

  private readReceipts(c: Capsule): ReceiptRef[] {
    const feedback = this.store.db.prepare(
      "SELECT payload FROM agent_events WHERE run=? AND task=? AND kind='verification.feedback' ORDER BY seq DESC LIMIT 4")
      .all(c.runId, c.task.id) as { payload: string }[];
    const effects = this.store.db.prepare(
      "SELECT payload FROM agent_events WHERE run=? AND task=? AND kind='tool.effect' ORDER BY seq DESC LIMIT 8")
      .all(c.runId, c.task.id) as { payload: string }[];
    const out: ReceiptRef[] = [];
    for (const e of feedback) out.push({ hash: e.payload, kind: "feedback" });
    for (const e of effects) out.push({ hash: e.payload, kind: "tool_effect" });
    return out;
  }
}

/**
 * Canonical digest of a snapshot's decision-relevant body. Two snapshots with
 * the same body MUST hash equal; this is what the M0 replay gate compares.
 */
export function snapshotDigest(s: BrainSnapshot): string {
  return `sha256:${digest({
    identity: { runId: s.identity.runId, milestoneId: s.identity.milestoneId,
      journalSeq: s.identity.journalSeq, fence: encodeFence(s.identity.fence) },
    objectiveHash: s.objectiveHash,
    nextCheck: s.nextCheck === null ? null : encodeNextCheck(s.nextCheck),
    attempts: s.attempts, jobs: s.jobs, receipts: s.receipts, contextLimit: s.contextLimit, step: s.step,
  })}`;
}

/**
 * Assert a decision may be applied against the *live* snapshot: the snapshot it
 * was derived from must still match the current committed cursor and fence.
 * A stale snapshot (crashed brain resumed after the thread advanced) is rejected
 * so the kernel never applies a decision to a different state than it observed.
 */
export function assertSnapshotCurrent(snapshot: BrainSnapshot, live: { journalSeq: number; fence: Fence }): void {
  invariant(snapshot.identity.journalSeq === live.journalSeq,
    `stale snapshot: observed seq ${snapshot.identity.journalSeq}, live ${live.journalSeq}`);
  invariant(canonical(encodeFence(snapshot.identity.fence)) === canonical(encodeFence(live.fence)),
    "stale snapshot: fence changed");
}
