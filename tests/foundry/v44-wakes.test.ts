/**
 * M1 gap-safe event wake conformance (Erratum D; §5.1/§5.2).
 *
 *  - triggering event committed BEFORE park registration -> ready post-commit;
 *  - triggering event committed AFTER park -> stays parked, then wakes;
 *  - a gapped cursor fires on committedSeq > afterSeq, NOT on afterSeq + 1;
 *  - simultaneous `any` triggers produce exactly one transition;
 *  - restart lookup is O(1) via subject_high_water, no journal scan.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/harness/foundry/store.ts";
import {
  installWakeTables, raiseHighWater, highWater, atomSatisfied, wakeSatisfied,
  parkTask, consumeWake, readyParks, finishPark,
} from "../../src/harness/foundry/swarm/v44/wakes.ts";
import { encodeWakeCondition, decodeCounter, type WakeCondition } from "../../src/harness/foundry/swarm/v44/wire.ts";

async function root(): Promise<{ store: Store; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), "fc-wake-"));
  const store = await Store.open(join(dir, "state"));
  installWakeTables(store.db);
  return { store, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const jobWake = (jobKey: string, afterSeq: number): WakeCondition => ({ kind: "job", jobKey, afterSeq: decodeCounter(String(afterSeq)) });

test("trigger committed BEFORE park -> task is ready immediately after registration", async () => {
  const { store, cleanup } = await root();
  try {
    raiseHighWater(store.db, "job", "j1", decodeCounter("5"));
    const wake = jobWake("j1", 4);
    assert.equal(wakeSatisfied(store.db, wake), true);
    const ready = parkTask(store.db, { parkId: "p1", thread: "t", blockerId: "b1", wake }, 1000, JSON.stringify(encodeWakeCondition(wake)));
    assert.equal(ready, true);
    const row = store.db.prepare("SELECT status FROM parked_tasks WHERE park_id='p1'").get() as any;
    assert.equal(row.status, "ready");
  } finally { cleanup(); }
});

test("trigger committed AFTER park -> parked, then wakes when the high water commits", async () => {
  const { store, cleanup } = await root();
  try {
    const wake = jobWake("j2", 5);
    const ready = parkTask(store.db, { parkId: "p2", thread: "t", blockerId: "b2", wake }, 1000, JSON.stringify(encodeWakeCondition(wake)));
    assert.equal(ready, false);
    assert.equal(atomSatisfied(store.db, wake), false);
    assert.deepEqual(readyParks(store.db, 1100), []);
    // The job commits seq 6 (> afterSeq 5): the parked task becomes ready.
    raiseHighWater(store.db, "job", "j2", decodeCounter("6"));
    assert.deepEqual(readyParks(store.db, 1200), ["p2"]);
    // Second scan is a no-op: registration consumed exactly once.
    assert.deepEqual(readyParks(store.db, 1300), []);
    const row = store.db.prepare("SELECT status FROM parked_tasks WHERE park_id='p2'").get() as any;
    assert.equal(row.status, "ready");
  } finally { cleanup(); }
});

test("gapped cursor fires on committedSeq > afterSeq, never wedges on afterSeq+1", async () => {
  const { store, cleanup } = await root();
  try {
    const wake = jobWake("j3", 10);
    // A gap: the next committed seq is 14, not 11. The old afterSeq+1 check
    // would never fire here.
    raiseHighWater(store.db, "job", "j3", decodeCounter("14"));
    assert.equal(atomSatisfied(store.db, wake), true);
    // Exactly at afterSeq, it must NOT fire (no spurious wake).
    const at = jobWake("j3", 14);
    assert.equal(atomSatisfied(store.db, at), false);
  } finally { cleanup(); }
});

test("simultaneous any-triggers produce exactly one fenced transition", async () => {
  const { store, cleanup } = await root();
  try {
    const wake: WakeCondition = { kind: "any", of: [
      { kind: "job", jobKey: "ja", afterSeq: decodeCounter("0") },
      { kind: "job", jobKey: "jb", afterSeq: decodeCounter("0") },
    ] };
    parkTask(store.db, { parkId: "p3", thread: "t", blockerId: "b3", wake }, 1000, JSON.stringify(encodeWakeCondition(wake)));
    // Both triggers commit "at once".
    raiseHighWater(store.db, "job", "ja", decodeCounter("1"));
    raiseHighWater(store.db, "job", "jb", decodeCounter("1"));
    const first = consumeWake(store.db, "p3", 1100);
    const second = consumeWake(store.db, "p3", 1101);
    const third = readyParks(store.db, 1200);
    assert.equal(first, true);
    assert.equal(second, false, "only one consumer wins");
    assert.deepEqual(third, [], "readyParks does not re-flip a consumed registration");
  } finally { cleanup(); }
});

test("restart lookup uses subject_high_water in O(1), not a journal scan", async () => {
  const { store, cleanup } = await root();
  try {
    for (let i = 1; i <= 50; i++) raiseHighWater(store.db, "job", `j${i}`, decodeCounter(String(i)));
    const probe = store.db.prepare("SELECT last_seq FROM subject_high_water WHERE subject_kind='job' AND subject_id='j50'").get() as any;
    assert.equal(probe.last_seq, 50);
    assert.equal(highWater(store.db, "job", "j50"), 50n);
    // Lowering is a no-op (a lagging observer cannot lower the watermark).
    raiseHighWater(store.db, "job", "j50", decodeCounter("10"));
    assert.equal(highWater(store.db, "job", "j50"), 50n);
  } finally { cleanup(); }
});

test("finishPark marks the registration terminal", async () => {
  const { store, cleanup } = await root();
  try {
    const wake = jobWake("j9", 0);
    parkTask(store.db, { parkId: "p9", thread: "t", blockerId: "b9", wake }, 1000, JSON.stringify(encodeWakeCondition(wake)));
    consumeWake(store.db, "p9", 1100);
    finishPark(store.db, "p9");
    const row = store.db.prepare("SELECT status FROM parked_tasks WHERE park_id='p9'").get() as any;
    assert.equal(row.status, "consumed");
  } finally { cleanup(); }
});
