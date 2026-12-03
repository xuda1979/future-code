/**
 * v4.4 §4.1 single-owner durable group-commit writer (Erratum C).
 *
 * One writer per canonical Store root. It drains the ready-mutation queue up to
 * a cap (16 by default) with no artificial batch-fill sleep, then applies every
 * item inside ONE `BEGIN IMMEDIATE` under ONE `SAVEPOINT` per item, and
 * publishes acknowledgements/outbox entries only AFTER the outer `COMMIT`.
 *
 * Two SQLite failure modes are closed deliberately:
 *
 *  - Erratum C (savepoint isolation): an expected logical conflict
 *    (`StaleFence`, `GrantRevoked`, `DuplicateSlotConflict`) is rolled back to
 *    its own savepoint and released, then the writer asserts the outer
 *    transaction is still open (`transactionOpen()`). If any storage error
 *    (`SQLITE_FULL`, `SQLITE_IOERR`, `SQLITE_CORRUPT`, ...) or a lost outer
 *    transaction occurs, the whole batch aborts: zero acks, zero outbox sends,
 *    and the caller runs store recovery before accepting new writes. We never
 *    use `ON CONFLICT ROLLBACK`.
 *
 *  - Erratum C (read cursors starve checkpoints): `readSnapshot` materializes
 *    rows into memory and closes the statement immediately. No SQLite read
 *    cursor is ever held across a network stream or idle wait. `walStats`
 *    exposes frame count/bytes for the WAL growth budget.
 *
 * The writer owns no scheduling and no model call. It persists facts and
 * receipt references; the Store remains authoritative for state.
 */
import { invariant } from "../../kernel.ts";

export interface WriterDb {
  exec(sql: string): void;
  prepare(sql: string): WriterStatement;
}
export interface WriterStatement {
  run(...args: unknown[]): unknown;
  get(...args: unknown[]): Record<string, unknown> | undefined;
  all(...args: unknown[]): Record<string, unknown>[];
}

/** True while the connection is inside an explicit transaction. Works for both
 * node:sqlite (`isTransaction`) and bun:sqlite (`inTransaction`). */
export function transactionOpen(db: WriterDb): boolean {
  const anyDb = db as unknown as { inTransaction?: boolean; isTransaction?: boolean };
  if (typeof anyDb.inTransaction === "boolean") return anyDb.inTransaction;
  if (typeof anyDb.isTransaction === "boolean") return anyDb.isTransaction;
  return false;
}

/** Expected, item-local conflicts: rolled back to the item savepoint and the
 * batch continues. Anything else aborts the batch. */
export abstract class ItemConflict extends Error {
  abstract readonly conflictKind: "stale_fence" | "grant_revoked" | "duplicate_slot";
}
export class StaleFence extends ItemConflict {
  readonly conflictKind = "stale_fence" as const;
}
export class GrantRevoked extends ItemConflict {
  readonly conflictKind = "grant_revoked" as const;
}
export class DuplicateSlotConflict extends ItemConflict {
  readonly conflictKind = "duplicate_slot" as const;
}

export interface BatchItem<T> {
  /** Stable identity used for crash recovery and idempotency lookups. */
  key: string;
  /** Apply the mutation inside the item savepoint. Throw ItemConflict for an
   * expected logical conflict; throw anything else to abort the batch. */
  apply(db: WriterDb): T;
  /** Runs only after the outer COMMIT succeeds. Never call I/O inside apply. */
  onCommit?: (result: T) => void;
  /** Runs (with the aborted batch) if the outer transaction did not commit. */
  onAbort?: (error: unknown) => void;
}

export interface BatchOutcome<T> {
  status: "committed" | "aborted";
  /** Per-item committed results, in drain order, for committed items only. */
  committed: { key: string; value: T }[];
  /** Expected conflicts isolated to their own savepoint. */
  conflicts: { key: string; kind: ItemConflict["conflictKind"] }[];
  /** Present when the batch aborted; the caller must run store recovery. */
  error?: unknown;
  /** Items whose outcome is uncertain (abort or crash-before-commit). */
  uncertain: string[];
}

export class InternalBatchError extends Error {}

/** The single-owner group-commit writer. */
export class GroupCommitWriter<T = unknown> {
  readonly db: WriterDb;
  readonly maxBatch: number;
  private readonly queue: BatchItem<T>[] = [];
  private readonly recovery: (error: unknown) => void;
  private draining = false;

  constructor(db: WriterDb, options: { maxBatch?: number; onRecovery?: (error: unknown) => void } = {}) {
    this.db = db;
    this.maxBatch = options.maxBatch ?? 16;
    invariant(Number.isSafeInteger(this.maxBatch) && this.maxBatch >= 1 && this.maxBatch <= 256, "invalid batch cap");
    this.recovery = options.onRecovery ?? (() => {});
  }

