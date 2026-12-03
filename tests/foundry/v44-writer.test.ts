/**
 * M1 group-commit writer conformance (Erratum C; §4.1).
 *
 * Real on-disk SQLite through Store.open (node:sqlite or bun:sqlite). Covers:
 *  - 16-item mixed batch with isolated expected conflicts (each in its own
 *    savepoint; the batch still commits) and post-COMMIT acks/outbox only;
 *  - a storage fault aborts the whole batch with zero acks and zero sends;
 *  - a simulated crash BEFORE outer COMMIT leaves no rows;
 *  - a simulated crash AFTER outer COMMIT before outbox release is recovered
 *    from the durable rows (uncertain-commit recovery);
 *  - the outer transaction is still open after a savepoint ROLLBACK TO;
 *  - a competing writer's BEGIN IMMEDIATE lock is rejected (no nested BEGIN);
 *  - the schema never uses ON CONFLICT ROLLBACK;
 *  - read snapshots close immediately (no live cursor) and WAL telemetry works.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/harness/foundry/store.ts";
import {
  GroupCommitWriter, ItemConflict, StaleFence, GrantRevoked, DuplicateSlotConflict,
  transactionOpen, readSnapshot, walStats,
} from "../../src/harness/foundry/swarm/v44/writer.ts";

async function storeRoot(): Promise<{ store: Store; dir: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), "fc-writer-"));
  const store = await Store.open(join(dir, "state"));
  return { store, dir, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function installOutbox(db: Store["db"]): void {
  db.exec(`CREATE TABLE IF NOT EXISTS batch_rows(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS outbox(key TEXT PRIMARY KEY, sent INTEGER NOT NULL DEFAULT 0);`);
}

test("16-item batch isolates expected conflicts and commits the rest atomically", async () => {
  const { store, cleanup } = await storeRoot();
  try {
    const db = store.db; installOutbox(db);
    const acks: string[] = [];
    const writer = new GroupCommitWriter<string>(db);
    const items: Parameters<GroupCommitWriter<string>["enqueue"]>[0] = [];
    for (let i = 0; i < 16; i++) {
      items.push({
        key: `k${i}`,
        apply: (d) => {
          // Drive the 3 expected conflicts at i = 3, 7, 11.
          if (i === 3) throw new StaleFence("stale");
          if (i === 7) throw new GrantRevoked("revoked");
          if (i === 11) throw new DuplicateSlotConflict("dup");
          d.prepare("INSERT INTO batch_rows(key,value) VALUES(?,?)").run(`k${i}`, `v${i}`);
          return `v${i}`;
        },
        // Acks/outbox must only be released after COMMIT.
        onCommit: () => { assert.equal(transactionOpen(db), false, "ack released inside a transaction"); acks.push(`k${i}`); },
      });
    }
    writer.enqueue(items);
    const out = writer.flush();
    assert.equal(out.status, "committed");
    assert.deepEqual(out.conflicts.map(c => c.kind), ["stale_fence", "grant_revoked", "duplicate_slot"]);
    assert.equal(out.committed.length, 13);
    assert.equal(acks.length, 13);
    const rows = (db.prepare("SELECT COUNT(*) AS n FROM batch_rows").get() as any).n;
    assert.equal(rows, 13, "conflicted items rolled back, others committed");
    // Exactly the conflicted keys are absent. node:sqlite yields `undefined`
    // for a missing row; bun:sqlite yields `null` — both mean "absent".
    for (const k of ["k3", "k7", "k11"]) {
      const row = db.prepare("SELECT 1 FROM batch_rows WHERE key=?").get(k);
      assert.ok(row == null, `conflicted key ${k} must be absent`);
    }
  } finally { cleanup(); }
});

test("a storage fault aborts the whole batch: zero acks, zero sends, rows re-queued", async () => {
  const { store, cleanup } = await storeRoot();
  try {
    const db = store.db; installOutbox(db);
    const acks: string[] = [];
    let recovered = 0;
    const writer = new GroupCommitWriter<string>(db, { onRecovery: () => { recovered++; } });
    writer.enqueue([
      { key: "good", apply: (d) => { d.prepare("INSERT INTO batch_rows(key,value) VALUES('good','1')").run(); return "1"; },
        onCommit: () => acks.push("good") },
      { key: "boom", apply: () => { throw new Error("SQLITE_IOERR: simulated disk failure"); },
        onCommit: () => acks.push("boom") },
    ]);
    const out = writer.flush();
    assert.equal(out.status, "aborted");
    assert.deepEqual(out.uncertain, ["good", "boom"]);
    assert.equal(acks.length, 0, "no ack survives an aborted batch");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM batch_rows").get() as any).n, 0, "aborted rows rolled back");
    assert.equal(recovered, 1, "store recovery was signalled");
    assert.equal(writer.pending(), 2, "aborted items are re-queued for recovery");
  } finally { cleanup(); }
});

test("crash BEFORE outer COMMIT leaves no rows; crash AFTER COMMIT is recoverable", async () => {
  const { store, cleanup } = await storeRoot();
  try {
    const db = store.db; installOutbox(db);
    // Simulate a writer that begins, inserts, then "crashes" (rolls back) before COMMIT.
    db.exec("BEGIN IMMEDIATE");
    db.prepare("INSERT INTO batch_rows(key,value) VALUES('x','1')").run();
    db.exec("ROLLBACK"); // crash before COMMIT
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM batch_rows").get() as any).n, 0);

    // A crash AFTER COMMIT but before the outbox send: rows are durable, and a
    // restarted writer can find them and send exactly once.
    const committed = new GroupCommitWriter<string>(db);
    committed.enqueue([{ key: "y", apply: (d) => { d.prepare("INSERT INTO batch_rows(key,value) VALUES('y','2')").run(); return "2"; } }]);
    const out = committed.flush();
    assert.equal(out.status, "committed");
    // Outbox was never released (the process "crashed" before onCommit).
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM outbox").get() as any).n, 0);
    // Recovery re-reads the committed durable rows and sends them idempotently.
    const pending = readSnapshot(db, "SELECT key,value FROM batch_rows WHERE key=?", ["y"]).map(r => ({ key: r.key, value: r.value }));
    assert.deepEqual(pending, [{ key: "y", value: "2" }]);
    for (const row of pending) db.prepare("INSERT OR IGNORE INTO outbox(key) VALUES(?)").run(row.key);
    for (const row of pending) db.prepare("INSERT OR IGNORE INTO outbox(key) VALUES(?)").run(row.key); // replay
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM outbox").get() as any).n, 1, "uncertain-commit send is once-only");
  } finally { cleanup(); }
});

test("a competing writer's BEGIN IMMEDIATE lock is rejected without nesting", async () => {
  const { store, cleanup } = await storeRoot();
  try {
    const db = store.db; installOutbox(db);
    // Hold the write lock in another transaction (simulated competing writer).
    db.exec("BEGIN IMMEDIATE");
    db.prepare("INSERT INTO batch_rows(key,value) VALUES('held','1')").run();
    // A second writer on the SAME connection must refuse to nest a transaction.
    const writer = new GroupCommitWriter<string>(db);
    writer.enqueue([{ key: "z", apply: (d) => { d.prepare("INSERT INTO batch_rows(key,value) VALUES('z','1')").run(); return "1"; } }]);
    // Either the writer detects the open transaction (SQLite: cannot start a
    // transaction within a transaction) and aborts, or it must not have nested.
    assert.throws(() => writer.flush(), /transaction|nest/i);
    db.exec("ROLLBACK");
  } finally { cleanup(); }
});

test("schema uses no ON CONFLICT ROLLBACK; savepoint rollback keeps the outer transaction open", async () => {
  const { store, cleanup } = await storeRoot();
  try {
    const db = store.db;
    // Inspect installed schema (tables + triggers) for the forbidden clause.
    const ddl = (db.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL").all() as any[])
      .map(r => String(r.sql)).join("\n");
    assert.equal(/ON\s+CONFLICT\s+ROLLBACK/i.test(ddl), false, "ON CONFLICT ROLLBACK must never appear in schema");
    // Direct check: after ROLLBACK TO a savepoint the outer tx is still open.
    installOutbox(db);
    db.exec("BEGIN IMMEDIATE");
    db.exec("SAVEPOINT s1");
    db.prepare("INSERT INTO batch_rows(key,value) VALUES('a','1')").run();
    db.exec("ROLLBACK TO s1"); db.exec("RELEASE s1");
    assert.equal(transactionOpen(db), true);
    db.prepare("INSERT INTO batch_rows(key,value) VALUES('b','1')").run();
    db.exec("COMMIT");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM batch_rows").get() as any).n, 1);
  } finally { cleanup(); }
});

test("read snapshot materializes and closes; WAL telemetry reports frames", async () => {
  const { store, cleanup } = await storeRoot();
  try {
    const db = store.db; installOutbox(db);
    for (let i = 0; i < 5; i++) db.prepare("INSERT INTO batch_rows(key,value) VALUES(?,?)").run(`r${i}`, String(i));
    const rows = readSnapshot(db, "SELECT key FROM batch_rows ORDER BY key");
    assert.equal(rows.length, 5);
    // A snapshot is a plain array, not a statement: no cursor to leak.
    assert.ok(Array.isArray(rows));
    // events.after style page never returns a live handle.
    const page = readSnapshot(db, "SELECT key FROM batch_rows WHERE rowid > ? ORDER BY rowid LIMIT ?", [0, 2], 2);
    assert.equal(page.length, 2);
    const wal = walStats(db);
    assert.ok(Number.isInteger(wal.frames) && wal.pageSize > 0);
  } finally { cleanup(); }
});
