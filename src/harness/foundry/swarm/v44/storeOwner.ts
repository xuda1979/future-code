/**
 * v4.4 M0/M1 addendum: keep durable authority in the kernel (`StoreOwner`).
 *
 * The brain (`BrainRunner`) only *proposes*; it never owns scheduler state,
 * budget, or the outbox. This module is the kernel boundary the proposal must
 * cross before `CapabilityBroker`/tool dispatch:
 *
 *   1. validate the proposal against the LIVE committed cursor, the durable
 *      task lease (fence), the capability grants held for this fence, and the
 *      remaining objective budget;
 *   2. commit the admitted intent to the durable outbox in one serialized
 *      transaction BEFORE any effect is dispatched;
 *   3. reconcile an ambiguous send by its original effect key before deciding
 *      whether to retry, so one committed logical effect admits exactly once.
 *
 * Every check reads committed rows (`agent_threads`, `tasks`) or writes the
 * outbox atomically, so a crashed brain that resumes cannot double-admit an
 * effect or apply a stale decision.
 */
import { randomUUID } from "node:crypto";
import { canonical, digest, invariant } from "../../kernel.ts";
import type { Capsule, Json } from "../../types.ts";
import type { Store } from "../../store.ts";
import { encodeFence, type Fence } from "./wire.ts";

/** A committed effect, from intent through terminal state. */
export type EffectStatus = "intent" | "dispatched" | "committed" | "failed";

export interface OutboxEntry {
  effectKey: string;
  runId: string;
  taskId: string;
  kind: string;
  payloadHash: string;
  status: EffectStatus;
  admissionId: string;
  resultHash: string | null;
  failure: string | null;
}

/** What the brain asks the kernel to admit. `effectKey` is the *logical*
 * idempotency key: the same logical effect must reuse the same key across a
 * crash so the kernel can recognise the retry. */
export interface AdmissionRequest {
  /** Durable logical effect identity (stable across crash/retry). */
  effectKey: string;
  kind: string;
  /** Exact proposal content digest; a different payload under the same key is
   * a programming fault, not a retry. */
  payloadHash: string;
  /** Capability scope required, if any (must be in the granted set). */
  scopeId?: string;
  /** Fence the brain observed; the kernel refuses a fenced-out proposal. */
  fence: Fence;
}

/** The authoritative gates a proposal must pass at admission time. */
export interface AdmissionGate {
  /** The committed journal cursor the proposal was derived from. */
  expectedSeq: number;
  /** Capability scopes granted for the current fence. */
  grants: ReadonlySet<string>;
  /** Remaining effect budget for this objective (>= 1 to admit). */
  remainingBudget: number;
}

export type BeginVerdict =
  /** Fresh admission: the intent is durably committed; dispatch may proceed. */
  | { decision: "admit"; admissionId: string }
  /** The effect was already admitted/committed: do not dispatch again. */
  | { decision: "replay"; admissionId: string; resultHash: string | null }
  /** A prior send is ambiguous (dispatched, no receipt): reconcile by effect
   * key before any retry. */
  | { decision: "reconcile"; admissionId: string };