  /** Replace the ready set (the caller supplies ready items in priority order,
   * already drained from upstream queues). Bounded admission: the caller is
   * responsible for leaving capacity for receipts/grants/reconcile items. */
  enqueue(items: BatchItem<T>[]): void {
    const seen = new Set(this.queue.map(i => i.key));
    for (const item of items) {
      invariant(typeof item.key === "string" && item.key.length > 0, "batch item needs a key");
      invariant(!seen.has(item.key), `duplicate batch key ${item.key}`);
      seen.add(item.key);
      this.queue.push(item);
    }
  }

  pending(): number { return this.queue.length; }

  /** Drain up to `maxBatch` items and commit them atomically. Reentrant calls
   * (a mutation that triggers another commit) are rejected rather than nested. */
  flush(): BatchOutcome<T> {
    invariant(!this.draining, "group-commit writer is not reentrant");
    this.draining = true;
    const batch = this.queue.splice(0, this.maxBatch);
    try { return batch.length === 0 ? { status: "committed", committed: [], conflicts: [], uncertain: [] } : this.applyBatch(batch); }
    finally { this.draining = false; }
  }

  private applyBatch(batch: BatchItem<T>[]): BatchOutcome<T> {
    const committed: { key: string; value: T }[] = [];
    const conflicts: BatchOutcome<T>["conflicts"] = [];
    const results = new Map<string, T>();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      batch.forEach((item, index) => {
        const savepoint = `item_${index}`;
        this.db.exec(`SAVEPOINT ${savepoint}`);
        try {
          const value = item.apply(this.db);
          this.db.exec(`RELEASE ${savepoint}`);
          committed.push({ key: item.key, value });
          results.set(item.key, value);
        } catch (error) {
          if (error instanceof ItemConflict) {
            this.db.exec(`ROLLBACK TO ${savepoint}`);
            this.db.exec(`RELEASE ${savepoint}`);
            // Erratum C: the outer transaction MUST still be open; if a
            // conflict path silently aborted it we cannot trust the batch.
            if (!transactionOpen(this.db))
              throw new InternalBatchError("outer transaction closed during item savepoint rollback");
            conflicts.push({ key: item.key, kind: error.conflictKind });
          } else {
            throw error; // storage/unknown fault: abort the whole batch
          }
        }
      });

      this.db.exec("COMMIT");
      if (transactionOpen(this.db)) throw new InternalBatchError("transaction still open after COMMIT");
    } catch (error) {
      // Best-effort rollback; then abort with zero acks and zero outbox sends.
      try { if (transactionOpen(this.db)) this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      // Re-queue the whole batch in drain order so recovery can re-apply it.
      this.queue.unshift(...batch);
      for (const item of batch) item.onAbort?.(error);
      this.recovery(error);
      return { status: "aborted", committed: [], conflicts: [], error, uncertain: batch.map(i => i.key) };
    }

    // Erratum C: acks and outbox entries are released only after COMMIT.
    for (const item of batch) {
      if (!results.has(item.key)) continue; // isolated conflict: nothing to publish
      try { item.onCommit?.(results.get(item.key)!); }
      catch { /* post-commit publish failure does not un-commit the row */ }
    }
    return { status: "committed", committed, conflicts, uncertain: [] };
  }
}

/** Bounded, snapshot-materialized read. Rows are fully copied and the statement
 * is closed before return, so an `events.after` cursor never holds an open read
 * transaction across a network stream or idle wait. */
export function readSnapshot<R extends Record<string, unknown>>(
  db: WriterDb, sql: string, params: unknown[] = [], limit = 1000,
): R[] {
  invariant(Number.isSafeInteger(limit) && limit > 0 && limit <= 10_000, "invalid snapshot limit");
  const rows = db.prepare(sql).all(...params) as R[];
  return rows.length > limit ? rows.slice(0, limit) : rows;
}

/** `events.after`-style page: materialize and close, never a live cursor. */
export function eventsAfter<R extends Record<string, unknown>>(
  db: WriterDb, table: string, afterSeq: number, limit = 100,
): R[] {
  invariant(/^[A-Za-z_][A-Za-z0-9_]*$/.test(table), "invalid table name");
  invariant(Number.isSafeInteger(afterSeq) && afterSeq >= 0, "invalid after cursor");
  invariant(Number.isSafeInteger(limit) && limit > 0 && limit <= 1000, "invalid event page limit");
  return readSnapshot<R>(db, `SELECT * FROM ${table} WHERE seq > ? ORDER BY seq LIMIT ?`, [afterSeq, limit], limit);
}

export interface WalStats { frames: number; pageSize: number; bytes: number; checkpointed: boolean }
/** WAL growth telemetry after a passive checkpoint (erratum C budget). */
export function walStats(db: WriterDb): WalStats {
  const frames = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() ?? {};
  const log = Number((frames as any).log ?? (frames as any).wal_log ?? 0);
  const pageSize = Number((db.prepare("PRAGMA page_size").get() as any)?.page_size ?? 4096);
  const checkpointed = Number((frames as any).checkpointed ?? 0) === log;
  return { frames: log, pageSize, bytes: log * pageSize, checkpointed };
}
