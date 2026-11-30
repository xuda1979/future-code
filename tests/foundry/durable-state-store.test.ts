import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateStore } from "../../src/harness/foundry/swarm/durable/stateStore.ts";

test("put/get/prefix: latest write wins, reads are O(key)", () => {
  const dir = mkdtempSync(join(tmpdir(), "state-store-"));
  try {
    const store = new StateStore(dir, "status");
    store.put("worker.gpu1.state", "running");
    store.put("worker.gpu1.epoch", 3);
    store.put("worker.gpu2.state", "idle");
    store.put("worker.gpu1.state", "done");
    assert.equal(store.get("worker.gpu1.state"), "done");
    assert.equal(store.get("worker.gpu1.epoch"), 3);
    assert.equal(store.get("worker.gpu2.state"), "idle");
    assert.equal(store.get("nope"), undefined);
    assert.equal(store.size(), 3);
    const gpu1 = store.prefix("worker.gpu1.");
    assert.deepEqual(gpu1.map(r => r.key).sort(), ["worker.gpu1.epoch", "worker.gpu1.state"]);
    assert.equal(gpu1.find(r => r.key === "worker.gpu1.state")!.value, "done");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("state survives restart: a fresh instance reads the same latest values", () => {
  const dir = mkdtempSync(join(tmpdir(), "state-store-"));
  try {
    const first = new StateStore(dir, "status");
    first.put("a", { v: 1 });
    first.put("a", { v: 2 });
    first.put("b", "x");
    const second = new StateStore(dir, "status");
    // JSON.parse returns null-prototype objects on node 22; compare canonically.
    assert.equal(JSON.stringify(second.get("a")), JSON.stringify({ v: 2 }));
    assert.equal(second.get("b"), "x");
    assert.equal(second.size(), 2);
    // And can keep writing with a monotonic seq.
    second.put("c", true);
    const third = new StateStore(dir, "status");
    assert.equal(third.get("c"), true);
    assert.equal(JSON.stringify(third.get("a")), JSON.stringify({ v: 2 }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("torn write (crash mid-append) is detected and discarded, not parsed", () => {
  const dir = mkdtempSync(join(tmpdir(), "state-store-"));
  try {
    const store = new StateStore(dir, "status");
    store.put("good", 1);
    store.put("good2", 2);
    // Simulate a crash: append a partial line without the trailing newline.
    appendFileSync(join(dir, "status.log"), `{"key":"torn","value":`);
    const reloaded = new StateStore(dir, "status");
    assert.equal(reloaded.get("good"), 1);
    assert.equal(reloaded.get("good2"), 2);
    assert.equal(reloaded.get("torn"), undefined);
    // The healed log ends with a newline and reloads clean.
    const healed = new StateStore(dir, "status");
    healed.put("after", "ok");
    const final = new StateStore(dir, "status");
    assert.equal(final.get("after"), "ok");
    assert.equal(final.get("good"), 1);
    assert.ok(readFileSync(join(dir, "status.log"), "utf8").endsWith("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compaction rewrites to latest-per-key and preserves semantics", () => {
  const dir = mkdtempSync(join(tmpdir(), "state-store-"));
  try {
    const store = new StateStore(dir, "status");
    for (let i = 0; i < 500; i++) store.put(`k${i % 50}`, i);
    // 500 appends over 50 keys: log has 500 lines, index has 50.
    assert.equal(store.size(), 50);
    store.compact();
    const raw = readFileSync(join(dir, "status.log"), "utf8").trim().split("\n");
    assert.equal(raw.length, 50);
    const reloaded = new StateStore(dir, "status");
    assert.equal(reloaded.size(), 50);
    assert.equal(reloaded.get("k10"), 460);
    assert.equal(reloaded.get("k49"), 499);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("record bound, key validation, and store name validation are enforced", () => {
  const dir = mkdtempSync(join(tmpdir(), "state-store-"));
  try {
    const store = new StateStore(dir, "status");
    assert.throws(() => store.put("", 1), /invalid state key/);
    assert.throws(() => store.put("bad\nkey", 1), /invalid state key/);
    assert.throws(() => store.put("x".repeat(257), 1), /invalid state key/);
    assert.throws(() => new StateStore(dir, "../evil"), /invalid store name/);
    assert.throws(() => new StateStore(dir, "a b"), /invalid store name/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
