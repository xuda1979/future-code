/**
 * Regression: the client's stdio hardcap (timeoutMs + 45s overshoot) must not
 * trip on a HEALTHY-but-BUSY worker. Cycle 9 made the worker process exec
 * messages serially (one page = one exec at a time), but the client still
 * starts each request's hardcap timer at WRITE time. A request B queued behind
 * a long-running exec A therefore gets a deadline counted from its own write,
 * while the worker can legitimately answer it only after A finishes. If B's
 * hardcap fires first, the client SIGKILLs the child — dropping A mid-flight —
 * and records a hard failure, tripping the circuit breaker and degrading the
 * env's CDP fast path to the ~27s shell fallback for a full cooldown.
 *
 * A healthy worker always answers request i within its answering bound
 * wrap = max(30s, timeoutMs+15s) (if the page itself hangs, the 30s floor in
 * doExec's wrap timer still answers). So a write-time deadline must add the
 * remaining wrap of every request already ahead in the serial queue to the new
 * request's own bound.
 *
 * Reproduced offline: the REAL kernel-worker.cjs under a stub playwright whose
 * page.evaluate delays by code: 'SLOW*' execs take 6s (a long cell), other
 * execs 200ms. Two execs are fired back-to-back (SLOW first, fast second) with
 * HX_WORKER_HARDCAP_MS=1500 so the fast request's OLD deadline (1s+1.5s=2.5s)
 * fires while the worker is still serving SLOW (6s). Before the fix the fast
 * request is SIGKILL'd at ~2.5s, SLOW is dropped with it (worker_timeout), and
 * the pool trips → red. With the queue-aware deadline the fast request's bound
 * includes SLOW's remaining wrap (~30s floor), both execs complete, no trip.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { KernelWorkerPool } from "../../adapters/huanxin/kernel-worker-client.ts";

const here = dirname(fileURLToPath(import.meta.url));
const env = { name: "ASI1", envId: "dl-x", port: 20646, cdpPort: 9224 };

test("a request queued behind a long exec must not be killed by its own write-time hardcap (healthy-but-busy worker)", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-worker-queued-"));
  const fakePw = join(dir, "fake-playwright-core");
  mkdirSync(fakePw, { recursive: true });

  // Stub playwright-core: boots a fake page fast; the exec path (evaluate with
  // an {c,t} arg) is intercepted to record nothing but delay by code — a
  // 'SLOW' exec (long-running cell) takes 6000ms, any other exec 200ms, so the
  // second (fast) request is provably still queued when SLOW is mid-flight.
  writeFileSync(
    join(fakePw, "index.js"),
    `const fs = require('fs');
const vm = require('vm');
const sandbox = {
  window: {},
  localStorage: {
    _m: new Map(),
    get length() { return this._m.size; },
    key: (i) => [...this._m.keys()][i] ?? null,
    getItem: (k) => this._m.get(k) ?? null,
    setItem: (k, v) => this._m.set(k, String(v)),
  },
  location: { origin: 'https://aihuanxin.cn', search: '?projectId=21b4208dde424e96b159362ef49c9c96', hash: '#/train-dev/environment/dl-x' },
  performance: { now: () => Date.now() },
  WebSocket: class { constructor() { this.readyState = 0; } },
  fetch: async () => ({ ok: true, json: async () => ({ data: { jupyterUrl: '/kunlun/ingress/68b329/21b4208dde424e96b159362ef49c9c96/dl-x-0/lab' } }) }),
  URL, URLSearchParams, JSON, Math, Date, Object, Array, Map, Promise, Number, String, Boolean, setTimeout, clearTimeout,
};
function runInPage(fn, arg) {
  if (arg && arg.c != null) {
    // exec path: delay by code so the fast request provably queues behind SLOW.
    const slow = String(arg.c).startsWith('SLOW');
    return new Promise((r) => setTimeout(() => {
      r({ ok: true, output: 'ok:' + arg.c, result: '0' });
    }, slow ? 6000 : 200));
  }
  vm.runInNewContext('(' + fn.toString() + ')(' + JSON.stringify(arg) + ')', sandbox);
  return Promise.resolve();
}
const fakePage = {
  isClosed: () => false,
  goto: async () => {},
  waitForTimeout: async () => {},
  evaluate: (fn, arg) => runInPage(fn, arg),
};
module.exports = { chromium: {
  connectOverCDP: async () => ({ contexts: () => [{ newPage: async () => fakePage }], close: async () => {} }),
} };
`,
  );

  process.env.HX_PLAYWRIGHT = fakePw;
  process.env.HX_WORKER_BOOT_MS = "5000";
  // Shrink the hardcap overshoot so the fast request's OLD write-time deadline
  // (1s + 1.5s = 2.5s) fires while SLOW (6s) is still running → red before fix.
  process.env.HX_WORKER_HARDCAP_MS = "1500";
  const pool = new KernelWorkerPool({ idleMs: 600_000, cooldownMs: 5 });
  try {
    // SLOW first, then the fast request, back-to-back so both are in flight.
    const p1 = pool.exec(env, "SLOW-cell-1", 5_000);
    const p2 = pool.exec(env, "quick", 1_000);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true, `long exec must survive (got ${JSON.stringify(r1)})`);
    assert.equal(r1.output, "ok:SLOW-cell-1");
    assert.equal(r2.ok, true, `queued fast exec must survive a healthy-but-busy worker (got ${JSON.stringify(r2)})`);
    assert.equal(r2.output, "ok:quick");
    assert.notEqual(r2.err, "worker_timeout", "the queued request must not be SIGKILL'd by its own hardcap");

    // No breaker trip: a third exec must hit the SAME healthy worker and answer.
    const r3 = await pool.exec(env, "after", 1_000);
    assert.equal(r3.ok, true, `worker must stay healthy after the concurrent pair (got ${JSON.stringify(r3)})`);
  } finally {
    pool.shutdownAll();
    delete process.env.HX_PLAYWRIGHT;
    delete process.env.HX_WORKER_BOOT_MS;
    delete process.env.HX_WORKER_HARDCAP_MS;
    rmSync(dir, { recursive: true, force: true });
  }
});
