/**
 * Regression: the worker must CLOSE its dedicated CDP page on graceful
 * shutdown, not just disconnect the browser.
 *
 * kernel-worker.cjs connects to a SHARED, long-lived daemon browser via
 * chromium.connectOverCDP and creates a dedicated tab with ctx.newPage().
 * browser.close() over a connectOverCDP connection only DISCONNECTS from that
 * browser; it does NOT close the tabs we created. Without an explicit
 * page.close(), every worker recycle (idle timeout, session end) orphans a
 * heavy kl-web SPA tab in the long-lived daemon browser, accumulating over
 * hours/days of monitoring (observed live 2026-12-10: ASI4 had 19 tabs,
 * ASI2 had 13).
 *
 * Reproduced offline: HX_PLAYWRIGHT points at a fake playwright-core whose
 * page.close()/browser.close() append to a log file. We drive the real worker
 * through one ensurePage (kprobe) then close stdin to trigger the graceful
 * exitNow(). With the fix the log records page.close BEFORE browser.close;
 * without it page.close never runs and the tab leaks.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";

const here = dirname(fileURLToPath(import.meta.url));
const workerScript = join(here, "..", "..", "adapters", "huanxin", "kernel-worker.cjs");

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

test("kernel worker: graceful shutdown closes the dedicated page (no tab leak)", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hx-worker-pageclose-"));
  const pwDir = join(dir, "fake-playwright");
  mkdirSync(pwDir, { recursive: true });
  const logPath = join(dir, "calls.log");
  writeFileSync(logPath, "");

  // Fake playwright-core: chromium.connectOverCDP returns a browser whose page
  // records close() calls to the log. page.evaluate resolves {} (the worker's
  // installClient + kprobe both just await it; we never run real in-page code).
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
    evaluate: async () => ({}),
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

    // Graceful shutdown path the parent uses: stdin EOF -> closing -> exitNow.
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
    const pageCloseIdx = log.indexOf("page.close");
    const browserCloseIdx = log.indexOf("browser.close");
    assert.notEqual(pageCloseIdx, -1, `page.close must run on shutdown (log=${JSON.stringify(log)})`);
    assert.notEqual(browserCloseIdx, -1, `browser.close must run (log=${JSON.stringify(log)})`);
    assert.ok(
      pageCloseIdx < browserCloseIdx,
      `page.close must precede browser.close so the tab closes before the CDP disconnect (log=${JSON.stringify(log)})`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
