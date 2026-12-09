/**
 * Regression: a WEDGED kernel worker (child that stops answering entirely) must
 * be killed + replaced by the client, and the worker itself must bound its CDP
 * boot so a stuck bootstrap can never wedge the process forever.
 *
 * Two distinct wedge classes; both previously left the env's CDP fast path dead
 * until the MCP server restarted (hours/days of silent ~27s shell degradation):
 *
 * 1. Worker is ALIVE but never responds (blocked event loop / dead JS). A
 *    healthy worker always answers by min(in-page T, wrapMs T+15s), so a stdio
 *    hardCap (T+45s) firing means the child is genuinely wedged. The client
 *    must SIGKILL it, release the handle and fail sister requests — otherwise
 *    the next probe reuses the same 'alive-looking' child (exitCode === null)
 *    and re-burns a full hardCap, the breaker re-trips on every probe, and
 *    armIdle() never fires under a poller → dead until restart.
 *
 * 2. Worker is stuck in a CDP boot (hung page.evaluate / newPage on a
 *    long-lived Chrome). kernel-worker.cjs's doExec awaited ensurePage() with
 *    NO timeout; a stuck `booting` promise made EVERY later exec await the same
 *    never-settling promise → the worker never answers again.
 *
 * Reproduced offline: HX_NODE points at a "fake node" wrapper (HX_FAKE_WORKER
 * machinery, same as kernel-worker-client-restart.test.ts) for class 1, and a
 * fake playwright-core (HX_PLAYWRIGHT) whose connectOverCDP never settles runs
 * the REAL kernel-worker.cjs for class 2.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { KernelWorkerPool } from "../../adapters/huanxin/kernel-worker-client.ts";

const here = dirname(fileURLToPath(import.meta.url));
const env = { name: "ASI1", envId: "dl-x", port: 20646, cdpPort: 9224 };

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

test("kernel worker client: a wedged (never-answering) child is killed and released after the stdio hardcap", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-worker-wedge-"));
  const counter = join(dir, "spawn-count");
  const fakeNode = join(dir, "fake-node");
  const fakeWorker = join(dir, "fake-worker.cjs");
  writeFileSync(counter, "0");

  // Fake node binary: run the fake worker script instead of kernel-worker.cjs.
  writeFileSync(
    fakeNode,
    `#!/usr/bin/env node
process.env.HX_FAKE_WORKER && require(process.env.HX_FAKE_WORKER);
`,
  );
  chmodSync(fakeNode, 0o755);

  writeFileSync(
    fakeWorker,
    `const fs = require('fs');
const readline = require('readline');
const counter = process.env.HX_FAKE_COUNTER;
const old = Number(fs.readFileSync(counter, 'utf8'));
fs.writeFileSync(counter, String(old + 1));
if (old + 1 === 1) {
  // First spawn: simulate a WEDGED child — alive, reads stdin, but never
  // answers any request (blocked event loop / dead page). The client's stdio
  // hardCap must detect this, kill us, and spawn a fresh worker afterwards.
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', () => {});
  return;
}
// Second spawn (recovered): answer execs properly.
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.op === 'drop') { process.exit(0); return; }
  if (msg.op === 'exec') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ id: msg.id, ok: true, output: 'recovered', result: '0' }) + '\\n');
    }, 30);
  }
});
rl.on('close', () => process.exit(0));
`,
  );
  chmodSync(fakeWorker, 0o755);

  process.env.HX_NODE = fakeNode;
  process.env.HX_FAKE_WORKER = fakeWorker;
  process.env.HX_FAKE_COUNTER = counter;
  // Shrink the stdio hardcap so the wedge detection is fast in the test; the
  // production default (45s extra) is unchanged.
  process.env.HX_WORKER_HARDCAP_MS = "1500";
  const pool = new KernelWorkerPool({ idleMs: 600_000, cooldownMs: 5 });
  try {
    // Request 1: the wedged child swallows it; it must fail at the hardcap
    // (1s + 1.5s) with worker_timeout, NOT hang for the full 47s.
    const t0 = Date.now();
    const r1 = await pool.exec(env, "1+1", 1_000);
    const el1 = Date.now() - t0;
    assert.equal(r1.ok, false, `wedged exec must fail (got ${JSON.stringify(r1)})`);
    assert.match(r1.err ?? "", /worker_timeout/, `expect worker_timeout (got ${JSON.stringify(r1)})`);
    assert.ok(el1 < 10_000, `wedge must fail at the (reduced) hardcap, took ${el1}ms`);

    // Let the circuit-breaker cooldown lapse, then exec again. The client MUST
    // have killed + released the wedged child, so this spawns a FRESH worker
    // that answers in ~30ms. Before the fix, the same wedged child is reused
    // and this exec stalls another full hardcap → red.
    await sleep(30);
    const t1 = Date.now();
    const r2 = await pool.exec(env, "2+2", 1_000);
    const el2 = Date.now() - t1;
    assert.equal(r2.ok, true, `a fresh worker must answer after the wedge (got ${JSON.stringify(r2)})`);
    assert.equal(r2.output, "recovered");
    assert.ok(el2 < 5_000, `replacement must answer fast, took ${el2}ms (wedged child reused?)`);
    const spawns = Number(readFileSync(counter, "utf8"));
    assert.equal(spawns, 2, `expected exactly one respawn (got ${spawns})`);
  } finally {
    pool.shutdownAll();
    delete process.env.HX_WORKER_HARDCAP_MS;
    delete process.env.HX_NODE;
    delete process.env.HX_FAKE_WORKER;
    delete process.env.HX_FAKE_COUNTER;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("kernel worker: a wedged CDP boot fails after the boot bound instead of hanging forever", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-worker-boot-"));
  const fakePw = join(dir, "fake-playwright-core");
  mkdirSync(fakePw, { recursive: true });
  writeFileSync(join(fakePw, "index.js"), `// connectOverCDP never settles: simulates a wedged CDP bootstrap.
module.exports = { chromium: { connectOverCDP: () => new Promise(() => {}) } };
`);
  process.env.HX_PLAYWRIGHT = fakePw;
  // Shrink the worker's CDP-boot bound so the wedge detection is fast; the
  // production default (30s) is unchanged.
  process.env.HX_WORKER_BOOT_MS = "1500";
  const pool = new KernelWorkerPool({ idleMs: 600_000, cooldownMs: 5 });
  try {
    // Runs the REAL kernel-worker.cjs (HX_NODE unset → resolveNode() → real
    // node) with the fake playwright. doExec awaits ensurePage() with no
    // timeout; the bounded boot must reject around BOOT_MS (30s) with a clear
    // error — a response the parent generated, not the stdio hardcap.
    const t0 = Date.now();
    const r1 = await pool.exec(env, "1+1", 2_000);
    const elapsed = Date.now() - t0;
    assert.equal(r1.ok, false, `stuck boot must fail (got ${JSON.stringify(r1)})`);
    assert.match(
      r1.error ?? "",
      /boot timeout/,
      `expect the worker's own boot-timeout error, got ${JSON.stringify(r1)}`,
    );
    assert.ok(elapsed < 40_000, `boot wedge must fail at the boot bound, took ${elapsed}ms`);
  } finally {
    pool.shutdownAll();
    delete process.env.HX_PLAYWRIGHT;
    rmSync(dir, { recursive: true, force: true });
  }
});
