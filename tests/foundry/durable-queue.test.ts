import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskQueue } from "../../src/harness/foundry/swarm/durable/queue.ts";

test("add, claim, complete: lifecycle with ownership enforced", () => {
  const dir = mkdtempSync(join(tmpdir(), "queue-"));
  try {
    const queue = new TaskQueue(dir, "bugs");
    queue.add("b1", "fix exec queue wedge");
    queue.add("b2", "fix env dump truncation");
    const first = queue.claim("manager-1");
    assert.equal(first.claimed!.id, "b1");
    assert.equal(first.claimed!.owner, "manager-1");
    assert.equal(first.claimed!.status, "claimed");
    // Only the owner may complete.
    assert.throws(() => queue.complete("b1", "manager-2"), /only the claiming owner/);
    const done = queue.complete("b1", "manager-1");
    assert.equal(done.status, "done");
    // Next claim gets the next pending task.
    const second = queue.claim("manager-2");
    assert.equal(second.claimed!.id, "b2");
    // Empty queue reports empty.
    queue.complete("b2", "manager-2");
    assert.deepEqual(queue.claim("manager-3"), { claimed: null, reason: "empty" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("queue survives restart with identical pending set and order", () => {
  const dir = mkdtempSync(join(tmpdir(), "queue-"));
  try {
    const first = new TaskQueue(dir, "bugs");
    for (let i = 0; i < 5; i++) first.add(`b${i}`, `task ${i}`);
    first.claim("m");
    const second = new TaskQueue(dir, "bugs");
    assert.deepEqual(second.pending().map(t => t.id), ["b1", "b2", "b3", "b4"]);
    assert.equal(second.get("b0")!.status, "claimed");
    assert.equal(second.get("b0")!.owner, "m");
    // The restarted queue continues claiming from where it left off.
    const next = second.claim("m2");
    assert.equal(next.claimed!.id, "b1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release returns a task to pending and it can be re-claimed", () => {
  const dir = mkdtempSync(join(tmpdir(), "queue-"));
  try {
    const queue = new TaskQueue(dir, "bugs");
    queue.add("b1", "flaky task");
    queue.claim("worker-a");
    const released = queue.release("b1", "worker-a");
    assert.equal(released.status, "pending");
    assert.equal(released.owner, undefined);
    const reclaimed = queue.claim("worker-b");
    assert.equal(reclaimed.claimed!.id, "b1");
    assert.equal(reclaimed.claimed!.owner, "worker-b");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("duplicate adds are idempotent; ids, titles, and queue names validated", () => {
  const dir = mkdtempSync(join(tmpdir(), "queue-"));
  try {
    const queue = new TaskQueue(dir, "bugs");
    const t1 = queue.add("b1", "first");
    const t2 = queue.add("b1", "different title");
    assert.equal(t2.title, "first", "re-add returns the existing task");
    assert.equal(queue.count(), 1);
    assert.throws(() => queue.add("", "x"), /invalid task id/);
    assert.throws(() => queue.add("bad\nid", "x"), /invalid task id/);
    assert.throws(() => queue.add("ok", ""), /invalid task title/);
    assert.throws(() => queue.add("ok", "x".repeat(2049)), /invalid task title/);
    assert.throws(() => new TaskQueue(dir, "bad name"), /invalid queue name/);
    assert.throws(() => queue.claim(""), /invalid owner/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claim order is oldest-first and status filters are correct", () => {
  const dir = mkdtempSync(join(tmpdir(), "queue-"));
  try {
    const queue = new TaskQueue(dir, "bugs");
    // createdAt has millisecond resolution; use distinct timestamps.
    for (let i = 0; i < 4; i++) {
      queue.add(`t${i}`, `task ${i}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
    const order = queue.pending().map(t => t.id);
    assert.deepEqual(order, ["t0", "t1", "t2", "t3"]);
    queue.claim("m");
    assert.deepEqual(queue.list("claimed").map(t => t.id), ["t0"]);
    assert.equal(queue.list("pending").length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
