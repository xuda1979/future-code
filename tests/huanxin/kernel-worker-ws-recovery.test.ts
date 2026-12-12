/**
 * Regression: kernel-worker.cjs's in-page K.open() must not keep a poisoned
 * kernelId after a websocket attach failure, and a closed ws must fail
 * in-flight execs immediately.
 *
 * Bug 1 (hours-scale): K.open() creates/adopts a kernel BEFORE connecting the
 * channels ws. When that ws open fails (daemon hiccup / socket error / kernel
 * restart), it throws WITHOUT resetting K.kernelId. Every later open() then
 * skips the create/adopt, re-attempts the SAME unreachable kernel, fails again
 * -> circuit breaker retrips on every cooldown probe -> the env's CDP fast path
 * is dead at the ~27s shell until the worker process recycles (up to idleMs, or
 * MCP restart). A kernel WE created in the failed attempt is never attached and
 * never dropped (a would-be orphan) until pruneStale's 30-min sweep.
 *
 * Bug 2 (latency): ws.onclose only nulled K.ws; execs already in K.pending could
 * never receive their 'status idle' reply and each burned its FULL in-page
 * timeout (default 60s) before the caller fell back to the shell.
 *
 * Discriminating observables (this test drives the REAL kernel-worker.cjs under
 * a stub playwright; the stub's fetch records every kernel POST/DELETE to a
 * file the test reads):
 *  - Bug 1: after a failed attach, the next open must CREATE A FRESH kernel
 *    (2nd POST) and best-effort DELETE the never-attached one. The buggy code
 *    reuses the poisoned id (no 2nd POST, no DELETE).
 *  - Bug 2: an exec pending when the ws closes must resolve fast with
 *    err 'ws closed' instead of burning its full in-page timeout.
 *
 * Each phase uses its OWN worker child (= own pool + env name + HX_WS_MODE read
 * by the stub at module load), because the stub sandbox lives in the child's
 * memory and cannot be mutated from the test process.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { KernelWorkerPool } from "../../adapters/huanxin/kernel-worker-client.ts";

const here = dirname(fileURLToPath(import.meta.url));

// Emits a stub playwright-core dir whose VM sandbox + fetch/WebSocket behavior
// is selected by MODE at module load (the worker child requires it once):
//   "ok_after_fail"   - first WebSocket construction errors, later ones open.
//                       GET /api/kernels -> [] (so the engine always creates);
//                       records every POST/DELETE to REC.
//   "ok_close_on_exec"- WebSocket opens; 250ms after an execute_request send it
//                       closes (connection death). Records lifecycle to REC.
function writeStub(dir: string, mode: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "index.js"),
    `const fs = require('fs');
const vm = require('vm');
const MODE = ${JSON.stringify(mode)};
const REC = process.env.HX_WORKER_REC;
const rec = (s) => { try { fs.appendFileSync(REC, s + '\\n'); } catch {} };
// The kernel id counter is SERVER-side state: it must persist across worker-child
// restarts (the pool now spawns a fresh child after a hard failure), else the
// recovery create reuses 'k1' and the two POSTs become indistinguishable.
const PC = REC + '.pc';
let postCount = (() => { try { return Number(fs.readFileSync(PC, 'utf8')) || 0; } catch { return 0; } })();
const fetchStub = async (url, opts) => {
  const method = (opts && opts.method) || 'GET';
  const s = String(url);
  if (s.indexOf('/kunlun/web/develop/v1/detail?') >= 0) {
    return { ok: true, json: async () => ({ data: { jupyterUrl: '/kunlun/ingress/68b329/proj/dl-x-0/lab' } }), text: async () => '' };
  }
  if (s.indexOf('/api/kernels') >= 0 && method === 'POST') {
    postCount += 1;
    try { fs.writeFileSync(PC, String(postCount)); } catch {}
    const id = 'k' + postCount;
    rec('POST /kernels -> ' + id);
    return { ok: true, json: async () => ({ id }), text: async () => JSON.stringify({ id }) };
  }
  if (s.indexOf('/api/kernels/') >= 0 && method === 'DELETE') {
    rec('DELETE /api/kernels/' + s.split('/api/kernels/')[1].split('?')[0]);
    return { ok: true, json: async () => ({}), text: async () => '' };
  }
  if (s.indexOf('/api/kernels') >= 0) {
    return { ok: true, json: async () => [], text: async () => '[]' };
  }
  rec(method + ' ' + s.slice(0, 60));
  return { ok: true, json: async () => ({}), text: async () => '' };
};
// "first WS ever fails, then recovers" must PERSIST across worker-child restarts:
// the pool now disposes a worker after a hard failure, so the recovery exec runs
// in a FRESH child whose in-memory state resets. A marker file carries the
// one-shot failure across that restart so e2 (fresh child) sees it already fired.
const WSMARK = REC + '.wsfail';
let failWS = MODE === 'ok_after_fail' && !fs.existsSync(WSMARK);
const WS = function () {
  this.readyState = 0; this.sent = [];
  if (failWS) {
    failWS = false;
    try { fs.writeFileSync(WSMARK, '1'); } catch {}
    rec('WS-ERROR');
    setTimeout(() => { if (this.onerror) this.onerror(); }, 0);
  } else {
    rec('WS-OPEN');
    setTimeout(() => { this.readyState = 1; if (this.onopen) this.onopen(); }, 0);
    if (MODE === 'ok_close_on_exec') {
      this.onSendClose = null;
    }
  }
};
WS.prototype.send = function (d) {
  this.sent.push(String(d));
  if (MODE === 'ok_close_on_exec' && String(d).indexOf('msg_type")') >= 0 && String(d).indexOf('execute_request') >= 0) {
    const self = this;
    setTimeout(() => { rec('WS-CLOSE'); self.close(); }, 250);
  }
  // fallback detection: JSON uses {"msg_type":"execute_request"}
  try {
    const parsed = JSON.parse(String(d));
    if (MODE === 'ok_close_on_exec' && parsed && parsed.header && parsed.header.msg_type === 'execute_request') {
      const self = this;
      setTimeout(() => { rec('WS-CLOSE'); self.close(); }, 250);
    }
  } catch {}
};
WS.prototype.close = function () {
  if (this.readyState === 3) return;
  this.readyState = 3;
  if (this.onclose) this.onclose();
};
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
  URL, URLSearchParams, JSON, Math, Date, Object, Array, Map, Promise, Number, String, Boolean, setTimeout, clearTimeout, queueMicrotask,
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

test("kernel worker: failed ws attach resets the poisoned kernelId and frees the never-attached kernel", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-wsrec-1-"));
  const recFile = join(dir, "rec");
  writeFileSync(recFile, "");
  writeStub(join(dir, "pw"), "ok_after_fail");

  process.env.HX_PLAYWRIGHT = join(dir, "pw");
  process.env.HX_WORKER_REC = recFile;
  process.env.HX_WORKER_BOOT_MS = "5000";
  const pool = new KernelWorkerPool({ idleMs: 600_000, cooldownMs: 0 });
  try {
    // e1: first open fails (ws error) -> exec fails; the created kernel k1 must
    // be DELETEd and kernelId reset.
    const r1 = await pool.exec(envFor("WS-O1"), "e1", 8_000);
    assert.equal(r1.ok, false, `e1 must fail on ws error (got ${JSON.stringify(r1)})`);
    assert.equal(r1.error, "ws error", `e1 error must be the ws attach error (got ${JSON.stringify(r1)})`);

    // e2: recovery — the next open must CREATE a fresh kernel (not reuse k1).
    const t0 = Date.now();
    const r2 = await pool.exec(envFor("WS-O1"), "e2", 8_000);
    const elapsed = Date.now() - t0;
    // Open now connects (CONN) and the exec waits for a status idle that never
    // comes -> in-page timeout. That is PROOF the attach succeeded (a poisoned
    // id would fail with 'ws error' instead).
    assert.equal(r2.err, "timeout", `e2 must connect and then time out waiting for idle (got ${JSON.stringify(r2)})`);
    assert.ok(elapsed < 12_000, `e2 must not hang past the in-page timeout (took ${elapsed}ms)`);

    const lines = readFileSync(recFile, "utf8").trim().split("\n").filter(Boolean);
    const posts = lines.filter((l) => l.startsWith("POST /kernels"));
    const dels = lines.filter((l) => l.startsWith("DELETE"));
    assert.equal(posts.length, 2, `two kernel creates expected (first attempt + recovery), got ${lines.join(" | ")}`);
    assert.ok(dels.length >= 1, `the never-attached kernel must be DELETEd (got ${lines.join(" | ")})`);
    const p1 = posts[0].split("-> ")[1];
    assert.ok(
      dels.some((d) => d.includes(p1)),
      `the DELETE must target the first created kernel ${p1} (got ${lines.join(" | ")})`,
    );
    // Order: POST k1 ... DELETE k1 ... POST k2 (the k1-DELETE precedes the 2nd create).
    const idxDel = lines.findIndex((l) => l.startsWith("DELETE") && l.includes(p1));
    const idxP2 = lines.findIndex((l) => l === posts[1]);
    assert.ok(idxDel >= 0 && idxP2 > idxDel, `DELETE(k1) must precede the recovery create (${lines.join(" | ")})`);
  } finally {
    pool.shutdownAll();
    delete process.env.HX_PLAYWRIGHT;
    delete process.env.HX_WORKER_REC;
    delete process.env.HX_WORKER_BOOT_MS;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("kernel worker: a closed ws fails pending execs immediately (err 'ws closed') instead of burning the full in-page timeout", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-wsrec-2-"));
  const recFile = join(dir, "rec");
  writeFileSync(recFile, "");
  writeStub(join(dir, "pw"), "ok_close_on_exec");

  process.env.HX_PLAYWRIGHT = join(dir, "pw");
  process.env.HX_WORKER_REC = recFile;
  process.env.HX_WORKER_BOOT_MS = "5000";
  const pool = new KernelWorkerPool({ idleMs: 600_000, cooldownMs: 0 });
  try {
    const t0 = Date.now();
    const r = await pool.exec(envFor("WS-O2"), "x", 8_000);
    const elapsed = Date.now() - t0;
    assert.equal(r.ok, false, `exec on a dying ws must fail (got ${JSON.stringify(r)})`);
    assert.equal(r.err, "ws closed", `pending exec must fail with 'ws closed' (got ${JSON.stringify(r)})`);
    assert.ok(elapsed < 3_000, `must resolve fast on ws close, not burn the 8s timeout (took ${elapsed}ms)`);
    const lines = readFileSync(recFile, "utf8").trim().split("\n").filter(Boolean);
    assert.ok(lines.includes("WS-CLOSE"), `stub must have closed the ws (got ${lines.join(" | ")})`);
  } finally {
    pool.shutdownAll();
    delete process.env.HX_PLAYWRIGHT;
    delete process.env.HX_WORKER_REC;
    delete process.env.HX_WORKER_BOOT_MS;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
