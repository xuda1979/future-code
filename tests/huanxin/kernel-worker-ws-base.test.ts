/**
 * Regression: the kernel worker's Jupyter WebSocket URL must be built from the
 * AUTHORITATIVE per-env ingress base (resolved via the detail API), not the
 * static compile-time BASE — otherwise ASI2/3/4 (whose jupyterUrl differs from
 * the default) silently lose the ~0.4s CDP fast path: ws open timeout → circuit
 * breaker trips → every exec falls to the ~27s serialized shell.
 *
 * Behavеves the worker as a child process with a stubbed playwright-core
 * (connectOverCDP) and preloaded global browser primitives (location,
 * localStorage, fetch, WebSocket), then drives one exec and inspects the
 * WebSocket URL the page engine opened. Offline; no daemon, no platform.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const WORKER = resolve(here, "../../adapters/huanxin/kernel-worker.cjs");

// The static BASE baked into the worker (the "old default" ingress id).
const STATIC_INGRESS = "68b329";
// An authoritative per-env ingress id the platform's detail API would return.
const PER_ENV_INGRESS = "abc123def45678";
const PROJECT = "21b4208dde424e96b159362ef49c9c96";
const ENV_ID = "dl-9a5a098accce31c28cf4c6ca23391341";
const JUPYTER_URL = `https://aihuanxin.cn/kunlun/ingress/${PER_ENV_INGRESS}/${PROJECT}/${ENV_ID}-0/lab`;

/** Spawn the worker once, run one exec, resolve its response + opened WS urls. */
function runOneExec(): Promise<{ response: any; wsUrls: string[] }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const dir = mkdtempSync(join(tmpdir(), "hx-worker-ws-"));
    const wslog = join(dir, "wslog.json");
    const preload = join(dir, "preload.cjs");
    const playwright = join(dir, "stub-playwright.cjs");

    writeFileSync(
      preload,
      `const fs = require('fs');
const WSLOG = process.env.HX_TEST_WSLOG;
const JUPYTER = process.env.HX_TEST_JUPYTER_URL;
const openedUrls = [];
globalThis.location = { origin: 'https://aihuanxin.cn', search: 'projectId=${PROJECT}&poolId=6', hash: '' };
const store = {};
globalThis.localStorage = {
  get length() { return Object.keys(store).length; },
  key: (i) => Object.keys(store)[i] ?? null,
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
};
globalThis.window = globalThis;
class FakeWS {
  constructor(url) {
    openedUrls.push(url);
    // Persist synchronously on open: the worker is SIGKILLed at test teardown,
    // so process 'exit' handlers never flush a buffered array.
    try { fs.writeFileSync(WSLOG, JSON.stringify(openedUrls)); } catch {}
    this.readyState = 0;
    setTimeout(() => { this.readyState = 1; if (this.onopen) this.onopen(); }, 5);
  }
  send() {}
  close() {}
}
globalThis.WebSocket = FakeWS;
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  const method = (opts && opts.method) || 'GET';
  const resp = (body, status) => ({
    ok: status >= 200 && status < 300, status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  if (u.includes('/kunlun/web/develop/v1/detail')) {
    return resp({ data: { jupyterUrl: JUPYTER, status: 2 } }, 200);
  }
  if (u.includes('/api/kernels')) {
    return method === 'POST' ? resp({ id: 'k1' }, 201) : resp([], 200);
  }
  return resp({ error: 'no stub for ' + u }, 404);
};
process.on('exit', () => { try { fs.writeFileSync(WSLOG, JSON.stringify(openedUrls)); } catch {} });
`,
    );
    writeFileSync(
      playwright,
      `const fakePage = {
  isClosed: () => false,
  goto: async () => {},
  waitForTimeout: async () => {},
  evaluate: async (fn, arg) => fn(arg),
};
module.exports = { chromium: {
  connectOverCDP: async () => ({
    contexts: () => [],
    newContext: async () => ({ newPage: async () => fakePage }),
    close: async () => {},
  }),
} };
`,
    );

    const child = spawn(process.execPath, ["-r", preload, WORKER], {
      env: {
        ...process.env,
        HX_PLAYWRIGHT: playwright,
        HX_TEST_WSLOG: wslog,
        HX_TEST_JUPYTER_URL: JUPYTER_URL,
        HX_CDP_PORT: "9999",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let outBuf = "";
    const errBuf: string[] = [];
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => errBuf.push(d));

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new Error("worker timed out; stderr: " + errBuf.join("")));
    }, 30_000);

    child.stdout.on("data", (chunk: string) => {
      outBuf += chunk;
      const nl = outBuf.indexOf("\n");
      if (nl < 0) return;
      const line = outBuf.slice(0, nl);
      outBuf = outBuf.slice(nl + 1);
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.id !== 1) return;
      clearTimeout(timer);
      child.kill("SIGKILL");
      let wsUrls: string[] = [];
      try {
        wsUrls = JSON.parse(readFileSync(wslog, "utf8"));
      } catch {}
      rmSync(dir, { recursive: true, force: true });
      if (errBuf.length) {
        // Worker diagnostics are forwarded on stderr; ignore noise, keep errors.
      }
      resolvePromise({ response: msg, wsUrls });
    });

    child.stdin.write(JSON.stringify({ id: 1, op: "exec", code: "1+1", timeoutMs: 1000 }) + "\n");
  });
}

test("kernel worker: Jupyter channels WebSocket uses the resolved per-env ingress base", async () => {
  const { response, wsUrls } = await runOneExec();
  // The exec reached a kernel: it resolved the env's channel socket. A worker
  // that could not resolve anything fails the request entirely.
  assert.equal(response.id, 1, `worker must answer our request (got ${JSON.stringify(response)})`);
  assert.equal(typeof response.ok, "boolean");
  assert.ok(wsUrls.length >= 1, `worker must open a channels WebSocket (got: ${JSON.stringify(wsUrls)})`);
  const url = wsUrls[0];
  assert.ok(url.startsWith("wss://"), `channels url must be wss, got ${url}`);
  assert.ok(url.includes(`/kunlun/ingress/${PER_ENV_INGRESS}/`), `channels url must use the per-env ingress ${PER_ENV_INGRESS}, got ${url}`);
  assert.ok(!url.includes(STATIC_INGRESS), `channels url must NOT use the static BASE ingress ${STATIC_INGRESS}, got ${url}`);
  assert.ok(url.includes("/api/kernels/k1/channels"), `channels url must target the resolved kernel, got ${url}`);
});
