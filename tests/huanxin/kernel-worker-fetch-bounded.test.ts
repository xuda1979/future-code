/**
 * Regression: every in-page network op on the exec path must be bounded. The
 * worker's K.open() waits on fetch()s with NO timeout — adoptIdle's GET
 * /api/kernels, createKernel's POST, drop's DELETE, and the resolveBase detail
 * call all go through raw fetch, which on a blackholed backend (TLS-accepted
 * but never answering — the same failure class the ws-open comment already
 * fights, and the boot comment's "installClient's in-page fetch with no
 * timeout") never settles. The only previous bound was doExec's 30s wrap
 * floor, so a hung detail API made EVERY exec on the env:
 *   - stall ~30s (or until the client's stdio hardcap kills the worker and
 *     orphans the in-flight kernel),
 *   - trip the circuit breaker ("...exceeded..." / worker_timeout are hard
 *     failures) -> hours of silent ~27s shell degradation,
 *   - and the never-aborted fetch kept a Chrome connection to the ingress
 *     pinned after the backend healed, so the page stayed degraded until the
 *     worker recycled.
 *
 * The fix: a fetch-with-bound wrapper (K.fetchB, default 20s, tunable via
 * HX_INPAGE_FETCH_MS) race-aborts every in-page fetch; resolveBase falls back
 * to the derived base on a detail-API timeout WITHOUT caching it (so the next
 * call retries the detail API and recovers the authoritative base the moment
 * it heals), and the fallback base is still attempted, so a dead detail API
 * degrades gracefully instead of hanging forever.
 *
 * Reproduced offline: the REAL kernel-worker.cjs under a stub playwright. The
 * stub's detail API fetch NEVER settles (the blackhole). GET /api/kernels ->
 * [] and POST -> k1 work, and the stub WebSocket delivers a status-idle reply
 * for each execute_request. With the fix the exec succeeds in bounded time via
 * the derived-base fallback; without it the exec stalls until the stdio
 * hardcap (HX_WORKER_HARDCAP_MS=1500, so ~5.5s) -> worker_timeout -> red.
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
// The detail API is the blackhole: it accepts the request (TLS fine) but never
// answers — exactly what a wedged ingress does. The exec path must bound this.
const fetchStub = async (url, opts) => {
  const method = (opts && opts.method) || 'GET';
  const s = String(url);
  if (s.indexOf('/kunlun/web/develop/v1/detail?') >= 0) {
    return new Promise(() => {}); // never settles
  }
  if (s.indexOf('/api/kernels') >= 0 && method === 'POST') {
    return { ok: true, json: async () => ({ id: 'k1' }), text: async () => JSON.stringify({ id: 'k1' }) };
  }
  if (s.indexOf('/api/kernels') >= 0) {
    return { ok: true, json: async () => [], text: async () => '[]' };
  }
  return { ok: true, json: async () => ({}), text: async () => '' };
};
// A working channels ws: opens, and answers each execute_request with a
// status-idle reply so the exec resolves ok.
const WS = function () {
  this.readyState = 0;
  setTimeout(() => { this.readyState = 1; if (this.onopen) this.onopen(); }, 5);
};
WS.prototype.send = function (d) {
  try {
    const parsed = JSON.parse(String(d));
    if (parsed && parsed.header && parsed.header.msg_type === 'execute_request') {
      const pid = parsed.header.msg_id;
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

test("kernel worker: in-page fetches are bounded; a blackholed detail API degrades to the derived base instead of hanging", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-fetchb-"));
  writeStub(join(dir, "pw"));

  process.env.HX_PLAYWRIGHT = join(dir, "pw");
  process.env.HX_WORKER_BOOT_MS = "5000";
  // Bound the in-page fetch fast so the test is quick; production default 20s.
  process.env.HX_INPAGE_FETCH_MS = "1500";
  // Shrink the stdio hardcap so a pre-fix hang fails fast (4s+1.5s) instead of
  // waiting on the 30s doExec floor.
  process.env.HX_WORKER_HARDCAP_MS = "1500";
  const pool = new KernelWorkerPool({ idleMs: 600_000, cooldownMs: 5 });
  try {
    const t0 = Date.now();
    const r1 = await pool.exec(envFor("BLACKHOLE"), "1+1", 4_000);
    const elapsed = Date.now() - t0;
    assert.equal(r1.ok, true, `exec must succeed via the derived-base fallback, bounded by the fetch timeout (got ${JSON.stringify(r1)})`);
    assert.ok(elapsed < 10_000, `must complete within the fetch bound, took ${elapsed}ms (detail fetch hung unbounded?)`);

    // The worker must stay healthy and the ws reuse path stays fast (no kill).
    const t1 = Date.now();
    const r2 = await pool.exec(envFor("BLACKHOLE"), "2+2", 4_000);
    const el2 = Date.now() - t1;
    assert.equal(r2.ok, true, `worker must stay healthy after the blackholed detail API (got ${JSON.stringify(r2)})`);
    assert.ok(el2 < 10_000, `second exec must also be bounded (took ${el2}ms)`);
  } finally {
    pool.shutdownAll();
    delete process.env.HX_PLAYWRIGHT;
    delete process.env.HX_WORKER_BOOT_MS;
    delete process.env.HX_INPAGE_FETCH_MS;
    delete process.env.HX_WORKER_HARDCAP_MS;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
