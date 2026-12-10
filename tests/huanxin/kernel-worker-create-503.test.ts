/**
 * Regression: a persistent 503 from POST /api/kernels is the Jupyter backend
 * being unavailable/restarting (ingress up, kernel service down — the exact
 * state ASI2 sat in on 2026-12-10). createKernel used to treat 503 like a
 * transient kernel-cap signal: prune stale orphans + retry 3× with backoff
 * (250+500+750ms = 1.5s of pure sleep, plus three pruneStale GETs that also
 * 503). That burned ~4.8s on EVERY cold CDP attempt before failing the same
 * way, and the pool then fell back to the shell — a periodic ~5s stall on a
 * degraded env with no chance of succeeding (recovery is the breaker's 90s
 * cooldown re-probe, not this loop).
 *
 * The fix: 503 fails FAST (one POST → throw) so the breaker trips immediately
 * and the cooldown is the sole recovery path. 409/500/cap-message still
 * prune+retry (genuine resource pressure).
 *
 * Reproduced offline with the REAL kernel-worker.cjs under a stub playwright.
 * The test measures a WARM create-fail (boot already paid on the first exec)
 * so the asserted bound is the create-retry loop cost in isolation: pre-fix
 * it sleeps ≥1500ms in backoff; post-fix it returns near-instantly.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { KernelWorkerPool } from "../../adapters/huanxin/kernel-worker-client.ts";

function writeStub(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "index.js"),
    `const vm = require('vm');
// Detail API answers quickly with a base so we reach createKernel without a
// fetch-bound detour. Every POST /api/kernels returns 503 (backend down).
let postCount = 0;
const fetchStub = async (url, opts) => {
  const method = (opts && opts.method) || 'GET';
  const s = String(url);
  if (s.indexOf('/kunlun/web/develop/v1/detail?') >= 0) {
    return { ok: true, status: 200, json: async () => ({ data: { jupyterUrl: 'https://aihuanxin.cn/kunlun/ingress/68b329/p/dl-x-0/lab', status: 2 } }), text: async () => '' };
  }
  if (s.indexOf('/api/kernels') >= 0 && method === 'POST') {
    postCount++;
    return { ok: false, status: 503, json: async () => ({}), text: async () => '{"status":503,"message":"service unavailable"}' };
  }
  if (s.indexOf('/api/kernels') >= 0) {
    // pruneStale GET also sees the outage.
    return { ok: false, status: 503, json: async () => ({}), text: async () => '[]' };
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
}, _sandbox: sandbox, _page: null, _postCount: () => postCount };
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

test("kernel worker: a persistent 503 on kernel-create fails fast instead of burning the retry backoff", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-503-"));
  writeStub(join(dir, "pw"));

  process.env.HX_PLAYWRIGHT = join(dir, "pw");
  process.env.HX_WORKER_BOOT_MS = "5000";
  process.env.HX_INPAGE_FETCH_MS = "3000";
  // cooldownMs:0 keeps the breaker from short-circuiting the second exec, so we
  // can measure a WARM create-fail (boot already paid) — the loop cost itself.
  const pool = new KernelWorkerPool({ idleMs: 600_000, cooldownMs: 0 });
  try {
    // First exec pays the one-time page boot, then hits the 503 create-fail.
    const r1 = await pool.exec(envFor("DOWN"), "1+1", 4_000);
    assert.equal(r1.ok, false, `503 create must fail, got ${JSON.stringify(r1)}`);
    assert.match(String(r1.error ?? ""), /503|backend unavailable/i, `error should name the 503 outage, got ${r1.error}`);

    // Second exec reuses the booted page: it is PURE create-retry cost.
    const t1 = Date.now();
    const r2 = await pool.exec(envFor("DOWN"), "2+2", 4_000);
    const warmElapsed = Date.now() - t1;
    assert.equal(r2.ok, false, `second 503 create must also fail, got ${JSON.stringify(r2)}`);

    // Pre-fix: 3 attempts × (POST + pruneStale GET + 250/500/750ms backoff) sleeps
    // ≥1500ms in pure backoff alone. Post-fix: a single POST then throw.
    assert.ok(
      warmElapsed < 1000,
      `warm create-fail must fail fast (503 is not retryable), took ${warmElapsed}ms — the backoff loop is still running`,
    );
  } finally {
    pool.shutdownAll();
    delete process.env.HX_PLAYWRIGHT;
    delete process.env.HX_WORKER_BOOT_MS;
    delete process.env.HX_INPAGE_FETCH_MS;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
