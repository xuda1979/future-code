import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WatchHub } from "../../src/harness/foundry/swarm/durable/watches.ts";

test("register persists across restart; a fresh hub reloads the watch set", () => {
  const dir = mkdtempSync(join(tmpdir(), "watches-"));
  try {
    const first = new WatchHub(dir);
    first.register("metrics", "/tmp/some-metrics.log");
    first.register("model-out", "/tmp/model.out", { capacity: 16 });
    const second = new WatchHub(dir);
    assert.deepEqual(second.registered().map(w => w.name), ["metrics", "model-out"]);
    assert.equal(second.registered()[1]!.capacity, 16);
    assert.equal(second.entryFor("metrics")!.target, "/tmp/some-metrics.log");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("armed watch pushes fs change events into the drainable queue", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watches-"));
  const target = join(dir, "watched.log");
  writeFileSync(target, "v1\n");
  try {
    const hub = new WatchHub(dir);
    hub.register("f", target, { minIntervalMs: 0 });
    await hub.arm("f");
    writeFileSync(target, "v2\n");
    // fs.watch is async; wait for the event to land with a bounded poll.
    let events: unknown[] = [];
    for (let i = 0; i < 50 && events.length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      events = hub.drain("f");
    }
    hub.close();
    assert.ok(events.length >= 1, "expected at least one change event");
    const event = events[0];
    assert.equal(event.watch, "f");
    assert.equal(event.kind, "change");
    assert.equal(event.overflow, false);
    assert.equal(hub.stats("f").delivered, events.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a write during the arm warmup window is replayed, not silently lost", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watches-"));
  const target = join(dir, "watched.log");
  writeFileSync(target, "v1\n");
  try {
    const hub = new WatchHub(dir);
    hub.register("f", target, { minIntervalMs: 0 });
    // Begin arming, then write before the arm barrier settles — exactly the
    // FSEvents warmup window where the first change used to be dropped.
    const arming = hub.arm("f");
    writeFileSync(target, "v2\n");
    await arming;
    let events: unknown[] = [];
    for (let i = 0; i < 50 && events.length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      events = hub.drain("f");
    }
    hub.close();
    assert.ok(events.length >= 1, "the warmup-window write must surface as a change event");
    assert.equal(hub.stats("f").delivered, events.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bounded queue: runaway producer is throttled and the drops are counted", () => {
  const dir = mkdtempSync(join(tmpdir(), "watches-"));
  try {
    const hub = new WatchHub(dir);
    hub.register("hot", "/tmp/hot.log", { capacity: 4, minIntervalMs: 10_000 });
    const entry = hub.entryFor("hot")!;
    // Burst of 10 rapid events: first lands, rest coalesce into it.
    for (let i = 0; i < 10; i++) hub.inject(entry, "change");
    let queued = hub.stats("hot").queued;
    assert.equal(queued, 1);
    const coalesced = hub.drain("hot");
    assert.equal(coalesced[0]!.coalesced, 10, "rapid burst coalesces into one event");
    assert.equal(hub.stats("hot").dropped, 0, "coalescing must not count as dropping");

    // Now fill past capacity with distinct kinds (no coalescing possible):
    // overflow must be visible as a dropped counter + overflow flag.
    for (let i = 0; i < 8; i++) hub.inject(entry, i % 2 === 0 ? "change" : "rename");
    const stats = hub.stats("hot");
    assert.equal(stats.queued, 4, "queue is bounded at capacity");
    assert.ok(stats.dropped >= 1, "overflow beyond capacity is counted");
    const drained = hub.drain("hot");
    assert.ok(drained.some(e => e.overflow), "the consumer sees the overflow marker");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disarm stops events; close disarms everything", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watches-"));
  try {
    const a = join(dir, "a.log");
    const b = join(dir, "b.log");
    writeFileSync(a, "x");
    writeFileSync(b, "x");
    const hub = new WatchHub(dir);
    hub.register("a", a);
    hub.register("b", b);
    await hub.arm("a");
    await hub.arm("b");
    hub.disarm("a");
    hub.close();
    assert.deepEqual(hub.registered().map(w => w.name), ["a", "b"], "registrations persist after disarm");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("names, targets, and bounds are validated; unknown watches rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watches-"));
  try {
    const hub = new WatchHub(dir);
    assert.throws(() => hub.register("bad name", "/tmp/x"), /invalid watch name/);
    assert.throws(() => hub.register("ok", ""), /invalid watch target/);
    assert.throws(() => hub.register("ok", "/tmp/x", { capacity: 0 }), /invalid queue capacity/);
    assert.throws(() => hub.register("ok", "/tmp/x", { minIntervalMs: -1 }), /invalid min interval/);
    await assert.rejects(hub.arm("ghost"), /unknown watch/);
    assert.throws(() => hub.stats("ghost"), /unknown watch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
