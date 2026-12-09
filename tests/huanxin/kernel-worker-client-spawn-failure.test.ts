/**
 * Regression: a worker child that FAILS TO SPAWN (binary exists but not
 * executable → EACCES, or ENOMEM/EAGAIN under memory pressure, ENOENT…) must
 * fail its in-flight requests immediately, not stall until the stdio hardcap.
 *
 * Node emits only 'error' then 'close' for a spawn failure — NEVER 'exit'.
 * EnvWorker's cleanup (fail pending, null the child, reset the buffer) lived
 * ONLY in child.on('exit'), with the 'error' handler merely logging. So on a
 * spawn failure the request sat in pending until timeoutMs+45s (47s for a 2s
 * timeout), this.child stayed a dead handle, and every cooldown probe (default
 * 90s) burned another 47s instead of failing in milliseconds.
 *
 * Reproduced offline: HX_NODE points at a file that exists (so resolveNode's
 * existsSync check passes) but is NOT executable — the spawn itself fails with
 * EACCES. Before the fix the exec resolves only after the full 2s+45s hardcap
 * (assertion on elapsed < 5s → red); after the fix it fails fast.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, chmodSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { KernelWorkerPool } from "../../adapters/huanxin/kernel-worker-client.ts";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

test("kernel worker client: spawn failure fails in-flight requests fast", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-worker-spawn-"));
  const nonExecNode = join(dir, "not-executable-node");
  // Exists (resolveNode's HX_NODE check passes) but mode 0644 → the spawn
  // itself fails with EACCES; node emits 'error' + 'close', never 'exit'.
  writeFileSync(nonExecNode, "#!/usr/bin/env node\n");
  chmodSync(nonExecNode, 0o644);

  try {
    process.env.HX_NODE = nonExecNode;
    const pool = new KernelWorkerPool({ idleMs: 600_000, cooldownMs: 5 });
    try {
      const t0 = Date.now();
      const r = await pool.exec(
        { name: "ASI1", envId: "dl-x", port: 20646, cdpPort: 9224 },
        "1+1",
        2_000,
      );
      const elapsed = Date.now() - t0;
      assert.equal(r.ok, false, `spawn failure must not succeed (got ${JSON.stringify(r)})`);
      assert.ok(
        elapsed < 5_000,
        `spawn failure must fail fast, took ${elapsed}ms (hung until the ${2_000 + 45_000}ms hardcap?)`,
      );
      assert.ok(
        /EACCES|spawn|EPERM/i.test(r.error ?? r.err ?? ""),
        `must surface the spawn error (got ${JSON.stringify(r)})`,
      );
    } finally {
      pool.shutdownAll();
    }
  } finally {
    delete process.env.HX_NODE;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("kernel worker client: worker recovers after a spawn failure once the binary becomes usable", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-worker-spawn-recover-"));
  const flakyNode = join(dir, "flaky-node");
  // Wrapper must route to the fake worker when HX_FAKE_WORKER is set (same
  // pattern as the restart test); a bare hashbang would exit immediately.
  writeFileSync(flakyNode, "#!/usr/bin/env node\nprocess.env.HX_FAKE_WORKER && require(process.env.HX_FAKE_WORKER);\n");
  // Start non-executable (EACCES), make executable below to test recovery.
  chmodSync(flakyNode, 0o644);

  try {
    process.env.HX_NODE = flakyNode;
    process.env.HX_FAKE_WORKER = join(dir, "fake-worker.cjs");
    process.env.HX_FAKE_COUNTER = join(dir, "spawn-count");
    writeFileSync(process.env.HX_FAKE_COUNTER, "0");
    writeFileSync(
      process.env.HX_FAKE_WORKER,
      `const fs = require('fs');
const readline = require('readline');
const counter = process.env.HX_FAKE_COUNTER;
fs.writeFileSync(counter, String(Number(fs.readFileSync(counter, 'utf8')) + 1));
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.op === 'drop') { process.exit(0); return; }
  if (msg.op === 'exec') {
    setTimeout(() => { process.stdout.write(JSON.stringify({ id: msg.id, ok: true, output: 'alive', result: '0' }) + '\\n'); }, 20);
  }
});
rl.on('close', () => process.exit(0));
`,
    );
    chmodSync(process.env.HX_FAKE_WORKER, 0o755);

    const pool = new KernelWorkerPool({ idleMs: 600_000, cooldownMs: 5 });
    try {
      // First exec: binary not executable → spawn EACCES → must fail fast.
      const r1 = await pool.exec(
        { name: "ASI1", envId: "dl-x", port: 20646, cdpPort: 9224 },
        "1+1",
        2_000,
      );
      assert.equal(r1.ok, false);

      // Fix the binary, let the breaker cooldown lapse, then exec again: the
      // pool must re-spawn (child was nulled on failure) and succeed.
      chmodSync(flakyNode, 0o755);
      await sleep(30);
      const t0 = Date.now();
      const r2 = await pool.exec(
        { name: "ASI1", envId: "dl-x", port: 20646, cdpPort: 9224 },
        "2+2",
        2_000,
      );
      const elapsed = Date.now() - t0;
      assert.equal(r2.ok, true, `after fixing the binary the worker must answer (got ${JSON.stringify(r2)})`);
      assert.ok(elapsed < 5_000, `recovered worker must answer fast, took ${elapsed}ms`);
    } finally {
      pool.shutdownAll();
    }
  } finally {
    delete process.env.HX_NODE;
    delete process.env.HX_FAKE_WORKER;
    delete process.env.HX_FAKE_COUNTER;
    rmSync(dir, { recursive: true, force: true });
  }
});
