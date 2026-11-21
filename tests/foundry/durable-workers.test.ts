import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkerRegistry, DEFAULT_STALE_MS } from "../../src/harness/foundry/swarm/durable/workers.ts";
import { StateStore } from "../../src/harness/foundry/swarm/durable/stateStore.ts";

test("register, heartbeat, finish: full lifecycle is recorded and queryable", () => {
  const dir = mkdtempSync(join(tmpdir(), "workers-"));
  try {
    const registry = new WorkerRegistry(dir);
    const worker = registry.register("gpu-prover", "local prover before NPU runs");
    assert.equal(worker.status, "starting");
    assert.ok(worker.startedAt);
    const beat = registry.heartbeat("gpu-prover");
    assert.equal(beat.status, "running");
    assert.ok(Date.parse(beat.heartbeatAt) >= Date.parse(worker.heartbeatAt));
    const done = registry.finish("gpu-prover", "stopped");
    assert.equal(done.status, "stopped");
    assert.equal(registry.get("gpu-prover")!.status, "stopped");
    assert.equal(registry.active().length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registry survives restart: a fresh instance reloads the whole fleet", () => {
  const dir = mkdtempSync(join(tmpdir(), "workers-"));
  try {
    const first = new WorkerRegistry(dir);
    first.register("a", "alpha");
    first.register("b", "beta");
    first.heartbeat("a");
    first.finish("b", "failed");
    const second = new WorkerRegistry(dir);
    assert.deepEqual(second.list().map(w => w.name), ["a", "b"]);
    assert.equal(second.get("a")!.status, "running");
    assert.equal(second.get("b")!.status, "failed");
    // Re-registration preserves startedAt and refreshes the heartbeat.
    const reReg = second.register("a", "alpha-prime");
    assert.equal(reReg.startedAt, first.get("a")!.startedAt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("health: stale workers are flagged within the staleness window", () => {
  const dir = mkdtempSync(join(tmpdir(), "workers-"));
  try {
    const registry = new WorkerRegistry(dir, 1000);
    registry.register("fresh", "recent");
    registry.register("old", "went quiet");
    // Simulate "old" going quiet 5 minutes ago: write through a direct store
    // handle, then reload the registry as a restarted supervisor would.
    const store = new StateStore(dir, "workers");
    const old = store.get("worker.old") as { heartbeatAt: string };
    store.put("worker.old", { ...old, heartbeatAt: new Date(Date.now() - 300_000).toISOString() });
    const reloaded = new WorkerRegistry(dir, 1000);
    const health = reloaded.health();
    const oldHealth = health.find(h => h.worker.name === "old")!;
    const freshHealth = health.find(h => h.worker.name === "fresh")!;
    assert.equal(oldHealth.stale, true);
    assert.ok(oldHealth.ageMs > 300_000 - 1000);
    assert.equal(freshHealth.stale, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tail: last bytes of a worker output file are retrievable for display", () => {
  const dir = mkdtempSync(join(tmpdir(), "workers-"));
  const out = join(dir, "prover.log");
  try {
    writeFileSync(out, "line1\nline2\nline3\nlast-line\n");
    const registry = new WorkerRegistry(dir);
    registry.register("prover", "prover", { outputPath: out });
    const tail = registry.tail("prover")!;
    assert.ok(tail.endsWith("last-line\n"));
    assert.ok(tail.length <= 4096 + 64);
    // Growing the file grows the tail window.
    appendFileSync(out, "x".repeat(5000) + "\n");
    const grown = registry.tail("prover")!;
    assert.ok(grown.startsWith("x"));
    assert.ok(grown.length <= 4096 + 64);
    assert.throws(() => registry.tail("nope"), /unknown worker/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worker names and purpose are validated; unknown workers are rejected", () => {
  const dir = mkdtempSync(join(tmpdir(), "workers-"));
  try {
    const registry = new WorkerRegistry(dir);
    assert.throws(() => registry.register("bad name", "x"), /invalid worker name/);
    assert.throws(() => registry.register("../evil", "x"), /invalid worker name/);
    assert.throws(() => registry.register("ok", ""), /invalid worker purpose/);
    assert.throws(() => registry.heartbeat("ghost"), /unknown worker/);
    assert.throws(() => registry.finish("ghost", "stopped"), /unknown worker/);
    assert.throws(() => new WorkerRegistry(dir, 0), /invalid staleness window/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
