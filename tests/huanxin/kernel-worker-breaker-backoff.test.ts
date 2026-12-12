/**
 * Regression: the per-env kernel circuit breaker must use GRADED EXPONENTIAL
 * BACKOFF (cooldownMs * 2^(failures-1), capped at maxCooldownMs), not a flat
 * cooldown that restarts from base on every expiry.
 *
 * Bug this locks in against: the old isOpen() DELETED the breaker entry the
 * moment its window expired. recordFailure then re-created it from
 * {failures:0} → every failure produced exactly `cooldownMs` of backoff,
 * forever — a sustained platform outage (the live multi-hour Jupyter 503 on
 * 2026-12-12) re-paid a full ~5-7s cold CDP bootstrap probe every fixed 90s
 * indefinitely. The fix KEEPS the entry so consecutive failures accumulate and
 * the window doubles each time (to the cap), so a long outage costs one cheap
 * probe per cap-window instead of one bootstrap per base-window.
 *
 * How the test tells the two apart (real kernel-worker.cjs under a stub
 * playwright that 503s every kernel-create, like the -503 test):
 *   1) exec            → real 503 failure   (failures=1, open for 1×BASE)
 *   2) sleep > BASE    → breaker lapses
 *   3) exec            → real 503 failure   (failures=2, open for 2×BASE)
 *   4) sleep > BASE but < 2×BASE
 *   5) exec            → FIX: still circuit_open (2×BASE not elapsed)
 *                        BUG: entry was deleted at 1×BASE → expired → probes
 *                             again (real 503, NOT circuit_open)
 * Asserting step 5 returns err:"circuit_open" proves the window grew to 2×BASE,
 * i.e. failures accumulated across the expiry instead of resetting.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { KernelWorkerPool } from "../../adapters/huanxin/kernel-worker-client.ts";

function writeStub(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "index.js"),
    `const vm = require('vm');
// Detail API answers with a base so we reach createKernel; every kernel POST/GET
// 503s (backend down), so each real probe is a hard failure that trips the breaker.
const fetchStub = async (url, opts) => {
  const method = (opts && opts.method) || 'GET';
  const s = String(url);
  if (s.indexOf('/kunlun/web/develop/v1/detail?') >= 0) {
    return { ok: true, status: 200, json: async () => ({ data: { jupyterUrl: 'https://aihuanxin.cn/kunlun/ingress/68b329/p/dl-x-0/lab', status: 2 } }), text: async () => '' };
  }
  if (s.indexOf('/api/kernels') >= 0) {
    return { ok: false, status: 503, json: async () => ({}), text: async () => '{"status":503,"message":"service unavailable"}' };
  }
  return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
};
const WS = function () { this.readyState = 0; setTimeout(() => { this.readyState = 1; if (this.onopen) this.onopen(); }, 5); };
WS.prototype.send = function () {};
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test(
  "kernel breaker: consecutive failures back off exponentially (window doubles), not a flat reset",
  { timeout: 30_000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "hx-backoff-"));
    writeStub(join(dir, "pw"));

    process.env.HX_PLAYWRIGHT = join(dir, "pw");
    process.env.HX_WORKER_BOOT_MS = "5000";
    process.env.HX_INPAGE_FETCH_MS = "3000";

    const BASE = 500; // ms — first-failure window
    const pool = new KernelWorkerPool({ idleMs: 600_000, cooldownMs: BASE, maxCooldownMs: 30_000 });
    const spec = envFor("BACKOFF");
    try {
      // 1) First failure: real 503 (not circuit_open), breaker failures=1, open 1×BASE.
      const r1 = await pool.exec(spec, "1+1", 4_000);
      assert.equal(r1.ok, false, `first exec must fail, got ${JSON.stringify(r1)}`);
      assert.notEqual(r1.err, "circuit_open", "first exec must actually probe, not short-circuit");
      assert.match(String(r1.error ?? ""), /503|backend unavailable/i, `should name the 503, got ${r1.error}`);

      // Immediately after: breaker is open → circuit_open (no probe).
      const rc = await pool.exec(spec, "1+1", 4_000);
      assert.equal(rc.err, "circuit_open", `should be circuit_open right after a failure, got ${JSON.stringify(rc)}`);

      // 2) Let the 1×BASE window lapse.
      await sleep(BASE + 150);

      // 3) Second probe: real 503 again → failures=2 (entry KEPT), open 2×BASE.
      const r2 = await pool.exec(spec, "2+2", 4_000);
      assert.equal(r2.ok, false, `second probe must fail, got ${JSON.stringify(r2)}`);
      assert.notEqual(r2.err, "circuit_open", "second exec (after lapse) must actually probe");

      // 4) Wait MORE than BASE but LESS than 2×BASE.
      await sleep(BASE + 150);

      // 5) KEY ASSERTION: with graded backoff the window is 2×BASE, so we are
      //    STILL open even though more than BASE has elapsed. Under the old
      //    reset-on-expiry bug the window would have been just BASE → expired →
      //    this exec would probe again (real 503) instead of circuit_open.
      const r3 = await pool.exec(spec, "3+3", 4_000);
      assert.equal(
        r3.err,
        "circuit_open",
        `after 2 failures the window must be ~2×BASE (still open at ${BASE + 150}ms); ` +
          `got ${JSON.stringify(r3)} — consecutive-failure backoff is a flat reset, not graded`,
      );
    } finally {
      pool.shutdownAll();
      delete process.env.HX_PLAYWRIGHT;
      delete process.env.HX_WORKER_BOOT_MS;
      delete process.env.HX_INPAGE_FETCH_MS;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  },
);
