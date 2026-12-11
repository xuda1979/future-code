/**
 * Regression: on the stdin-EOF exit path (parent MCP process died — often by
 * SIGTERM, which Bun does NOT surface to process.once('exit'), verified
 * 2026-12-11), the worker must DELETE its remote Jupyter kernel before it
 * closes the page and exits.
 *
 * Why this matters (hours/days scale): closing the CDP page only drops the
 * kernel's websocket (connections→0); the kernel itself persists server-side as
 * an idle orphan. The graceful dispose()/{op:'drop'} path deletes it, but that
 * path is skipped when the parent is signal-killed. The only other pruneStale
 * call runs on kernel-cap pressure in createKernel, so without this the orphan
 * accumulates against the shared per-env kernel cap across sessions/monitoring,
 * pushing 'kernel create' into 409/cap-503s.
 *
 * Reproduced offline: HX_PLAYWRIGHT points at a fake playwright-core whose
 * page.evaluate records when the worker's drop call reaches the page and whose
 * page.close records the tab close. We drive the real worker through one
 * ensurePage (kprobe) then close stdin to trigger exitNow(). Assert the drop
 * (kernel delete) is recorded BEFORE page.close.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const workerScript = join(here, "..", "..", "adapters", "huanxin", "kernel-worker.cjs");

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

test("kernel worker: stdin-EOF exit deletes the remote kernel before closing the page", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-worker-exitdrop-"));
  const pwDir = join(dir, "fake-playwright");
  mkdirSync(pwDir, { recursive: true });
  const logPath = join(dir, "calls.log");
  writeFileSync(logPath, "");

  // Fake playwright-core. page.evaluate inspects the function source: when the
  // worker calls K.drop (the in-page kernel DELETE), the source contains
  // '__hxw' and '.drop' — record 'kernel.drop'. page.close records the tab
  // close. This models the observable side effects of the real in-page calls.
  writeFileSync(
    join(pwDir, "index.js"),
    `const fs = require('fs');
const LOG = process.env.HX_FAKE_PW_LOG;
function log(s){ try { fs.appendFileSync(LOG, s + '\\n'); } catch {} }
function makePage(){
  let closed = false;
  return {
    isClosed: () => closed,
    close: async () => { closed = true; log('page.close'); },
    goto: async () => {},
    waitForTimeout: async () => {},
    evaluate: async (fn) => {
      const src = typeof fn === 'function' ? fn.toString() : String(fn);
      if (src.includes('__hxw') && src.includes('drop')) log('kernel.drop');
      return {};
    },
  };
}
const chromium = {
  connectOverCDP: async () => {
    const page = makePage();
    const ctx = { newPage: async () => page };
    return {
      contexts: () => [ctx],
      newContext: async () => ctx,
      close: async () => log('browser.close'),
    };
  },
};
module.exports = { chromium };
`,
  );

  try {
    const child = spawn(process.execPath, [workerScript], {
      env: {
        ...process.env,
        HX_PLAYWRIGHT: pwDir,
        HX_FAKE_PW_LOG: logPath,
        HX_CDP_PORT: "9224",
        HX_ENV_ID: "dl-test",
        HX_ENV_NAME: "ASITEST",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let buf = "";
    const gotReply = new Promise<void>((res) => {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        buf += d;
        if (buf.includes("\n")) res();
      });
    });
    // kprobe calls ensurePage (which newPage()s) and awaits page.evaluate.
    child.stdin.write(JSON.stringify({ id: 1, op: "kprobe" }) + "\n");
    await Promise.race([gotReply, sleep(10_000)]);

    // Parent-death path: stdin EOF -> closing -> exitNow (same as SIGTERM).
    child.stdin.end();
    await new Promise<void>((res) => {
      if (child.exitCode !== null) return res();
      child.once("exit", () => res());
      setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        res();
      }, 5_000);
    });

    assert.ok(existsSync(logPath), "log file must exist");
    const log = readFileSync(logPath, "utf8");
    const dropIdx = log.indexOf("kernel.drop");
    const pageCloseIdx = log.indexOf("page.close");
    assert.notEqual(dropIdx, -1, `the remote kernel must be deleted on EOF exit (log=${JSON.stringify(log)})`);
    assert.notEqual(pageCloseIdx, -1, `page.close must still run (log=${JSON.stringify(log)})`);
    assert.ok(
      dropIdx < pageCloseIdx,
      `kernel drop must precede page.close so the DELETE lands before the tab/socket goes away (log=${JSON.stringify(log)})`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
