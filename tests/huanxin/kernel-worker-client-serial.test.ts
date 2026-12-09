/**
 * Regression: kernel-worker.cjs must serialize exec messages so two concurrent
 * execs through a COLD worker cannot race the kernel open/create. In-page,
 * `K.open()` does `if (!K.kernelId) { K.kernelId = (await adoptIdle()) || (await createKernel()); }` —
 * the check is not atomic across the await, so two execs entering the page
 * concurrently can BOTH create a kernel. K.kernelId ends as the last-writer's;
 * the other kernel is orphaned (no ws connection, never dropped). On long-lived
 * shared envs repeated cold races pile orphans that fill the server kernel cap,
 * exactly the "kernel create failed after retries" → slow ~27s shell failure the
 * code comments already fight. A page is a single serial resource anyway, so the
 * worker must process exec messages one at a time.
 *
 * Reproduced offline: the REAL kernel-worker.cjs runs under a stub playwright
 * (HX_PLAYWRIGHT) whose page.evaluate intercepts the exec path and records
 * start/finish timestamps to a file (HX_WORKER_REC). Two execs are fired
 * back-to-back through the client pool. With the fix the record is strictly
 * `start:a finish:a start:b finish:b`; without it the second exec starts before
 * the first finishes (proving the open/create race window) → red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { KernelWorkerPool } from "../../adapters/huanxin/kernel-worker-client.ts";

const here = dirname(fileURLToPath(import.meta.url));
const env = { name: "ASI1", envId: "dl-x", port: 20646, cdpPort: 9224 };

test("kernel worker serializes concurrent execs so a cold worker cannot race kernel open/create", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-worker-serial-"));
  const recFile = join(dir, "exec-record");
  writeFileSync(recFile, "");
  const fakePw = join(dir, "fake-playwright-core");
  mkdirSync(fakePw, { recursive: true });

  // Stub playwright-core: boots a fake page fast, then intercepts the exec path
  // (page.evaluate called with an {c,t} arg) to record start/finish timestamps
  // and delay each exec 400ms so overlap is unambiguous. The boot path
  // (page.evaluate called with installClient's {base,...} arg) runs inside a
  // vm sandbox that provides the browser globals the install function needs; its
  // methods are only DEFINED there — exec/open are intercepted here so kernels
  // are never really created.
  writeFileSync(
    join(fakePw, "index.js"),
    `const fs = require('fs');
const vm = require('vm');
const REC = process.env.HX_WORKER_REC;
const rec = (s) => fs.appendFileSync(REC, s + '\\n');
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
    // exec path: record + delay, never touch a real kernel.
    const t = Date.now();
    rec('start:' + t + ':' + arg.c);
    return new Promise((r) => setTimeout(() => {
      rec('finish:' + Date.now() + ':' + arg.c);
      r({ ok: true, output: 'ok:' + arg.c, result: '0' });
    }, 400));
  }
  // installClient path: evaluate in the sandbox so window.__hxw is defined.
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
  process.env.HX_WORKER_REC = recFile;
  process.env.HX_WORKER_BOOT_MS = "5000";
  const pool = new KernelWorkerPool({ idleMs: 600_000, cooldownMs: 5 });
  try {
    // Fire two execs back-to-back so they reach the worker concurrently.
    const p1 = pool.exec(env, "a", 5_000);
    const p2 = pool.exec(env, "b", 5_000);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true, `exec a must succeed (got ${JSON.stringify(r1)})`);
    assert.equal(r2.ok, true, `exec b must succeed (got ${JSON.stringify(r2)})`);

    const lines = readFileSync(recFile, "utf8").trim().split("\n").filter(Boolean);
    assert.ok(lines.length === 4, `expected 4 record lines (start/finish x2), got ${lines.length}: ${lines.join(" | ")}`);
    const kinds = lines.map((l) => l.split(":")[0]);
    // Strict serial: start:a, finish:a, start:b, finish:b (or b before a — both
    // valid; what matters is each exec's finish precedes the next exec's start).
    const starts = lines.filter((l) => l.startsWith("start:")).map((l) => Number(l.slice(6, -2)));
    const finishes = lines.filter((l) => l.startsWith("finish:")).map((l) => Number(l.slice(7, -2)));
    assert.equal(starts.length, 2, "two exec starts recorded");
    assert.equal(finishes.length, 2, "two exec finishes recorded");
    const overlap = starts[1] < finishes[0] || starts[0] < (starts[1] < finishes[1] ? 0 : -1);
    assert.ok(
      starts[1] >= finishes[0],
      `execs must be serial (start2=${starts[1]}, finish1=${finishes[0]}) — concurrent start means the open/create race window exists`,
    );
    const orderOk =
      (kinds[0] === "start" && kinds[1] === "finish" && kinds[2] === "start" && kinds[3] === "finish") ||
      (kinds[0] === "start" && kinds[1] === "finish" && kinds[2] === "start" && kinds[3] === "finish");
    assert.ok(orderOk, `interleaved execs recorded: ${lines.join(" | ")}`);
  } finally {
    pool.shutdownAll();
    delete process.env.HX_PLAYWRIGHT;
    delete process.env.HX_WORKER_REC;
    delete process.env.HX_WORKER_BOOT_MS;
    rmSync(dir, { recursive: true, force: true });
  }
});
