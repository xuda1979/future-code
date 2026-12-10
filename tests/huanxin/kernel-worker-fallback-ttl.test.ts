/**
 * Regression: an expiring fallback-base TTL must NOT stall the next exec on a
 * synchronous re-probe of a DEAD detail API. resolveBase cached a FALLBACK
 * ingress base for 60s when the detail API was down (cycle 12), but the expiry
 * path fell through to the same synchronous bounded probe — so once per TTL
 * window, forever, one exec paid the FULL FETCH_MS (default 20s) stall on an
 * endpoint that never answers. On any env whose detail API degrades, that is a
 * recurring per-exec stall that never resolves while the backend is down
 * (exactly the "unreasonable slowness" class this loop targets).
 *
 * The fix: the TTL-expiry re-probe runs in the BACKGROUND (single-flight). The
 * expiring exec keeps using the current base immediately (never stalls), and
 * the probe updates the authoritative base the moment the detail API heals —
 * while a failed probe re-arms the TTL so there is still at most ONE probe per
 * window, not one per exec.
 *
 * Reproduced offline: the REAL kernel-worker.cjs under a stub playwright whose
 * detail API NEVER settles (the blackhole, same as fetch-bounded). Exec 1 pays
 * the one-time first-use probe stall (2.5s) and falls back to the derived base.
 * After the (shrunk) TTL expires, exec 2 must NOT re-stall: it should complete
 * in << FETCH_MS. Pre-fix: exec 2 re-probes the blackhole synchronously and
 * takes ~2.6s -> red. Post-fix: exec 2 returns on the cached base in ~0.2s.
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
// The detail API is the blackhole: accepts but never answers — a wedged
// ingress. Execs must never stall on it after the first-use probe.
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
const WS = function () {
  this.readyState = 0;
  const self = this;
  setTimeout(() => { self.readyState = 1; if (self.onopen) self.onopen(); }, 5);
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
        // Simulate the kernel/ws dropping right after answering: this is the
        // only path that forces a true re-open (adoptIdle + resolveBase) on
        // the SAME in-page K instance — which is where the fallback TTL lives.
        setTimeout(() => { self.close(); }, 80);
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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

test("kernel worker: an expiring fallback-base TTL must not stall the next exec on a dead detail API", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-fallback-ttl-"));
  writeStub(join(dir, "pw"));

  process.env.HX_PLAYWRIGHT = join(dir, "pw");
  process.env.HX_WORKER_BOOT_MS = "5000";
  // Blackhole bound: the one-time first-use detail probe stalls this long.
  process.env.HX_INPAGE_FETCH_MS = "2500";
  // Shrink the fallback TTL so the expiry path is reachable in the test;
  // production default 60s.
  process.env.HX_BASE_FALLBACK_TTL_MS = "500";
  process.env.HX_WORKER_HARDCAP_MS = "1500";
  const pool = new KernelWorkerPool({ idleMs: 600_000, cooldownMs: 5 });
  try {
    // Exec 1: pays the one-time first-use probe (2.5s blackhole) and falls back
    // to the derived base. Must still succeed within a sane bound.
    const t0 = Date.now();
    const r1 = await pool.exec(envFor("ASI1"), "1+1", 4_000);
    const el1 = Date.now() - t0;
    assert.equal(r1.ok, true, `first exec must succeed via the derived-base fallback (got ${JSON.stringify(r1)})`);
    assert.ok(el1 < 8_000, `first exec must complete within the fetch bound, took ${el1}ms`);

    // Wait past the (shrunk) TTL so the next resolveBase hits the expiry path.
    await sleep(700);

    // Exec 2: MUST NOT re-stall on the dead detail API. The TTL-expiry re-probe
    // must be background; this exec returns on the cached base immediately.
    // Pre-fix: resolveBase falls through to the synchronous 2.5s blackhole probe
    // -> exec 2 takes ~2.6s -> red. Post-fix: ~0.2s.
    const t1 = Date.now();
    const r2 = await pool.exec(envFor("ASI1"), "2+2", 4_000);
    const el2 = Date.now() - t1;
    assert.equal(r2.ok, true, `second exec must succeed on the cached fallback base (got ${JSON.stringify(r2)})`);
    assert.ok(el2 < 1_000, `TTL-expired exec must NOT stall on a dead detail API (took ${el2}ms)`);
  } finally {
    pool.shutdownAll();
    delete process.env.HX_PLAYWRIGHT;
    delete process.env.HX_WORKER_BOOT_MS;
    delete process.env.HX_INPAGE_FETCH_MS;
    delete process.env.HX_BASE_FALLBACK_TTL_MS;
    delete process.env.HX_WORKER_HARDCAP_MS;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
