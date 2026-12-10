/**
 * Regression: an in-page exec timeout must NOT leave the kernel + ws alive with
 * the orphaned cell still running. K.exec's timer only deleted the pending entry
 * and resolved {err:'timeout'}; K.open() then returned the SAME open ws on the
 * next call, so every later exec sent its execute_request behind the busy cell
 * and Jupyter (one cell at a time) queued it — each exec burned its full in-page
 * timeout, forever. Because err:'timeout' never trips the pool's circuit
 * breaker (client: timeout = kernel healthy-but-slow), nothing ever recovered:
 * one runaway cell = permanent timeoutMs-per-exec degradation on the env's CDP
 * path.
 *
 * The fix: on an in-page timeout, detach the stuck ws and forget the kernelId so
 * the next K.open() adopts an idle kernel or creates a fresh one, and
 * best-effort DELETE the dedicated stuck kernel (fire-and-forget — the timeout
 * response must stay fast; K.api bounds the delete itself). Also: K.drop now
 * captures kernelId BEFORE closing the ws (close can synchronously fire onclose,
 * which nulled kernelId — silently skipping the DELETE on any sync-close
 * transport).
 *
 * Reproduced offline: the REAL kernel-worker.cjs under a stub playwright. Kernel
 * 'k1' (first created) NEVER answers its execute_requests (a runaway cell);
 * later kernels answer status-idle after 50ms. Exec 1 (code on k1) times out at
 * the in-page bound; exec 2 must recover on a fresh kernel k2 and answer ok.
 * Pre-fix: exec 2 reuses k1's open ws → times out again → red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { KernelWorkerPool } from "../../adapters/huanxin/kernel-worker-client.ts";

const here = dirname(fileURLToPath(import.meta.url));

function writeStub(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "index.js"),
    `const vm = require('vm');
// Kernel sequence: the FIRST kernel created ('k1') is the runaway — its
// channels ws accepts execute_requests but NEVER answers (orphan cell). A
// worker's later kernels (k2, k3, …) answer status-idle after 50ms.
let kernelSeq = 0;
const fetchStub = async (url, opts) => {
  const method = (opts && opts.method) || 'GET';
  const s = String(url);
  if (s.indexOf('/kunlun/web/develop/v1/detail?') >= 0) {
    return { ok: true, json: async () => ({ data: { jupyterUrl: '/kunlun/ingress/68b329/21b4208dde424e96b159362ef49c9c96/dl-x-0/lab' } }), text: async () => '' };
  }
  if (s.indexOf('/api/kernels') >= 0 && method === 'POST') {
    kernelSeq++;
    return { ok: true, json: async () => ({ id: 'k' + kernelSeq }), text: async () => JSON.stringify({ id: 'k' + kernelSeq }) };
  }
  if (s.indexOf('/api/kernels') >= 0) {
    return { ok: true, json: async () => [], text: async () => '[]' };
  }
  return { ok: true, json: async () => ({}), text: async () => '' };
};
// The channels ws: opens after 5ms. A ws attached to kernel k1 is the runaway
// (never answers an execute_request); any other kernel answers status-idle.
const WS = function (url) {
  this.readyState = 0;
  this.url = String(url);
  const self = this;
  setTimeout(() => { self.readyState = 1; if (self.onopen) self.onopen(); }, 5);
};
WS.prototype.send = function (d) {
  try {
    const parsed = JSON.parse(String(d));
    if (parsed && parsed.header && parsed.header.msg_type === 'execute_request') {
      const pid = parsed.header.msg_id;
      const runaway = this.url.indexOf('/api/kernels/k1/channels') >= 0;
      if (runaway) return; // the orphaned cell never idles: no reply, ever.
      const self = this;
      setTimeout(() => {
        if (self.onmessage) {
          self.onmessage({ data: JSON.stringify({
            parent_header: { msg_id: pid },
            header: { msg_type: 'status' },
            content: { execution_state: 'idle' },
          }) });
        }
      }, 50);
    }
  } catch {}
};
WS.prototype.close = function () { this.readyState = 3; if (this.onclose) this.onclose(); };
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
  WebSocket: WS,
  fetch: fetchStub,
  AbortController: class { constructor() { this.signal = { aborted: false }; } abort() { this.signal.aborted = true; } },
  URL, URLSearchParams, JSON, Math, Date, Object, Array, Map, Promise, Number, String, Boolean, setTimeout, clearTimeout,
};
module.exports = { chromium: {
  connectOverCDP: async () => ({ contexts: () => [{ newPage: async () => module.exports._page }], close: async () => {} }),
}, _sandbox: sandbox, _page: null };
module.exports._page = {
  isClosed: () => false,
  goto: async () => {},
  waitForTimeout: async () => {},
  evaluate: (fn, arg) => vm.runInNewContext(
    '(' + fn.toString() + ')(' + (arg === undefined ? '' : JSON.stringify(arg)) + ')',
    sandbox,
  ),
};
`,
  );
}

function envFor(name: string) {
  return { name, envId: "dl-x", port: 20646, cdpPort: 9224 };
}

test("kernel worker: an in-page timeout detaches the stuck kernel+ws so the next exec recovers on a fresh kernel", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-timeout-rec-"));
  writeStub(join(dir, "pw"));

  process.env.HX_PLAYWRIGHT = join(dir, "pw");
  process.env.HX_WORKER_BOOT_MS = "5000";
  // Shrink the stdio hardcap so no pre-fix stall exceeds the test window; the
  // in-page timeout (timeoutMs) fires FIRST in both execs, so this is just a
  // bound on a genuinely wedged worker.
  process.env.HX_WORKER_HARDCAP_MS = "1500";
  const pool = new KernelWorkerPool({ idleMs: 600_000, cooldownMs: 5 });
  try {
    // Exec 1 runs on kernel k1, the runaway: it must time out fast (in-page).
    const t0 = Date.now();
    const r1 = await pool.exec(envFor("RUNAWAY"), "while True: pass", 1_000);
    const el1 = Date.now() - t0;
    assert.equal(r1.ok, false, `runaway cell must time out (got ${JSON.stringify(r1)})`);
    assert.equal(r1.err, "timeout", `expect the in-page timeout (got ${JSON.stringify(r1)})`);
    assert.ok(el1 < 8_000, `exec 1 must time out in bounded time (took ${el1}ms)`);

    // Exec 2: must NOT queue behind the orphan cell on k1's open ws. With the
    // fix the timeout detached k1 (ws closed, kernelId forgotten, k1 DELETEd)
    // so this opens a fresh k2 that answers. Pre-fix: the same open ws is
    // reused, exec 2 queues behind the runaway and times out again -> red.
    const t1 = Date.now();
    const r2 = await pool.exec(envFor("RUNAWAY"), "2+2", 3_000);
    const el2 = Date.now() - t1;
    assert.equal(r2.ok, true, `next exec must recover on a fresh kernel (got ${JSON.stringify(r2)})`);
    assert.ok(el2 < 8_000, `recovery must be fast, not a second timeout (took ${el2}ms)`);

    // Exec 3: the fresh kernel must stay healthy (stable ws reuse).
    const r3 = await pool.exec(envFor("RUNAWAY"), "3+3", 3_000);
    assert.equal(r3.ok, true, `fresh kernel must stay healthy (got ${JSON.stringify(r3)})`);
  } finally {
    pool.shutdownAll();
    delete process.env.HX_PLAYWRIGHT;
    delete process.env.HX_WORKER_BOOT_MS;
    delete process.env.HX_WORKER_HARDCAP_MS;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
