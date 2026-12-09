/**
 * Regression: EnvWorker must reset its partial line buffer when a worker child
 * exits. If a worker dies WHILE a partial JSON line sits in the buffer (no
 * newline yet — e.g. SIGKILL from the idle-dispose grace period, or a crash
 * during boot), the stale fragment is prefixed onto the REPLACEMENT worker's
 * first full response; the parse loop consumes-and-drops that corrupted line,
 * so that exec (and every later exec on the same replacement worker) never
 * answers → stdio hardcap timeout → circuit breaker re-trips on every probe →
 * the CDP fast path stays dead for the env until the MCP server restarts, and
 * every call silently degrades to the ~27s serialized shell.
 *
 * Reproduced offline: HX_NODE points at a tiny "fake node" wrapper which runs a
 * fake worker script (also driven by the same env override) instead of the real
 * kernel-worker.cjs. The fake worker's FIRST spawn writes a partial line and
 * exits (crash); subsequent spawns answer exec properly. With the fix, the
 * second exec answers promptly; without it, the response is eaten and the exec
 * only resolves after the 2s+45s hardcap (test times out → red).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { KernelWorkerPool } from "../../adapters/huanxin/kernel-worker-client.ts";

const here = dirname(fileURLToPath(import.meta.url));

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

test("kernel worker client: partial-line buffer is reset across worker restarts", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-worker-restart-"));
  const counter = join(dir, "spawn-count");
  const fakeNode = join(dir, "fake-node");
  const fakeWorker = join(dir, "fake-worker.cjs");
  writeFileSync(counter, "0");

  // Fake node binary: when HX_FAKE_WORKER is set, run the fake worker instead
  // of the real kernel-worker.cjs that EnvWorker actually points at.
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
const spawnN = old + 1;
if (spawnN === 1) {
  // First spawn: write a partial JSON fragment (no newline), linger so the
  // parent's stdout data handler receives it into EnvWorker's buffer, then
  // crash. This leaves the stale partial sitting in buf.
  process.stdout.write('{"id":1,"ok":true,');
  setTimeout(() => process.exit(0), 50);
  return;
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.op === 'drop') { process.exit(0); return; }
  if (msg.op === 'exec') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ id: msg.id, ok: true, output: 'alive', result: '0' }) + '\\n');
    }, 30);
  }
});
rl.on('close', () => process.exit(0));
`,
  );
  chmodSync(fakeWorker, 0o755);

  try {
    // Point resolveNode() at the fake node (HX_NODE is read first), and tell
    // the fake node/worker where the fake worker script + spawn counter live.
    // KernelWorkerPool passes ...process.env through to every child, so these
    // reach the spawned processes.
    process.env.HX_NODE = fakeNode;
    process.env.HX_FAKE_WORKER = fakeWorker;
    process.env.HX_FAKE_COUNTER = counter;
    const pool = new KernelWorkerPool({ idleMs: 600_000, cooldownMs: 5 });
    try {
      // Request 1: the (spawn 1) worker dies mid-line before answering → the
      // exit handler resolves it; the pool trips the breaker.
      const r1 = await pool.exec(
        { name: "ASI1", envId: "dl-x", port: 20646, cdpPort: 9224 },
        "1+1",
        1_000,
      );
      assert.equal(r1.ok, false, `crash must fail request 1 fast (got ${JSON.stringify(r1)})`);
      assert.ok(
        /worker exited|EPIPE|broken pipe/i.test(r1.error ?? r1.err ?? ""),
        `request 1 must fail with a crash reason (got ${JSON.stringify(r1)})`,
      );

      // Let the breaker cooldown lapse, then exec again. The replacement worker
      // (spawn 2) answers within ~30ms. Before the fix, its response is eaten by
      // the stale partial fragment and the exec only resolves after the full
      // 2s+45s stdio hardcap → assert.ok timeout → red.
      await sleep(30);
      const t0 = Date.now();
      const r2 = await pool.exec(
        { name: "ASI1", envId: "dl-x", port: 20646, cdpPort: 9224 },
        "2+2",
        2_000,
      );
      const elapsed = Date.now() - t0;
      assert.equal(r2.ok, true, `replacement worker must answer (got ${JSON.stringify(r2)})`);
      assert.equal(r2.output, "alive");
      assert.ok(elapsed < 5_000, `replacement worker must answer fast, took ${elapsed}ms (stale buffer ate its response?)`);
    } finally {
      pool.shutdownAll();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