/** Durable outbox + budget + lease enforcement for a Store. */
export class StoreOwner {
  private readonly store: Store;
  constructor(store: Store) {
    this.store = store;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_effect_outbox(
        effect_key TEXT PRIMARY KEY, run TEXT NOT NULL, task TEXT NOT NULL, kind TEXT NOT NULL,
        payload_hash TEXT NOT NULL, scope_id TEXT, status TEXT NOT NULL, admission_id TEXT NOT NULL,
        result_hash TEXT, failure TEXT, created REAL NOT NULL, updated REAL NOT NULL);
      CREATE INDEX IF NOT EXISTS agent_effect_outbox_run ON agent_effect_outbox(run,task,status);
      CREATE TABLE IF NOT EXISTS agent_budget_ledger(
        run TEXT NOT NULL, task TEXT NOT NULL, kind TEXT NOT NULL, spent INTEGER NOT NULL,
        PRIMARY KEY(run,task,kind));`);
  }

  /** The live committed journal cursor and task lease fence for this capsule.
   * A pure read: it never advances a cursor or asserts a lease. */
  live(c: Capsule): { journalSeq: number; taskFence: number } {
    const thread = this.store.db.prepare("SELECT seq FROM agent_threads WHERE run=? AND task=?")
      .get(c.runId, c.task.id) as { seq: number } | undefined;
    const task = this.store.db.prepare("SELECT fence FROM tasks WHERE run=? AND id=?")
      .get(c.runId, c.task.id) as { fence: number } | undefined;
    return { journalSeq: thread?.seq ?? 0, taskFence: task?.fence ?? -1 };
  }

  /**
   * Validate a proposal and commit its intent atomically. All four gates are
   * checked against committed state inside one `BEGIN IMMEDIATE` transaction,
   * so two racing controllers cannot both admit the same logical effect.
   *
   * On `admit`, an `intent` row exists on return; the caller MUST dispatch the
   * effect only after this returns and MUST call `markDispatched` before the
   * remote side can see it.
   */
  begin(c: Capsule, req: AdmissionRequest, gate: AdmissionGate): BeginVerdict {
    invariant(req.effectKey.length > 0 && req.effectKey.length <= 256, "invalid effect key");
    invariant(/^sha256:[0-9a-f]{64}$/.test(req.payloadHash), "effect payload must be a content digest");
    return this.store.transaction(() => {
      // 1. Live cursor: the proposal is only valid for the committed state it
      //    observed. A stale brain (cursor advanced elsewhere) is rejected.
      const thread = this.store.db.prepare("SELECT seq, fence FROM agent_threads WHERE run=? AND task=?")
        .get(c.runId, c.task.id) as { seq: number; fence: number } | undefined;
      const liveSeq = thread?.seq ?? 0;
      invariant(liveSeq === gate.expectedSeq,
        `stale proposal: observed seq ${gate.expectedSeq}, live ${liveSeq}`);
      // 2. Durable lease: the task fence must still be live and LOCKED to c.
      const task = this.store.db.prepare("SELECT status, fence FROM tasks WHERE run=? AND id=?")
        .get(c.runId, c.task.id) as { status: string; fence: number } | undefined;
      invariant(task?.status === "RUNNING" && task.fence === c.fence,
        "stale task lease: refusing to admit against a fenced-out worker");
      // 3. Capability grant: a scoped effect needs a live grant.
      if (req.scopeId !== undefined)
        invariant(gate.grants.has(req.scopeId), `capability not granted: ${req.scopeId}`);
      // 4. Budget: never admit work the objective cannot pay for.
      invariant(gate.remainingBudget >= 1, "objective effect budget exhausted");

      // Idempotency: is this logical effect already known?
      const existing = this.row(req.effectKey);
      if (existing) {
        invariant(existing.payload_hash === req.payloadHash,
          "effect key reused with a different payload");
        if (existing.status === "committed")
          return { decision: "replay", admissionId: existing.admission_id, resultHash: existing.result_hash };
        if (existing.status === "failed")
          return { decision: "replay", admissionId: existing.admission_id, resultHash: null };
        if (existing.status === "dispatched")
          return { decision: "reconcile", admissionId: existing.admission_id };
        // status === "intent": crashed before send; the same key may safely
        // (re)dispatch under the same admission id.
        return { decision: "admit", admissionId: existing.admission_id };
      }
      const admissionId = randomUUID();
      const now = Date.now();
      this.store.db.prepare(`INSERT INTO agent_effect_outbox
        (effect_key,run,task,kind,payload_hash,scope_id,status,admission_id,result_hash,failure,created,updated)
        VALUES(?,?,?,?,?,?,'intent',?,NULL,NULL,?,?)`)
        .run(req.effectKey, c.runId, c.task.id, req.kind, req.payloadHash,
          req.scopeId ?? null, admissionId, now, now);
      // Charge the logical effect against the durable budget ledger exactly once.
      this.store.db.prepare(`INSERT INTO agent_budget_ledger(run,task,kind,spent) VALUES(?,?,?,1)
        ON CONFLICT(run,task,kind) DO UPDATE SET spent=spent+1`).run(c.runId, c.task.id, req.kind);
      this.store.changed();
      return { decision: "admit", admissionId };
    });
  }

  /** Record that the admitted effect left the local boundary (the point after
   * which a crash yields an *ambiguous* send that must reconcile, not retry). */
  markDispatched(effectKey: string): void {
    this.store.transaction(() => {
      const row = this.row(effectKey);
      invariant(row && row.status === "intent", "dispatched effect must follow an intent");
      this.store.db.prepare("UPDATE agent_effect_outbox SET status='dispatched', updated=? WHERE effect_key=?")
        .run(Date.now(), effectKey);
      this.store.changed();
    });
  }

  /** Record an accepted effect and its receipt; one admission per logical
   * effect thereafter (further begins return `replay`). */
  commit(effectKey: string, resultHash: string): void {
    invariant(/^sha256:[0-9a-f]{64}$/.test(resultHash), "effect result must be a content digest");
    this.store.transaction(() => {
      const row = this.row(effectKey);
      invariant(row && row.status !== "committed", "effect already committed");
      this.store.db.prepare(
        "UPDATE agent_effect_outbox SET status='committed', result_hash=?, updated=? WHERE effect_key=?")
        .run(resultHash, Date.now(), effectKey);
      this.store.changed();
    });
  }

  /** Record a terminal failure (never retried under the same key). */
  fail(effectKey: string, reason: string): void {
    this.store.transaction(() => {
      const row = this.row(effectKey);
      invariant(row && row.status !== "committed", "cannot fail a committed effect");
      this.store.db.prepare(
        "UPDATE agent_effect_outbox SET status='failed', failure=?, updated=? WHERE effect_key=?")
        .run(reason.slice(0, 2048), Date.now(), effectKey);
      this.store.changed();
    });
  }

  /**
   * Reconcile an ambiguous send by its original effect key. The caller supplies
   * what the remote side actually did; the kernel records it so a subsequent
   * `begin` returns `replay` (done) or a fresh `admit` (never sent).
   */
  reconcile(effectKey: string, observed: { status: "committed" | "failed"; resultHash?: string; failure?: string }): void {
    this.store.transaction(() => {
      const row = this.row(effectKey);
      invariant(row && row.status === "dispatched", "reconcile requires an ambiguous (dispatched) effect");
      if (observed.status === "committed") {
        invariant(observed.resultHash !== undefined && /^sha256:[0-9a-f]{64}$/.test(observed.resultHash),
          "reconciled effect needs a result digest");
        this.store.db.prepare(
          "UPDATE agent_effect_outbox SET status='committed', result_hash=?, updated=? WHERE effect_key=?")
          .run(observed.resultHash, Date.now(), effectKey);
      } else {
        this.store.db.prepare(
          "UPDATE agent_effect_outbox SET status='failed', failure=?, updated=? WHERE effect_key=?")
          .run((observed.failure ?? "reconciled failed").slice(0, 2048), Date.now(), effectKey);
      }
      this.store.changed();
    });
  }

  /** Read a committed outbox row, if any. */
  outbox(effectKey: string): OutboxEntry | null {
    const r = this.row(effectKey);
    if (!r) return null;
    return {
      effectKey: r.effect_key, runId: r.run, taskId: r.task, kind: r.kind, payloadHash: r.payload_hash,
      status: r.status as EffectStatus, admissionId: r.admission_id,
      resultHash: r.result_hash, failure: r.failure,
    };
  }

  /** Durable budget spent for a kind (defaults to logical effect count). */
  spent(run: string, task: string, kind: string): number {
    const r = this.store.db.prepare("SELECT spent FROM agent_budget_ledger WHERE run=? AND task=? AND kind=?")
      .get(run, task, kind) as { spent: number } | undefined;
    return r?.spent ?? 0;
  }

  /** Reserve `amount` budget up front (e.g. a batch) before dispatching it.
   * Throws if the objective cannot afford it. */
  reserve(c: Capsule, kind: string, amount: number, cap: number): void {
    invariant(Number.isSafeInteger(amount) && amount >= 0, "invalid reservation amount");
    this.store.transaction(() => {
      const used = (this.store.db.prepare("SELECT spent FROM agent_budget_ledger WHERE run=? AND task=? AND kind=?")
        .get(c.runId, c.task.id, kind) as { spent: number } | undefined)?.spent ?? 0;
      invariant(used + amount <= cap, "objective budget exhausted");
      this.store.db.prepare(`INSERT INTO agent_budget_ledger(run,task,kind,spent) VALUES(?,?,?,?)
        ON CONFLICT(run,task,kind) DO UPDATE SET spent=spent+?`).run(c.runId, c.task.id, kind, amount, amount);
      this.store.changed();
    });
  }

  private row(effectKey: string): OutboxRow | undefined {
    return this.store.db.prepare("SELECT * FROM agent_effect_outbox WHERE effect_key=?")
      .get(effectKey) as OutboxRow | undefined;
  }
}

interface OutboxRow {
  effect_key: string; run: string; task: string; kind: string; payload_hash: string;
  scope_id: string | null; status: string; admission_id: string; result_hash: string | null;
  failure: string | null; created: number; updated: number;
}

/** Derive a stable logical effect key from a capsule + logical id + payload.
 * The key is stable across crashes (so a retry reconciles) but distinct for a
 * genuinely different effect. */
export function effectKeyFor(c: Capsule, logicalId: string, payload: Json): string {
  return digest({ run: c.runId, task: c.task.id, logicalId, payload }).slice(0, 64);
}

/** Lightweight binding check usable at the wire boundary: a fence patch from a
 * proposal must match the live durable fence bytes. */
export function fenceMatches(committed: Fence, proposal: Fence): boolean {
  return canonical(encodeFence(committed)) === canonical(encodeFence(proposal));
}
