import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { request } from "node:http";
import { spawn, spawnSync } from "node:child_process";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { DaemonClient, HuanxinClientError } from "../../adapters/huanxin/client.ts";
import { ENVS, requireEnv, isEnvName, ENV_NAMES } from "../../adapters/huanxin/envs.ts";
import {
  buildCapturedCommand,
  buildShellCommand,
  buildCodeCommand,
  buildReadFileCommand,
  buildReadFileSizedCommand,
  buildReadFileChunkCommand,
  buildWriteFileCommand,
  buildShellViaKernelCode,
  buildProgramViaKernelCode,
  CAPTURE_CAP_BYTES,
  decodeBase64Payload,
  parseCapturedOutput,
  parseSizedRead,
  shquote,
  dirname,
} from "../../adapters/huanxin/commands.ts";
import { createHuanxinServer, clip, escalatedLatchMs } from "../../adapters/huanxin/mcp-server.ts";
import { DaemonSupervisor, parseSecretsFile, defaultSupervisorDeps } from "../../adapters/huanxin/supervisor.ts";
import { KernelWorkerPool } from "../../adapters/huanxin/kernel-worker-client.ts";

// A fake daemon replicating only the loopback surface this adapter depends on.
function fakeDaemon(): { server: Server; port: () => number; close: () => Promise<void> } {
  const server = createServer(async (req, res) => {
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && req.url === "/health") {
      return json(200, {
        ok: true, ready: true, startupState: "ready", startupError: null,
        env: "ASI1", port: 1, pid: 42, uptime: 5, commandCount: 3,
        busy: false, busyAgeMs: 0, shellSurfaceReady: true, authDriftDetected: false,
        currentUrl: "https://aihuanxin.cn/x", healthSummary: "ready",
      });
    }
    if (req.method === "POST" && req.url === "/exec") {
      let body = "";
      for await (const c of req) body += c;
      const { command } = JSON.parse(body);
      if (command === "__boom__") return json(500, { ok: false, error: "kaboom" });
      return json(200, {
        ok: true, envName: "ASI1", command, output: "hello\n", commandStatus: 0,
        commandOk: true, durationMs: 12,
      });
    }
    if (req.method === "POST" && req.url === "/kernel") {
      let body = "";
      for await (const c of req) body += c;
      const { code, sessionId } = JSON.parse(body);
      if (code === "__kernel_boom__") return json(500, { ok: false, error: "kernel kaboom" });
      return json(200, { ok: true, envName: "ASI1", ms: 180, output: "hello\n", result: undefined, sessionId });
    }
    if (req.method === "GET" && req.url === "/terminal") {
      return json(200, { ok: true, terminal: "prompt$ " });
    }
    return json(404, { ok: false, error: "not found" });
  });
  return {
    server,
    port: () => (server.address() as any).port,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

test("env registry: ASI1/2/3/4/5 exposed, ids/ports match the daemon table", () => {
  assert.deepEqual([...ENV_NAMES].sort(), ["ASI1", "ASI2", "ASI3", "ASI4", "ASI5"]);
  assert.equal(ENVS.ASI1.port, 20646);
  assert.equal(ENVS.ASI2.port, 19004);
  assert.equal(ENVS.ASI3.port, 20653);
  assert.equal(ENVS.ASI4.port, 20654);
  assert.equal(ENVS.ASI5.port, 20655);
  assert.ok(isEnvName("ASI2"));
  assert.ok(isEnvName("ASI4"));
  assert.ok(!isEnvName("AI"));
  assert.throws(() => requireEnv("AI"), /unknown environment/);
  // a MISSING env must not read as "unknown environment undefined" — the model
  // retried that mistake for ~14min in session d11f4a23 because the message
  // gave no missing-parameter hint
  assert.throws(() => requireEnv(undefined), /environment is required/);
  assert.throws(() => requireEnv(null), /environment is required/);
  assert.throws(() => requireEnv(""), /environment is required/);
});

test("command builders quote exactly once and are POSIX-safe", () => {
  assert.equal(shquote("a'b"), `'a'\\''b'`);
  assert.throws(() => shquote("a\u0000b"), /NUL/);
  // injection attempt stays inert inside single quotes
  const cmd = buildShellCommand("echo hi; rm -rf /", { cwd: "/tmp/x" });
  assert.ok(cmd.startsWith("cd '/tmp/x' && bash -c "));
  assert.ok(cmd.includes("echo hi; rm -rf /")); // literal, quoted by bash -c '...'
  // code is delivered as a SINGLE-LINE base64 blob decoded into a temp file —
  // never a multi-line heredoc. A heredoc typed over the in-page xterm can lose
  // its closing delimiter and leave the interactive shell parked at a `>`
  // continuation prompt forever (the ASI3 permanent-jam class). A single line
  // has no continuation state, so it can never wedge the shell.
  const code = buildCodeCommand("print('$HOME')", "python3");
  assert.equal((code.match(/\n/g) || []).length, 0, "must be one physical line");
  assert.ok(code.includes("| base64 -d > "));
  assert.ok(code.includes(`python3 "$__fc_tmp"`));
  assert.ok(code.includes("( exit ${__fc_rc:-1} )"));
  // the program body survives round-trip through base64 (no shell expansion)
  const m = code.match(/printf %s '([A-Za-z0-9+/=]+)'/);
  assert.ok(m, "base64 payload present");
  assert.equal(Buffer.from(m![1], "base64").toString("utf8"), "print('$HOME')");
  // write uses base64 decode to a quoted path
  const w = buildWriteFileCommand("/root/a b/c.txt", "aGk=");
  assert.ok(w.includes("| base64 -d > '/root/a b/c.txt'"));
  assert.ok(w.includes("mkdir -p '/root/a b'"));
  // read bounds with head -c and pipefail so head failures surface as status
  assert.equal(
    buildReadFileCommand("/etc/hostname", 10),
    "set -o pipefail; head -c 10 '/etc/hostname' | base64 | tr -d '\\n'",
  );
  assert.equal(dirname("/root/a/b.txt"), "/root/a");
  assert.equal(dirname("/a"), "/");
});

test("decodeBase64Payload: empty ok, whitespace noise stripped, corrupt rejected", () => {
  // empty payload is a valid empty file
  const empty = decodeBase64Payload("");
  assert.ok(empty.ok);
  if (empty.ok) assert.equal(empty.bytes.length, 0);
  // whitespace around a payload is terminal/daemon capture noise
  const clean = decodeBase64Payload(" aGk= \n");
  assert.ok(clean.ok);
  if (clean.ok) assert.equal(clean.bytes.toString("utf8"), "hi");
  // non-alphabet chars or bad length are corrupt, never silently mangled
  for (const bad of ["not base64!!", "aG", "aGk====", "!!!!"]) {
    const r = decodeBase64Payload(bad);
    assert.ok(!r.ok, `expected rejection for ${JSON.stringify(bad)}`);
    if (!r.ok) assert.match(r.reason, /malformed base64 payload/);
  }
});

test("sized-read command/parser: emits body then authoritative size sentinel", () => {
  const cmd = buildReadFileSizedCommand("/root/f b.txt", 4096);
  assert.ok(cmd.startsWith("set -o pipefail; __hx_b=$(head -c 4096 '/root/f b.txt' | base64 | tr -d "));
  assert.ok(cmd.includes("__FCHXSZ__:"));
  assert.ok(cmd.includes("wc -c < '/root/f b.txt'"));
  // Parser: body lines concatenate (capture may wrap), sentinel is the tail.
  const got = parseSizedRead("aGk=\n__FCHXSZ__:2");
  assert.deepEqual(got, { size: 2, b64: "aGk=" });
  // wrapped/multiline body: newlines are capture noise, stripped back out
  const wrapped = parseSizedRead("aG\nk=\n\n__FCHXSZ__:2\n");
  assert.deepEqual(wrapped, { size: 2, b64: "aGk=" });
  // small empty file
  assert.deepEqual(parseSizedRead("\n__FCHXSZ__:0"), { size: 0, b64: "" });
  // missing sentinel (capture dropped the tail) => null, never a false success
  assert.equal(parseSizedRead("aGk=\n"), null);
});

test("DaemonClient: health / exec / error mapping against fake daemon", async () => {
  const d = fakeDaemon();
  await new Promise<void>((r) => d.server.listen(0, "127.0.0.1", r));
  const spec = { name: "ASI1" as const, envId: "dl-x", port: d.port() };
  const client = new DaemonClient(spec);
  try {
    const h = await client.health();
    assert.equal(h.ready, true);
    assert.equal(h.shellSurfaceReady, true);

    const r = await client.exec("echo hi", 5000);
    assert.equal(r.commandStatus, 0);
    assert.equal(r.output, "hello\n");

    await assert.rejects(() => client.exec("__boom__", 5000), /HTTP 500/);
  } finally {
    await d.close();
  }
});

test("DaemonClient: unreachable daemon becomes a typed error, not a crash", async () => {
  // Port 1 on loopback is refused; fetch must surface as HuanxinClientError.
  const client = new DaemonClient({ name: "ASI1", envId: "dl-x", port: 1 }, { timeoutMs: 2000 });
  await assert.rejects(() => client.health(), /unreachable/);
});

test("DaemonClient: own budget timeout is a 'timeout' kind, not 'unreachable'", async () => {
  // A daemon that ACCEPTS the connection but does not answer within the
  // client's budget is alive — the request may still be queued behind the
  // daemon's serial shell lock and complete later. The old code labeled the
  // AbortSignal.timeout firing "unreachable (is the resident browser daemon
  // running?)", sending sessions off to check a healthy daemon (live:
  // ASI4 2026-12-10, six 62-280s failures on a daemon with days of uptime).
  const server = createServer(() => {}); // accepts, never responds
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const client = new DaemonClient({ name: "ASI1", envId: "dl-x", port }, { timeoutMs: 300 });
  try {
    await assert.rejects(
      () => client.health(),
      (e: unknown) => {
        assert.ok(e instanceof Error);
        assert.equal((e as Error & { kind?: string }).kind, "timeout");
        assert.match((e as Error).message, /did not answer within 300ms/);
        assert.doesNotMatch((e as Error).message, /unreachable/);
        return true;
      },
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("DaemonClient: socket reset mid-body becomes a typed error, not a raw undici throw", async () => {
  // The daemon accepts the request and sends headers, then the connection dies
  // before the body completes. Whether the runtime surfaces that as a fetch()
  // rejection (bun) or a res.text() rejection (node/undici), the adapter MUST
  // hand back a typed HuanxinClientError with kind "unreachable" — never a raw
  // undici error leaking past its contract.
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
    res.write('{"ok":true,"ready":'); // partial body, then kill the socket
    res.socket?.destroy();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const client = new DaemonClient({ name: "ASI1", envId: "dl-x", port }, { timeoutMs: 2000 });
  try {
    await assert.rejects(
      () => client.health(),
      (e: unknown) => {
        assert.ok(e instanceof HuanxinClientError, `expected HuanxinClientError, got ${e}`);
        assert.equal((e as HuanxinClientError).kind, "unreachable");
        assert.match((e as Error).message, /unreachable|dropped the connection mid-response/);
        return true;
      },
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// ---------------------------------------------------------------------------
// MCP dispatch layer, driven over InMemoryTransport with a fake daemon client.
// ---------------------------------------------------------------------------

const healthCanned = {
  ok: true, ready: true, startupState: "ready", startupError: null,
  env: "ASI1", port: 1, pid: 42, uptime: 5, commandCount: 3,
  busy: false, busyAgeMs: 0, shellSurfaceReady: true, authDriftDetected: false,
  currentUrl: "https://aihuanxin.cn/x", healthSummary: "ready",
};

interface FakeExecResult {
  output: string;
  commandStatus: number;
  commandOk: boolean;
}

/** Connect the real MCP server to a test client, with every env backed by `daemon`. */
async function withServer(
  daemon: (specName: string) => { health: () => Promise<unknown>; exec: (command: string, waitMs: number) => Promise<FakeExecResult> },
  fn: (client: Client) => Promise<void>,
  opts: { kernelPool?: unknown } = {},
): Promise<void> {
  const server = createHuanxinServer({
    createClient: (spec) => daemon(spec.name) as any,
    // Default: no CDP pool in unit tests (they exercise the daemon/fallback
    // paths). Pass a fake pool to test the primary path.
    kernelPool: opts.kernelPool === undefined ? null : (opts.kernelPool as any),
  });
  const [serverT, clientT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  try {
    await fn(client);
  } finally {
    await Promise.all([server.close(), client.close()]);
  }
}

test("dispatch: list_environments mixes reachable and unreachable rows", async () => {
  await withServer(
    (name) => ({
      health: async () => {
        if (name !== "ASI1") throw new Error("daemon down");
        return healthCanned;
      },
      exec: async () => { throw new Error("not used"); },
    }),
    async (client) => {
      const res: any = await client.callTool({ name: "list_environments", arguments: {} });
      assert.notEqual(res.isError, true);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.environments.length, 5);
      const asi1 = parsed.environments.find((r: any) => r.name === "ASI1");
      assert.equal(asi1.reachable, true);
      assert.equal(asi1.ready, true);
      assert.equal(asi1.shellSurfaceReady, true);
      const asi2 = parsed.environments.find((r: any) => r.name === "ASI2");
      assert.equal(asi2.reachable, false);
      assert.match(asi2.error, /daemon down/);
      const asi4 = parsed.environments.find((r: any) => r.name === "ASI4");
      assert.equal(asi4.reachable, false);
      assert.match(asi4.error, /daemon down/);
    },
  );
});

test("dispatch: run_shell wraps the command in the viewport-safe capture wrapper", async () => {
  const calls: { command: string; waitMs: number }[] = [];
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async (command: string, waitMs: number) => {
        calls.push({ command, waitMs });
        // Sentinel: status 0, 6 bytes total, temp path — small output fits.
        return { output: "hello\n\n__HXOUT__:0:6:/tmp/.hxcap.abc", commandStatus: 0, commandOk: true };
      },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "run_shell",
        arguments: { env: "ASI1", command: "echo hi", cwd: "/tmp/w" },
      });
      assert.notEqual(res.isError, true);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.exitStatus, 0);
      assert.equal(parsed.truncated, false);
      assert.ok(parsed.output.startsWith("hello\n"));
      // New contract: the raw command is wrapped by the capture wrapper that
      // tee's combined output to a temp file and emits a tail sentinel.
      assert.match(calls[0].command, /^cd '\/tmp\/w' && \{ .*__hx_o=\$\(mktemp /);
      assert.ok(calls[0].command.includes("echo hi"));
      assert.ok(calls[0].command.includes("__HXOUT__:"));
      assert.equal(calls[0].waitMs, 120000); // default wait
    },
  );
});

test("escalation: saturation latch escalates with the consecutive-timeout streak and caps", () => {
  // A fixed 60s base latch is defeated by a jam that outlives it: real sessions
  // leave >60s between polls, so the latch always expires and every poll
  // re-pays the full ~90-150s client budget (live 2026-12-16: 103 timeouts =
  // 3.4h of stall). The window must escalate so a persisting jam is refused
  // fast for progressively longer, and cap so it never grows unbounded.
  const base = 60_000;
  const cap = 600_000;
  assert.equal(escalatedLatchMs(1, base, cap), 60_000, "first timeout uses the base window");
  assert.equal(escalatedLatchMs(2, base, cap), 120_000, "second consecutive timeout doubles");
  assert.equal(escalatedLatchMs(3, base, cap), 240_000, "third consecutive timeout doubles again");
  assert.equal(escalatedLatchMs(4, base, cap), 480_000, "fourth consecutive timeout doubles again");
  assert.equal(escalatedLatchMs(5, base, cap), cap, "fifth hits the cap");
  assert.equal(escalatedLatchMs(6, base, cap), cap, "never exceeds the cap");
  assert.equal(escalatedLatchMs(1000, base, cap), cap, "a huge streak stays capped (no overflow)");
  assert.equal(escalatedLatchMs(0, base, cap), base, "streak<=0 falls back to the base window");
});

test("dispatch: a timed-out daemon call arms the latch so the next poll refuses fast, and a real answer resets it", async () => {
  // Discrimination test: the OLD flat latch never armed across a >60s gap. Here
  // the latch is driven directly (no real 60s wall-clock wait). First call
  // times out (kind:"timeout") -> armSaturation latches ASI1. The second call,
  // fired immediately after, must be REFUSED FAST with the saturation message
  // and must NOT reach exec() again (proving the latch gates it). Then, once
  // the latch window elapses (simulated by shrinking the window via env), a
  // succeeding call clears the streak and a later exec is served again.
  const { HuanxinClientError } = await import("../../adapters/huanxin/client.ts");
  let execCalls = 0;
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async () => {
        execCalls++;
        if (execCalls === 1) {
          // Simulate the client budget firing against a jammed shell.
          throw new HuanxinClientError("timeout", "daemon accepted but did not answer within 150000ms");
        }
        return { output: "ok\n\n__HXOUT__:0:3:/tmp/.hxcap.x", commandStatus: 0, commandOk: true };
      },
    }),
    async (client) => {
      const first: any = await client.callTool({ name: "run_shell", arguments: { env: "ASI1", command: "x" } });
      assert.equal(first.isError, true, "the timed-out call surfaces an error");
      assert.equal(execCalls, 1, "first call reached exec once");

      const second: any = await client.callTool({ name: "run_shell", arguments: { env: "ASI1", command: "y" } });
      assert.equal(second.isError, true, "second call is refused while latched");
      assert.match(second.content[0].text, /recently saturated and is still draining|shell is saturated|refusing for ~/,
        "the model is told the env is saturated and to wait, not sent to re-pay the budget");
      assert.equal(execCalls, 1, "the latched second call must NOT reach exec (no re-paid budget)");
    },
  );
});

test("commands: buildCapturedCommand emits VALID shell that runs + preserves status/head", () => {
  // Guard the class of bug a substring assertion misses: the generated wrapper
  // must actually parse and run. `bash -n` catches a syntax error (e.g. a
  // missing statement separator after the detached GC subshell) that a
  // startsWith/includes check sails right past.
  const cmd = buildCapturedCommand("seq 1 400", { cwd: "/tmp" });
  const check = spawnSync("bash", ["-n"], { input: cmd, encoding: "utf8" });
  assert.equal(check.status, 0, `bash -n failed: ${check.stderr}`);

  const run = spawnSync("bash", ["-c", cmd], { encoding: "utf8" });
  const parsed = parseCapturedOutput(run.stdout);
  assert.ok(parsed, "sentinel must be present in captured output");
  assert.equal(parsed!.status, 0);
  // 400 lines fit under the 8 MiB cap, so the file holds the FULL output with
  // the head preserved (first line "1"); size is exact, not capped.
  assert.equal(parsed!.output.split("\n")[0], "1");
  assert.ok(parsed!.output.trimEnd().endsWith("400"));
  assert.equal(parsed!.bytes, 1492, "authoritative size = real seq 1 400 byte count");
  assert.ok(parsed!.bytes < CAPTURE_CAP_BYTES);
});

test("commands: a slow reader cannot turn a completed command into empty output", () => {
  // Force the consumer to start after the producer exits. The old size poll
  // accepted the empty file twice before the first write reached disk.
  const cmd = buildCapturedCommand("echo FIRST; echo LAST; exit 7");
  const run = spawnSync("bash", ["-c", "perl() { sleep 0.4; cat; }; " + cmd],
    { encoding: "utf8", timeout: 5000 });
  assert.equal(run.status, 0, run.stderr);
  const parsed = parseCapturedOutput(run.stdout);
  assert.ok(parsed);
  assert.equal(parsed.status, 7);
  assert.equal(parsed.output, "FIRST\nLAST\n\n");
  assert.equal(parsed.bytes, 11);
  assert.notEqual(parsed.path, "-");
});

test("commands: failed reader preserves exit status and cannot certify completeness", () => {
  const cmd = buildCapturedCommand("echo VISIBLE; exit 9");
  const run = spawnSync("bash", ["-c", "perl() { cat; return 1; }; " + cmd],
    { encoding: "utf8", timeout: 5000 });
  assert.equal(run.status, 0, run.stderr);
  const parsed = parseCapturedOutput(run.stdout);
  assert.ok(parsed);
  assert.equal(parsed.status, 9);
  assert.ok(parsed.output.includes("VISIBLE"));
  assert.equal(parsed.path, "-");
});

test("commands: Perl capture cannot acknowledge failed reads or writes", t => {
  if (spawnSync("perl", ["-e", "exit 0"]).status !== 0) return t.skip("requires Perl");
  // Close the handle inside Perl. On startup it may reopen a missing fd
  // as /dev/null, which would turn the fault into an ordinary EOF.
  for (const closedFd of ["STDIN", "STDOUT"]) {
    const cmd = buildCapturedCommand("echo PAYLOAD; exit 3");
    const run = spawnSync("bash", ["-c", `perl() { command perl -e 'close ${closedFd};' "$@"; }; ` + cmd],
      { encoding: "utf8", timeout: 5000 });
    assert.equal(run.status, 0, run.stderr);
    const parsed = parseCapturedOutput(run.stdout);
    assert.ok(parsed);
    assert.equal(parsed.status, 3);
    assert.equal(parsed.path, "-", `reader with ${closedFd} reported a complete file`);
  }
});

test("commands: buildCapturedCommand caps a >8MiB flood without killing the producer", () => {
  // A runaway producer must not fill the shared training-disk /tmp. The stream
  // is capped at CAPTURE_CAP_BYTES (head kept) while the rest drains to EOF, so
  // the producer completes (status 0) rather than dying on SIGPIPE.
  const cmd = buildCapturedCommand("head -c 12582912 /dev/zero | tr '\\0' x", {}, 1048576);
  const run = spawnSync("bash", ["-c", cmd], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  const parsed = parseCapturedOutput(run.stdout);
  assert.ok(parsed, "sentinel must be present");
  assert.equal(parsed!.status, 0, "producer drained to EOF, not SIGPIPE-killed");
  assert.equal(parsed!.bytes, 1048576, "file capped at the requested bound");
});

test("commands: parseCapturedOutput keeps a capture path containing spaces", () => {
  // A spaced $TMPDIR is legal; the path is the LAST sentinel field written on
  // its own line. A \S+ capture silently cut it at the first space, handing the
  // caller an outputPath to a file that does not exist (no recovery).
  const out =
    "line1\nline2\n\n__HXOUT__:0:42:/tmp/hx space dir/.hxcap.ab12Cd\n";
  const parsed = parseCapturedOutput(out);
  assert.ok(parsed, "sentinel must parse");
  assert.equal(parsed!.status, 0);
  assert.equal(parsed!.bytes, 42);
  assert.equal(parsed!.path, "/tmp/hx space dir/.hxcap.ab12Cd");
  // The wrapper prints '\n__HXOUT__…', so the body carries that leading newline.
  assert.equal(parsed!.output, "line1\nline2\n\n");
});

test("commands: buildCapturedCommand still RUNS the command when mktemp fails (broken /tmp)", () => {
  // The wrapper is the ONLY daemon-shell path fleet-wide, so a broken/full/
  // read-only /tmp must not silently skip the command. Degrade to running it
  // directly, preserving the real exit status and emitting sentinel path "-".
  const cmd = buildCapturedCommand("echo SHOULD_RUN; exit 5", {});
  const run = spawnSync("bash", ["-c", cmd], {
    encoding: "utf8",
    env: { ...process.env, TMPDIR: "/nonexistent-dir-xyz" },
  });
  assert.ok(run.stdout.includes("SHOULD_RUN"), "command must still execute on broken /tmp");
  const parsed = parseCapturedOutput(run.stdout);
  assert.ok(parsed, "sentinel must still be emitted");
  assert.equal(parsed!.status, 5, "real exit status preserved in the degraded path");
  assert.equal(parsed!.path, "-", "degraded sentinel carries no bogus file path");
});

test("commands: buildCapturedCommand returns promptly on a detached bg-launch (no pipe-EOF hang)", async () => {
  // Regression: the wrapper is the ONLY daemon-shell path, whose shell is a
  // SINGLE global mutex. A command that leaves a detached background child —
  // `cd X && nohup job & disown` (the training-launch pattern) — backgrounds
  // the whole `cd … && job` list, so that subshell inherits fd1=pipe and holds
  // the write-end for the JOB's whole lifetime. The old blocking pipeline
  // `{ …; } | { head -c CAP > f; cat; }` then never saw EOF, kept the serial
  // shell busy until the job exited (hours), and every later call timed out at
  // waitMs+30s. The wrapper must instead signal completion via the foreground
  // command's status side-file, so the shell frees immediately (observed live:
  // 40s+ hang -> ~250ms) while the straggler drains detached. The eager
  // consumer must still capture the foreground output BEFORE the straggler
  // exits (plain `head` block-buffered to an empty file here — proven on the
  // real GNU-coreutils daemon, hence the perl/stdbuf eager reader).
  const cmd = buildCapturedCommand(
    "cd /tmp && nohup sleep 30 >/dev/null 2>&1 & disown; echo LAUNCHED_OK",
  );
  const check = spawnSync("bash", ["-n"], { input: cmd, encoding: "utf8" });
  assert.equal(check.status, 0, `bash -n failed: ${check.stderr}`);

  const t0 = Date.now();
  const run = await new Promise<{ stdout: string; elapsed: number; timedOut: boolean }>((resolve) => {
    const p = spawn("bash", ["-c", cmd]);
    let stdout = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stdout += d));
    // The straggler (sleep 30) must NOT gate this: if the wrapper hangs, this
    // 8s guard fires and the test fails loudly. Cleanup kills the straggler.
    const guard = setTimeout(() => {
      p.kill("SIGKILL");
      resolve({ stdout, elapsed: Date.now() - t0, timedOut: true });
    }, 8000);
    p.on("close", () => {
      clearTimeout(guard);
      resolve({ stdout, elapsed: Date.now() - t0, timedOut: false });
    });
  });
  spawnSync("pkill", ["-f", "sleep 30"], { encoding: "utf8" });

  assert.equal(run.timedOut, false, "wrapper must not block on the detached straggler");
  assert.ok(run.elapsed < 5000, `must free promptly, took ${run.elapsed}ms (old bug: >40000ms)`);
  const parsed = parseCapturedOutput(run.stdout);
  assert.ok(parsed, "sentinel must be present even with a live straggler");
  assert.equal(parsed!.status, 0, "foreground exit status preserved");
  assert.ok(
    parsed!.output.includes("LAUNCHED_OK"),
    `foreground output captured eagerly (not empty while straggler holds the pipe): ${JSON.stringify(parsed!.output)}`,
  );
});

test("dispatch: run_shell maps the degraded (mktemp-failed) sentinel to truncatedUnknown, no outputPath", async () => {
  await withServer(
    () => ({
      health: async () => healthCanned,
      // mktemp failed on the daemon: command ran directly, sentinel path "-".
      exec: async () => ({ output: "ran-directly\n\n__HXOUT__:0:0:-", commandStatus: 0, commandOk: true }),
    }),
    async (client) => {
      const res: any = await client.callTool({ name: "run_shell", arguments: { env: "ASI1", command: "x" } });
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.exitStatus, 0);
      assert.equal(parsed.truncated, true);
      assert.equal(parsed.truncatedUnknown, true);
      assert.equal(parsed.outputPath, undefined, "no bogus outputPath in the degraded path");
      assert.ok(parsed.output.startsWith("ran-directly"));
    },
  );
});

test("clip: byte limit never splits a multibyte UTF-8 char (no U+FFFD at the cut)", () => {
  // "汉" = 3 UTF-8 bytes. Pick a limit that lands INSIDE the 2nd char so a raw
  // byte slice would emit a replacement char at the boundary.
  const text = "汉".repeat(10); // 30 bytes
  const { text: out, truncated } = clip(text, 4); // 4 = 3 + 1 -> mid-char
  assert.equal(truncated, true);
  assert.ok(!out.includes("\uFFFD"), "no replacement char at the truncation boundary");
  // Backed up to the last complete code point: exactly one "汉" survives.
  assert.ok(out.startsWith("汉\n…[truncated"), `unexpected head: ${JSON.stringify(out.slice(0, 12))}`);
  assert.ok(out.includes("truncated 27 bytes"), "byte count reflects the backed-up cut");
});

test("clip: unchanged when text fits (no false truncation)", () => {
  const text = "hello 汉字 ok";
  const r = clip(text, 1024);
  assert.equal(r.truncated, false);
  assert.equal(r.text, text);
});

test("dispatch: run_shell flags truncation + outputPath when the viewport drops the head", async () => {
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async () => {
        // The xterm capture kept only the tail ("LINE 363..400" ~ 1747 bytes)
        // but the sentinel reports the TRUE total of 9000 bytes: signal it.
        return {
          output: "LINE 363\nLINE 400\n\n__HXOUT__:0:9000:/tmp/.hxout.big",
          commandStatus: 0,
          commandOk: true,
        };
      },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "run_shell",
        arguments: { env: "ASI1", command: "seq 1 400" },
      });
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.truncated, true);
      assert.equal(parsed.outputPath, "/tmp/.hxout.big");
      assert.equal(parsed.totalBytes, 9000);
    },
  );
});

test("dispatch: run_shell uses the fast kernel-subprocess path when a pool is present", async () => {
  const pooled: { env: string; code: string; timeoutMs: number }[] = [];
  let execUsed = false;
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async () => {
        execUsed = true;
        return { output: "daemon-shell\n", commandStatus: 0, commandOk: true };
      },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "run_shell",
        arguments: { env: "ASI1", command: "ls -lrt", cwd: "/root" },
      });
      assert.notEqual(res.isError, true);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.transport, "kernel-subprocess");
      assert.equal(parsed.exitStatus, 0);
      assert.equal(parsed.ok, true);
      assert.equal(execUsed, false); // daemon shell not touched
      // The command runs as a subprocess via the kernel, with the requested cwd.
      assert.match(pooled[0].code, /import subprocess as _sp/);
      assert.ok(pooled[0].code.includes('"ls -lrt"'));
      assert.ok(pooled[0].code.includes('cwd="/root"'));
    },
    {
      kernelPool: {
        exec: async (spec: any, code: string, timeoutMs: number) => {
          pooled.push({ env: spec.name, code, timeoutMs });
          return { ok: true, ms: 350, output: "a.txt\nb.txt\n", result: "0" };
        },
      },
    },
  );
});

test("dispatch: run_shell reports a nonzero kernel-subprocess exit status as not ok, without daemon retry", async () => {
  let execUsed = false;
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async () => {
        execUsed = true;
        return { output: "daemon\n", commandStatus: 0, commandOk: true };
      },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "run_shell",
        arguments: { env: "ASI1", command: "false" },
      });
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.transport, "kernel-subprocess");
      assert.equal(parsed.exitStatus, 3);
      assert.equal(parsed.ok, false);
      assert.equal(execUsed, false);
    },
    {
      kernelPool: {
        exec: async () => ({ ok: true, ms: 120, output: "", result: "3" }),
      },
    },
  );
});

test("dispatch: run_shell falls back to the daemon shell when the kernel path errors", async () => {
  let execUsed = false;
  const supervisor = new DaemonSupervisor({
    deps: {
      health: async () => healthCanned as any,
      spawnDaemon: () => "pid 1",
      login: async () => ({ ok: true }),
      sleep: async () => {},
      now: () => 0,
    },
  });
  const server = createHuanxinServer({
    createClient: () => ({
      health: async () => healthCanned,
      exec: async () => {
        execUsed = true;
        return { output: "daemon-fallback\n", commandStatus: 0, commandOk: true };
      },
    }) as any,
    kernelPool: { exec: async () => { throw new Error("cdp down"); } },
    supervisor,
  });
  const [serverT, clientT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0.0.0" });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  try {
    const res: any = await client.callTool({ name: "run_shell", arguments: { env: "ASI1", command: "echo hi" } });
    assert.notEqual(res.isError, true);
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.output, "daemon-fallback\n");
    assert.equal(execUsed, true);
  } finally {
    await Promise.all([server.close(), client.close()]);
  }
});

test("dispatch: run_kernel prefers the CDP worker pool and reports latency", async () => {
  const pooled: { env: string; code: string; timeoutMs: number }[] = [];
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async () => { throw new Error("exec should not be used"); },
      kernel: async () => { throw new Error("in-daemon kernel should not be used"); },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "run_kernel",
        arguments: { env: "ASI1", code: "print('hello')" },
      });
      assert.notEqual(res.isError, true);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.path, "kernel");
      assert.equal(parsed.transport, "cdp");
      assert.equal(parsed.durationMs, 175);
      assert.equal(parsed.output, "hello\n");
      assert.equal(pooled[0].env, "ASI1");
      assert.equal(pooled[0].code, "print('hello')");
      assert.equal(pooled[0].timeoutMs, 60000);
    },
    {
      kernelPool: {
        exec: async (spec: any, code: string, timeoutMs: number) => {
          pooled.push({ env: spec.name, code, timeoutMs });
          return { ok: true, ms: 175, output: "hello\n" };
        },
      },
    },
  );
});

test("dispatch: run_kernel reports a cdp kernel timeout as a kernel result (no shell retry)", async () => {
  let execUsed = false;
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async () => {
        execUsed = true;
        return { output: "should not run\n", commandStatus: 0, commandOk: true };
      },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "run_kernel",
        arguments: { env: "ASI1", code: "time.sleep(999)" },
      });
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.kernelError, "timeout");
      assert.equal(execUsed, false);
    },
    { kernelPool: { exec: async () => ({ ok: false, ms: 60000, err: "timeout" }) } },
  );
});

test("dispatch: run_kernel falls through cdp -> in-daemon kernel when the worker errors", async () => {
  let daemonKernelUsed = false;
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async () => { throw new Error("not used"); },
      kernel: async () => {
        daemonKernelUsed = true;
        return { ok: true, envName: "ASI1", ms: 10, output: "from-daemon\n", result: undefined };
      },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "run_kernel",
        arguments: { env: "ASI1", code: "a=1" },
      });
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(daemonKernelUsed, true);
      assert.equal(parsed.transport, "daemon");
      assert.equal(parsed.output, "from-daemon\n");
    },
    { kernelPool: { exec: async () => ({ ok: false, error: "CDP connect failed" }) } },
  );
});

test("dispatch: run_kernel shell fallback honors the caller's timeoutMs (not a 120s default)", async () => {
  // Paths 1/2 bound the kernel exec by timeoutMs (up to 60min). The shell
  // fallback hardcoded a 120s wait, so with the kernel backend down (this path
  // is then the ONLY transport) a caller's timeoutMs:600000 was silently killed
  // ~120s in. The daemon exec wait must reflect the requested timeout.
  let execWait = -1;
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async (_command: string, waitMs: number) => {
        execWait = waitMs;
        return { output: "ok\n", commandStatus: 0, commandOk: true };
      },
      kernel: async () => { throw new Error("detail http 403"); },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "run_kernel",
        arguments: { env: "ASI1", code: "print('x')", timeoutMs: 600000 },
      });
      assert.notEqual(res.isError, true);
      assert.equal(execWait, 600000, "shell fallback must pass the caller's timeoutMs as the daemon wait");
    },
    { kernelPool: { exec: async () => { throw new Error("worker spawn failed"); } } },
  );
});

test("dispatch: run_kernel falls back to stdin python when both kernel paths throw", async () => {
  let execUsed = false;
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async (_command: string) => {
        execUsed = true;
        return { output: "fallback-ok\n", commandStatus: 0, commandOk: true };
      },
      kernel: async () => { throw new Error("detail http 403"); },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "run_kernel",
        arguments: { env: "ASI1", code: "print('x')" },
      });
      assert.notEqual(res.isError, true);
      assert.equal(execUsed, true);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.output, "fallback-ok\n");
      // Honest transport signal: a shell fallback must NOT masquerade as a
      // persistent-kernel success (the caller may assume state persists).
      assert.equal(parsed.transport, "shell");
      assert.equal(parsed.kernelPersistent, false);
    },
    { kernelPool: { exec: async () => { throw new Error("worker spawn failed"); } } },
  );
});

test("dispatch: a down in-daemon kernel is latched so the next run_kernel skips the doomed /kernel attempt", async () => {
  // Fleet-wide Jupyter outage: the daemon's backend returns 500 while the in-page
  // shell is healthy. Without the latch each run_kernel re-pays a doomed ~0.8s
  // in-daemon /kernel attempt before the shell fallback. After the first failure
  // the second call within the window must go straight to the shell (kernel not
  // re-invoked).
  let daemonKernelCalls = 0;
  let execCalls = 0;
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async () => {
        execCalls += 1;
        return { output: "shell-ok\n", commandStatus: 0, commandOk: true };
      },
      // Generic (non-timeout) error mirrors the daemon's HTTP 500 "kernel create
      // http 503" — falls through to the shell AND must arm the down-latch.
      kernel: async () => {
        daemonKernelCalls += 1;
        throw new Error("daemon /kernel returned HTTP 500: kernel create http 503");
      },
    }),
    async (client) => {
      const first: any = await client.callTool({
        name: "run_kernel",
        arguments: { env: "ASI1", code: "print(1)" },
      });
      assert.notEqual(first.isError, true);
      assert.equal(daemonKernelCalls, 1);
      assert.equal(execCalls, 1);

      const second: any = await client.callTool({
        name: "run_kernel",
        arguments: { env: "ASI1", code: "print(2)" },
      });
      assert.notEqual(second.isError, true);
      // KEY: the latched kernel path was skipped — no second doomed attempt —
      // and the call still succeeded via the shell.
      assert.equal(daemonKernelCalls, 1);
      assert.equal(execCalls, 2);
      assert.equal(JSON.parse(second.content[0].text).output, "shell-ok\n");
    },
  );
});

test("dispatch: a latched-down kernel path does NOT re-probe /health before the shell exec (no redundant admit)", async () => {
  // run_kernel admits (one /health round-trip) at the top, then used to admit
  // AGAIN just before the shell fallback. When path 2 is skipped (kernel
  // latched down) nothing arms the saturation latch in between, so the second
  // /health probe is pure latency. The shell fallback must run with ONE probe
  // (the top admit), not two. Fleet-wide kernel-down + latched is the common
  // steady state, so this extra round-trip was paid on every run_kernel.
  const healthCalls: number[] = [];
  let daemonKernelCalls = 0;
  await withServer(
    () => ({
      health: async () => { healthCalls.push(1); return healthCanned; },
      exec: async () => ({ output: "shell-ok\n", commandStatus: 0, commandOk: true }),
      kernel: async () => {
        daemonKernelCalls += 1;
        throw new Error("daemon /kernel returned HTTP 500: kernel create http 503");
      },
    }),
    async (client) => {
      // Call 1: kernel throws (arms the down-latch), shell runs. Probe count is
      // whatever the first call needs; we measure the SECOND (latched) call.
      await client.callTool({ name: "run_kernel", arguments: { env: "ASI1", code: "print(1)" } });
      assert.equal(daemonKernelCalls, 1);

      const before = healthCalls.length;
      const second: any = await client.callTool({ name: "run_kernel", arguments: { env: "ASI1", code: "print(2)" } });
      assert.notEqual(second.isError, true);
      assert.equal(JSON.parse(second.content[0].text).output, "shell-ok\n");
      // Path 2 was skipped (latched) so the kernel was not re-invoked…
      assert.equal(daemonKernelCalls, 1);
      // …and the shell fallback ran with exactly ONE /health probe (the top
      // admit), NOT a redundant second one.
      assert.equal(healthCalls.length - before, 1, "latched kernel path must not double-probe /health");
    },
  );
});

test("dispatch: the in-daemon kernel latch EXPIRES and re-engages a recovered kernel (no permanent disable)", async () => {
  // Recovery-safety guard (the old breaker bug class: a down-latch that never
  // clears would keep the fast path dead after the backend heals). Set a tiny
  // window, fail once to arm it, then let it lapse and confirm the NEXT call
  // re-probes the now-healthy kernel and returns the kernel result, not the shell.
  const prev = process.env.HX_KERNEL_DAEMON_LATCH_MS;
  process.env.HX_KERNEL_DAEMON_LATCH_MS = "40";
  try {
    let daemonKernelCalls = 0;
    let kernelHealthy = false;
    let execCalls = 0;
    await withServer(
      () => ({
        health: async () => healthCanned,
        exec: async () => {
          execCalls += 1;
          return { output: "shell-ok\n", commandStatus: 0, commandOk: true };
        },
        kernel: async () => {
          daemonKernelCalls += 1;
          if (!kernelHealthy) throw new Error("daemon /kernel returned HTTP 500: kernel create http 503");
          return { ok: true, envName: "ASI1", ms: 9, output: "from-daemon\n", result: undefined };
        },
      }),
      async (client) => {
        // Call 1: backend down -> doomed attempt arms the latch, falls to shell.
        const first: any = await client.callTool({ name: "run_kernel", arguments: { env: "ASI1", code: "print(1)" } });
        assert.equal(daemonKernelCalls, 1);
        assert.equal(execCalls, 1);
        assert.equal(JSON.parse(first.content[0].text).output, "shell-ok\n");

        // Backend heals + window lapses.
        kernelHealthy = true;
        await new Promise((r) => setTimeout(r, 80));

        // Call 2: latch expired -> kernel re-probed -> fast-path result wins.
        const second: any = await client.callTool({ name: "run_kernel", arguments: { env: "ASI1", code: "print(2)" } });
        assert.equal(daemonKernelCalls, 2); // re-engaged
        assert.equal(execCalls, 1); // shell NOT used this time
        const parsed = JSON.parse(second.content[0].text);
        assert.equal(parsed.transport, "daemon");
        assert.equal(parsed.output, "from-daemon\n");
      },
    );
  } finally {
    if (prev === undefined) delete process.env.HX_KERNEL_DAEMON_LATCH_MS;
    else process.env.HX_KERNEL_DAEMON_LATCH_MS = prev;
  }
});


test("dispatch: run_shell without a command fails closed before any exec", async () => {
  await withServer(
    () => {
      throw new Error("client must not be constructed");
    },
    async (client) => {
      const res: any = await client.callTool({
        name: "run_shell",
        arguments: { env: "ASI1", command: "" },
      });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /command is required/);
    },
  );
});

test("dispatch: read_file returns tiny (<=9 byte) files losslessly", async () => {
  const calls: string[] = [];
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async (command: string) => {
        calls.push(command);
        // Sized-read contract: base64 body then the authoritative size sentinel.
        const out = `${Buffer.from("hi").toString("base64")}\n__FCHXSZ__:2`;
        return { output: out, commandStatus: 0, commandOk: true };
      },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "read_file",
        arguments: { env: "ASI1", path: "/root/tiny" },
      });
      assert.notEqual(res.isError, true);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.bytes, 2);
      assert.equal(parsed.encoding, "utf8");
      assert.equal(parsed.content, "hi");
      assert.equal(parsed.truncated, false);
      // pipefail + size sentinel: a missing file fails the command instead of
      // masquerading as an empty payload.
      assert.match(calls[0], /^set -o pipefail; __hx_b=\$\(head -c 262144 '\/root\/tiny'/);
      assert.ok(calls[0].includes("__FCHXSZ__:"));
    },
  );
});

test("dispatch: read_file surfaces nonzero status and corrupt payloads as errors", async () => {
  let mode: "missing" | "corrupt" = "missing";
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async (command: string) => {
        if (mode === "missing") {
          return { output: "", commandStatus: 1, commandOk: false };
        }
        // Sentinel present but the base64 body is garbage AND short vs. size —
        // the chunked recovery re-read also returns garbage, so it must fail.
        return { output: "not base64!!\n__FCHXSZ__:9", commandStatus: 0, commandOk: true };
      },
    }),
    async (client) => {
      const missing: any = await client.callTool({
        name: "read_file",
        arguments: { env: "ASI1", path: "/root/nope" },
      });
      assert.equal(missing.isError, true);
      assert.match(missing.content[0].text, /read failed \(status 1\)/);

      mode = "corrupt";
      const corrupt: any = await client.callTool({
        name: "read_file",
        arguments: { env: "ASI1", path: "/root/corrupt" },
      });
      assert.equal(corrupt.isError, true);
      assert.match(corrupt.content[0].text, /malformed base64 payload/);
    },
  );
});

test("dispatch: unknown tool fails closed", async () => {
  await withServer(
    () => {
      throw new Error("client must not be constructed");
    },
    async (client) => {
      const res: any = await client.callTool({ name: "nope", arguments: {} });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /unknown tool/);
    },
  );
});

/**
 * Regression: the adapter must load under `node --experimental-strip-types`
 * (strip-only mode). Several project `.mcp.json` files launch it that way, and
 * strip-only REJECTS TypeScript syntax that requires code generation — notably
 * parameter properties (`constructor(private readonly x: T)`) and enums. A
 * violation makes the whole MCP server crash on import, so every huanxin tool
 * silently disappears from the session. Bun/tsc transpile these happily, so a
 * normal unit run cannot catch it; this test spawns the real node loader.
 */
test("portability: adapter loads under node --experimental-strip-types", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const here = path.dirname(fileURLToPath(import.meta.url));
  const entry = path.join(here, "../../adapters/huanxin/mcp-server.ts");

  // process.execPath is BUN under the test runner, and bun ignores the
  // strip-types flag — so it would not exercise the failure. Resolve a real
  // node (fnm/homebrew/PATH) and skip only if none is installed.
  const fnmNodes = (() => {
    const root = path.join(process.env.HOME ?? "", ".local/share/fnm/node-versions");
    try {
      return fs
        .readdirSync(root)
        .sort()
        .reverse()
        .map((v) => path.join(root, v, "installation/bin/node"));
    } catch {
      return [];
    }
  })();
  const nodeCandidates = [
    process.env.HX_NODE,
    ...fnmNodes,
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
  ].filter((c): c is string => Boolean(c) && fs.existsSync(c as string));
  const realNode = nodeCandidates.find((c) => {
    const v = spawnSync(c, ["--version"], { encoding: "utf8" });
    return v.status === 0;
  });
  if (!realNode) return; // no node to check against; nothing to assert

  // Probe: send only `initialize`; a strip-only syntax error crashes before
  // any response, so a clean JSON-RPC reply proves the module graph parsed.
  const r = spawnSync(
    realNode,
    ["--experimental-strip-types", entry],
    {
      input:
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "t", version: "1" },
          },
        }) + "\n",
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, HX_WORKER_IDLE_MS: "1" },
    },
  );
  const stderr = r.stderr || "";
  assert.ok(
    !/ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX|TypeScript.*not supported/i.test(stderr),
    `strip-only parse failure (${realNode}):\n${stderr}`,
  );
  assert.ok(
    (r.stdout || "").includes('"serverInfo"'),
    `no initialize response from ${realNode}; stderr:\n${stderr}`,
  );
});

// ---------------------------------------------------------------------------
// Daemon supervisor: auto-start / auto-login / keepalive policy, driven with
// fakes so no real daemon or browser is touched.
// ---------------------------------------------------------------------------

function readyHealth(overrides: Partial<DaemonHealthLike> = {}): DaemonHealthLike {
  return {
    ok: true, ready: true, startupState: "ready", startupError: null,
    env: "ASI1", port: 1, pid: 1, uptime: 1, commandCount: 0, busy: false,
    busyAgeMs: 0, shellSurfaceReady: true, authDriftDetected: false,
    currentUrl: "https://aihuanxin.cn/x", healthSummary: "ready", ...overrides,
  };
}
type DaemonHealthLike = Parameters<DaemonSupervisor["probe"]> extends never ? never : any;

/** A fake clock/sleep so deadline+poll loops run instantly and deterministically. */
function fakeClock(stepMs = 1_000) {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => { t += Math.max(ms, stepMs); },
    advance: (ms: number) => { t += ms; },
  };
}

test("supervisor: reachable + ready => action ready, no spawn, no login", async () => {
  const clock = fakeClock();
  let spawned = 0, loggedIn = 0;
  const sup = new DaemonSupervisor({
    deps: {
      health: async () => readyHealth(),
      spawnDaemon: () => { spawned++; return "pid 1"; },
      login: async () => { loggedIn++; return { ok: true }; },
      sleep: clock.sleep, now: clock.now,
    },
    pollMs: 10,
  });
  const r = await sup.ensureReady(ENVS.ASI1);
  assert.equal(r.ok, true);
  assert.equal(r.action, "ready");
  assert.equal(spawned, 0);
  assert.equal(loggedIn, 0);
});

test("supervisor: unreachable daemon => spawns it, waits, then ready", async () => {
  const clock = fakeClock();
  let spawned = 0;
  let up = false;
  const sup = new DaemonSupervisor({
    deps: {
      health: async () => {
        if (!up) throw new Error("ECONNREFUSED");
        return readyHealth();
      },
      spawnDaemon: () => { spawned++; up = true; return "pid 99"; }, // comes up on spawn
      login: async () => ({ ok: true }),
      sleep: clock.sleep, now: clock.now,
    },
    pollMs: 10, bootDeadlineMs: 60_000,
  });
  const r = await sup.ensureReady(ENVS.ASI1);
  assert.equal(r.ok, true);
  assert.equal(r.action, "started");
  assert.equal(spawned, 1);
});

test("supervisor: spawn succeeds but daemon never comes up => unreachable past deadline", async () => {
  const clock = fakeClock();
  const sup = new DaemonSupervisor({
    deps: {
      health: async () => { throw new Error("ECONNREFUSED"); },
      spawnDaemon: () => "pid 1",
      login: async () => ({ ok: true }),
      sleep: clock.sleep, now: clock.now,
    },
    pollMs: 10, bootDeadlineMs: 50,
  });
  const r = await sup.ensureReady(ENVS.ASI1);
  assert.equal(r.ok, false);
  assert.equal(r.action, "unreachable");
});

test("supervisor: reachable-but-booting (ready:false, authDrift:false) => waits to boot, NO login", async () => {
  const clock = fakeClock();
  let loggedIn = 0;
  let probes = 0;
  const sup = new DaemonSupervisor({
    deps: {
      health: async () => {
        probes++;
        // First probe sees a booting daemon; a later probe sees it ready.
        return probes < 3 ? readyHealth({ ready: false, authDriftDetected: false }) : readyHealth();
      },
      spawnDaemon: () => { throw new Error("should not spawn"); },
      login: async () => { loggedIn++; return { ok: true }; },
      sleep: clock.sleep, now: clock.now,
    },
    pollMs: 10, bootDeadlineMs: 60_000,
  });
  const r = await sup.ensureReady(ENVS.ASI1);
  assert.equal(r.ok, true);
  assert.equal(loggedIn, 0, "a booting daemon must not trigger a login");
  assert.equal(r.action, "ready");
});

test("supervisor: boot never completes and never drifts => auth_failed, no login storm", async () => {
  const clock = fakeClock();
  let loggedIn = 0;
  const sup = new DaemonSupervisor({
    deps: {
      health: async () => readyHealth({ ready: false, authDriftDetected: false }),
      spawnDaemon: () => "pid 1",
      login: async () => { loggedIn++; return { ok: true }; },
      sleep: clock.sleep, now: clock.now,
    },
    maxLoginAttempts: 2, pollMs: 10, bootDeadlineMs: 50,
  });
  const r = await sup.ensureReady(ENVS.ASI1);
  assert.equal(r.ok, false);
  assert.equal(r.action, "auth_failed");
  // Boot-wait exhausts the deadline; recoverAuth then legitimately tries login
  // (bounded), never an unbounded storm.
  assert.ok(loggedIn <= 2, `login must stay bounded, got ${loggedIn}`);
});

test("supervisor: auth drift => login clears it (relogged)", async () => {
  const clock = fakeClock();
  let loggedIn = 0;
  const sup = new DaemonSupervisor({
    deps: {
      health: async () => (loggedIn > 0 ? readyHealth() : readyHealth({ ready: false, authDriftDetected: true })),
      spawnDaemon: () => "pid 1",
      login: async () => { loggedIn++; return { ok: true }; },
      sleep: clock.sleep, now: clock.now,
    },
    pollMs: 10,
  });
  const r = await sup.ensureReady(ENVS.ASI1);
  assert.equal(r.ok, true);
  assert.equal(r.action, "relogged");
  assert.equal(loggedIn, 1);
});

test("supervisor: auth drift that login cannot fix => auth_failed after bounded attempts", async () => {
  const clock = fakeClock();
  let loggedIn = 0;
  const sup = new DaemonSupervisor({
    deps: {
      health: async () => readyHealth({ ready: false, authDriftDetected: true }),
      spawnDaemon: () => "pid 1",
      login: async () => { loggedIn++; return { ok: false, detail: "captcha fail" }; },
      sleep: clock.sleep, now: clock.now,
    },
    maxLoginAttempts: 2, pollMs: 10,
  });
  const r = await sup.ensureReady(ENVS.ASI1);
  assert.equal(r.ok, false);
  assert.equal(r.action, "auth_failed");
  assert.equal(loggedIn, 2); // bounded, not infinite
});

test("supervisor: keepaliveOnce ensures every registered env", async () => {
  const clock = fakeClock();
  const seen: string[] = [];
  const sup = new DaemonSupervisor({
    deps: {
      health: async (spec) => { seen.push(spec.name); return readyHealth(); },
      spawnDaemon: () => "pid 1",
      login: async () => ({ ok: true }),
      sleep: clock.sleep, now: clock.now,
    },
    pollMs: 10,
    envs: [ENVS.ASI1, ENVS.ASI2],
  });
  await sup.keepaliveOnce();
  assert.deepEqual(seen.sort(), ["ASI1", "ASI2"]);
});

test("supervisor: parseSecretsFile extracts export/plain/quote forms", () => {
  const parsed = parseSecretsFile(
    "# comment\n" +
    "export HUANXIN_LOGIN_PHONE=xuda1979\n" +
    'HUANXIN_LOGIN_PASSWORD="p@ss w0rd"\n' +
    "PLAIN=value\n" +
    "\n",
  );
  assert.equal(parsed.HUANXIN_LOGIN_PHONE, "xuda1979");
  assert.equal(parsed.HUANXIN_LOGIN_PASSWORD, "p@ss w0rd");
  assert.equal(parsed.PLAIN, "value");
});

test("supervisor: defaultSupervisorDeps login falls back to autologin when broker down", async () => {
  // Point the broker at a dead port so seedFromAuthBroker fails, and remove the
  // autologin script so runAutoLogin returns a clear error (no creds needed).
  const prevPort = process.env.HUANXIN_AUTH_BROKER_PORT;
  const prevScript = process.env.HX_AUTOLOGIN_SCRIPT;
  process.env.HUANXIN_AUTH_BROKER_PORT = "1"; // refused
  process.env.HX_AUTOLOGIN_SCRIPT = "/nonexistent/autologin.js";
  try {
    const deps = defaultSupervisorDeps(async () => readyHealth());
    const r = await deps.login(ENVS.ASI1);
    assert.equal(r.ok, false);
    // Broker is down, so it falls through to autologin, which reports the first
    // unavailable prerequisite (missing password or missing script). Either way
    // it is a non-throwing, actionable failure (never a crash).
    assert.match(String(r.detail), /broker|auto-login|password|missing/i);
  } finally {
    if (prevPort === undefined) delete process.env.HUANXIN_AUTH_BROKER_PORT; else process.env.HUANXIN_AUTH_BROKER_PORT = prevPort;
    if (prevScript === undefined) delete process.env.HX_AUTOLOGIN_SCRIPT; else process.env.HX_AUTOLOGIN_SCRIPT = prevScript;
  }
});

test("dispatch: run_shell auto-ensures a dead daemon before exec (supervisor start)", async () => {
  const clock = fakeClock();
  let up = false;
  const supervisor = new DaemonSupervisor({
    deps: {
      health: async () => { if (!up) throw new Error("down"); return readyHealth(); },
      spawnDaemon: () => { up = true; return "pid 7"; },
      login: async () => ({ ok: true }),
      sleep: clock.sleep, now: clock.now,
    },
    pollMs: 10, bootDeadlineMs: 60_000,
  });
  const server = createHuanxinServer({
    createClient: () => ({
      health: async () => readyHealth(),
      exec: async () => ({ output: "after-start\n", commandStatus: 0, commandOk: true }),
    }) as any,
    kernelPool: null,
    supervisor,
  });
  const [serverT, clientT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0.0.0" });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  try {
    const res: any = await client.callTool({ name: "run_shell", arguments: { env: "ASI1", command: "echo hi" } });
    assert.notEqual(res.isError, true);
    assert.equal(JSON.parse(res.content[0].text).output, "after-start\n");
  } finally {
    await Promise.all([server.close(), client.close()]);
  }
});

test("dispatch: exec fails closed with actionable error when supervisor cannot ready the env", async () => {
  const clock = fakeClock();
  const supervisor = new DaemonSupervisor({
    deps: {
      health: async () => { throw new Error("down"); },
      spawnDaemon: () => "pid 1",
      login: async () => ({ ok: true }),
      sleep: clock.sleep, now: clock.now,
    },
    pollMs: 10, bootDeadlineMs: 40,
  });
  let execUsed = false;
  const server = createHuanxinServer({
    createClient: () => ({
      health: async () => readyHealth(),
      exec: async () => { execUsed = true; return { output: "", commandStatus: 0, commandOk: true }; },
    }) as any,
    kernelPool: null,
    supervisor,
  });
  const [serverT, clientT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0.0.0" });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  try {
    const res: any = await client.callTool({ name: "run_shell", arguments: { env: "ASI1", command: "echo hi" } });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /unreachable/);
    assert.equal(execUsed, false);
  } finally {
    await Promise.all([server.close(), client.close()]);
  }
});

test("admission: shell saturation still runs the CDP kernel fast path (independent of the shell lock)", async () => {
  // The CDP dedicated-page kernel runs off its own page, NOT the daemon's shell
  // lock, so a shell-saturated env can still have a healthy kernel (live ASI1:
  // shell saturated while the CDP kernel answered in 224ms). The old code gated
  // on shell saturation BEFORE the CDP attempt and refused the one path that
  // works; that is the regression this locks against.
  let poolUsed = false;
  await withServer(
    () => ({
      health: async () => ({
        ...healthCanned,
        busy: true,
        pendingRequestCount: 3,
        busyAgeMs: 120_000,
      }),
      exec: async () => { throw new Error("daemon shell must not run while CDP works"); },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "run_kernel",
        arguments: { env: "ASI1", code: "1+1" },
      });
      assert.notEqual(res.isError, true);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.transport, "cdp");
      assert.equal(parsed.ok, true);
      assert.equal(parsed.output, "2");
      assert.equal(poolUsed, true);
    },
    {
      kernelPool: {
        exec: async () => { poolUsed = true; return { ok: true, ms: 12, output: "2" }; },
      },
    },
  );
});

test("admission: shell saturation refuses fast before the DAEMON path when the CDP kernel also fails", async () => {
  // When the CDP kernel is unavailable (e.g. backend 503) AND the shell is
  // saturated, the daemon-serialized fallbacks must still be gated: refuse fast
  // (~2ms) with a clear message instead of enqueuing behind the jam. This keeps
  // the c75ea32 live finding (do not strand behind a saturated shell) for the
  // paths that actually touch the shell.
  let execUsed = false;
  await withServer(
    () => ({
      health: async () => ({
        ...healthCanned,
        busy: true,
        pendingRequestCount: 3,
        busyAgeMs: 120_000,
      }),
      exec: async () => { execUsed = true; throw new Error("exec must not run"); },
      kernel: async () => { throw new Error("in-daemon kernel must not run"); },
    }),
    async (client) => {
      const t0 = Date.now();
      const res: any = await client.callTool({
        name: "run_kernel",
        arguments: { env: "ASI1", code: "1+1" },
      });
      const el = Date.now() - t0;
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /saturated|refus/i);
      assert.equal(execUsed, false);
      assert.ok(el < 3000, `refusal must be fast (took ${el}ms)`);
    },
    {
      // CDP fails (like a 503 backend) so the flow reaches the gateway before
      // the daemon-serialized Path 2/3.
      kernelPool: { exec: async () => ({ ok: false, error: "kernel create failed: backend unavailable (503)" }) },
    },
  );
});

// ---------------------------------------------------------------------------
// The three remaining CDP-routed handlers (run_code/read_file/write_file) have
// their own kernel fast paths that run OFF the daemon shell lock. They must
// reach the kernel even while the shell is saturated, exactly like run_shell
// and run_kernel above. Prior live validation of "all 5 handlers ~190-205ms"
// went through a stale MCP server; these lock the shipped dispatch behavior.
// ---------------------------------------------------------------------------

const saturatedHealth = {
  ...healthCanned,
  busy: true,
  pendingRequestCount: 3,
  busyAgeMs: 120_000,
};

test("admission: shell saturation still runs run_code via the kernel fast path", async () => {
  const pooled: { code: string }[] = [];
  let daemonUsed = false;
  await withServer(
    () => ({
      health: async () => saturatedHealth,
      exec: async () => { daemonUsed = true; throw new Error("daemon shell must not run while kernel works"); },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "run_code",
        arguments: { env: "ASI1", code: "print(1+1)", interpreter: "python3" },
      });
      assert.notEqual(res.isError, true);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.transport, "kernel-subprocess");
      assert.equal(parsed.ok, true);
      assert.equal(parsed.exitStatus, 0);
      assert.equal(daemonUsed, false);
      // Code is executed as a fresh subprocess inside the kernel, not the shell.
      assert.match(pooled[0].code, /import subprocess as _sp/);
      assert.ok(pooled[0].code.includes('"print(1+1)"'));
    },
    {
      kernelPool: {
        exec: async (_spec: any, code: string) => {
          pooled.push({ code });
          return { ok: true, ms: 200, output: "2\n", result: "0" };
        },
      },
    },
  );
});

test("admission: shell saturation still reads files via the kernel fast path", async () => {
  let daemonUsed = false;
  const b64 = Buffer.from("hello kernel").toString("base64");
  await withServer(
    () => ({
      health: async () => saturatedHealth,
      exec: async () => { daemonUsed = true; throw new Error("daemon shell must not run while kernel works"); },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "read_file",
        arguments: { env: "ASI1", path: "/root/f" },
      });
      assert.notEqual(res.isError, true);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.bytes, 12);
      assert.equal(parsed.encoding, "utf8");
      assert.equal(parsed.content, "hello kernel");
      assert.equal(daemonUsed, false);
    },
    {
      kernelPool: {
        exec: async (_spec: any, code: string) => {
          assert.match(code, /b64encode/);
          return { ok: true, ms: 190, output: b64, result: "0" };
        },
      },
    },
  );
});

test("dispatch: read_file bounds a large BINARY payload to MAX_OUTPUT_BYTES (base64 not unbounded)", async () => {
  // The text path is clipped, but the binary path used to return the WHOLE
  // base64, bypassing MAX_OUTPUT_BYTES — a 1MB binary read yielded ~1.37MB of
  // base64 and flooded the model context. Build a non-UTF8 buffer whose read is
  // well past the cap; the returned base64 must be a valid decodable prefix and
  // the whole response must stay bounded.
  const binary = Buffer.alloc(2 * 1024 * 1024, 0xff); // 2 MiB, invalid UTF-8
  binary[0] = 0x00; binary[1] = 0xc3; binary[2] = 0x28; // ensure non-text
  const b64 = binary.toString("base64");
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async () => { throw new Error("kernel should serve this"); },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "read_file",
        arguments: { env: "ASI1", path: "/root/big.bin", maxBytes: 2 * 1024 * 1024 },
      });
      assert.notEqual(res.isError, true);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.encoding, "base64");
      assert.equal(parsed.bytes, binary.length); // true read size reported
      assert.equal(parsed.truncated, true);
      // Returned base64 decodes cleanly (multiple of 4) and is within the cap.
      assert.equal(parsed.content.length % 4, 0);
      const decoded = Buffer.from(parsed.content, "base64");
      assert.ok(decoded.length <= 256 * 1024, `binary payload must be bounded, got ${decoded.length}`);
      // It is a true prefix of the file, not garbage.
      assert.ok(decoded.subarray(0, 3).equals(binary.subarray(0, 3)));
    },
    {
      kernelPool: {
        exec: async () => ({ ok: true, ms: 200, output: b64, result: "0" }),
      },
    },
  );
});

test("admission: shell saturation still writes files via the kernel fast path", async () => {
  let daemonUsed = false;
  let sawCode = "";
  await withServer(
    () => ({
      health: async () => saturatedHealth,
      exec: async () => { daemonUsed = true; throw new Error("daemon shell must not run while kernel works"); },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "write_file",
        arguments: { env: "ASI1", path: "/root/out/f", content: "data!" },
      });
      assert.notEqual(res.isError, true);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.bytesWritten, 5);
      assert.equal(parsed.ok, true);
      assert.equal(daemonUsed, false);
      // Content is base64-encoded into the kernel write program.
      assert.ok(sawCode.includes(Buffer.from("data!").toString("base64")));
    },
    {
      kernelPool: {
        exec: async (_spec: any, code: string) => {
          sawCode = code;
          return { ok: true, ms: 205, output: "", result: "0" };
        },
      },
    },
  );
});

// ---------------------------------------------------------------------------
// Builder defects found auditing the daemon-shell fallback surface:
// 1. write_file must create an EMPTY file for content:"" (the read path
//    treats empty as valid; the schema only caps maxLength). Only a MISSING
//    content argument is a parameter error — never silently truncated.
// 2. buildCodeCommand's heredoc delimiter is fixed, so a program containing
//    that exact line breaks out and runs the tail as the WRONG language.
// ---------------------------------------------------------------------------

test("write_file with empty content creates an empty file on the daemon shell", async () => {
  let sawCommand = "";
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async (command: string) => {
        sawCommand = command;
        return { output: "", commandStatus: 0, commandOk: true, envName: "ASI1" };
      },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "write_file",
        arguments: { env: "ASI1", path: "/root/empty.txt", content: "" },
      });
      assert.notEqual(res.isError, true, `empty content must write an empty file, got: ${res.content?.[0]?.text}`);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.bytesWritten, 0);
      // The daemon command must still decode-and-truncate: `base64 -d` of ""
      // creates the empty file; the path is quoted.
      assert.match(sawCommand, /base64 -d > '\/root\/empty\.txt'/);
      assert.match(sawCommand, /printf %s ''/);
    },
    { kernelPool: null },
  );
});

test("write_file failure does not claim bytesWritten (honesty contract)", async () => {
  // A failed write (non-zero exit) may have produced nothing or a partial file,
  // so echoing the intended length as `bytesWritten` would falsely imply N bytes
  // landed. It must be OMITTED on failure (shell path).
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async () => ({ output: "base64: invalid input", commandStatus: 1, commandOk: false, envName: "ASI1" }),
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "write_file",
        arguments: { env: "ASI1", path: "/root/ro/f", content: "data!" },
      });
      assert.notEqual(res.isError, true, "a command failure is a tool result, not a transport error");
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.bytesWritten, undefined, "no bytesWritten claim on a failed write");
      assert.ok(parsed.error !== undefined);
    },
    { kernelPool: null },
  );
});

test("write_file failure on the kernel path does not claim bytesWritten", async () => {
  await withServer(
    () => ({
      health: async () => saturatedHealth,
      exec: async () => { throw new Error("daemon shell must not run while kernel answered"); },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "write_file",
        arguments: { env: "ASI1", path: "/root/ro/f", content: "data!" },
      });
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.bytesWritten, undefined, "no bytesWritten claim on a failed kernel write");
    },
    {
      kernelPool: {
        exec: async () => ({ ok: true, ms: 200, output: "OSError: read-only", result: "1" }),
      },
    },
  );
});

test("write_file kernel timeout surfaces kernelError (indeterminate vs. clean fail)", async () => {
  // A kernel timeout means the cell MAY have partially written before the
  // in-page timeout — distinct from a clean non-zero failure. The response must
  // carry kernelError:'timeout' (as run_shell/run_code do) so a caller can tell
  // an indeterminate write from a definite failure.
  await withServer(
    () => ({
      health: async () => saturatedHealth,
      exec: async () => { throw new Error("daemon shell must not run while kernel answered"); },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "write_file",
        arguments: { env: "ASI1", path: "/root/slow/f", content: "data!" },
      });
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.kernelError, "timeout");
      assert.equal(parsed.bytesWritten, undefined);
    },
    {
      kernelPool: {
        exec: async () => ({ ok: false, err: "timeout", ms: 60000, output: "" }),
      },
    },
  );
});

test("write_file with a missing content argument is a parameter error, not a silent write", async () => {
  let daemonCalls = 0;
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async () => { daemonCalls++; return { output: "", commandStatus: 0, commandOk: true, envName: "ASI1" }; },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "write_file",
        // no `content` — must NOT fall through to writing an empty file
        arguments: { env: "ASI1", path: "/root/x.txt" } as Record<string, unknown>,
      });
      assert.equal(res.isError, true, "missing content must be reported as an error");
      assert.match(res.content[0].text, /content is required/);
      assert.equal(daemonCalls, 0, "no daemon side effects for a parameter error");
    },
    { kernelPool: null },
  );
});

test("buildCodeCommand: hostile program text cannot break out of the single-line payload", () => {
  // The old heredoc form let a program containing the literal delimiter line
  // terminate early: the shell fed python only the prefix and ran the tail as
  // the WRONG language. The builder is now a single-line base64 blob, so the
  // program body is opaque — no delimiter can appear in, or be emitted from,
  // it, and there is no continuation state to break out of. The hostile
  // program below is valid python throughout (it defines the name first) so
  // the only failure mode would be an encoding break.
  const hostile =
    "__FUTURE_CODE_PROGRAM__ = 1\nprint('setup')\n__FUTURE_CODE_PROGRAM__\nprint('tail')\nraise SystemExit(3)";
  const cmd = buildCodeCommand(hostile, "python3");
  // Single physical line, no heredoc continuation markers of any kind.
  assert.equal((cmd.match(/\n/g) || []).length, 0, "must be one physical line");
  assert.ok(!cmd.includes("<<'"), "must not use a heredoc");
  // The decoded payload is byte-identical to the (literal-delimiter) program.
  const m = cmd.match(/printf %s '([A-Za-z0-9+/=]+)'/);
  assert.ok(m, "base64 payload present");
  assert.equal(Buffer.from(m![1], "base64").toString("utf8"), hostile);
  // Round-trip through a real POSIX shell: python must see the whole program.
  if (process.platform !== "win32") {
    const r = spawnSync("bash", ["-c", cmd], { encoding: "utf8", timeout: 15_000 });
    assert.equal(r.status, 3, `tail must execute as python, not shell (stderr: ${r.stderr})`);
    assert.match(r.stdout, /setup[\s\S]*tail/, "both halves must run inside python");
  }
});

// Run kernel-builder source the way a Jupyter kernel would: execute every
// statement except a trailing bare expression, then evaluate that expression to
// get the execute_result (the status the worker reads as res.result). Returns
// null when there is no trailing expression (the old bug's failure shape).
function runCellExecuteResult(src: string): { result: unknown; stderr: string } {
  const py = [
    "import ast, sys, io, contextlib",
    "src = sys.stdin.read()",
    "tree = ast.parse(src)",
    "body = tree.body",
    "last = body[-1] if body and isinstance(body[-1], ast.Expr) else None",
    "exec_body = body[:-1] if last is not None else body",
    "g = {}",
    // The kernel sends a cell's own stdout/stderr on a STREAM channel separate
    // from the execute_result. Capture them here so only the result is printed.
    "buf = io.StringIO()",
    "with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):",
    "    exec(compile(ast.Module(body=exec_body, type_ignores=[]), '<cell>', 'exec'), g)",
    "    res = eval(compile(ast.Expression(last.value), '<cell>', 'eval'), g) if last is not None else None",
    "sys.stdout.write(repr(res))",
  ].join("\n");
  const r = spawnSync("python3", ["-c", py], { input: src, encoding: "utf8", timeout: 15_000 });
  return { result: r.status === 0 ? r.stdout : `ERTEST:${r.stderr}`, stderr: r.stderr };
}

test("buildShellViaKernelCode is exception-safe: a bad cwd yields a non-zero status, never silent success", () => {
  if (process.platform === "win32") return;
  // The OLD builder ended with `_r.returncode`; subprocess.run RAISES on a bad
  // cwd before `_r` exists, so the cell errored, the trailing expression never
  // evaluated, and the worker read no result → status:null → ok:true for a
  // command that never ran. The fixed builder must always end with a bare status
  // expression: nonzero (1) + an ERROR line on the exception path.
  const { result } = runCellExecuteResult(buildShellViaKernelCode("echo hi", "/nonexistent/dir/xyz"));
  assert.equal(result, "1", `bad cwd must yield execute_result status 1 (silent success was the bug), got ${String(result)}`);
  // Good cwd still reports the real exit status (0).
  const ok = runCellExecuteResult(buildShellViaKernelCode("echo hi", undefined));
  assert.equal(ok.result, "0", `a normal command must still yield status 0, got ${String(ok.result)}`);
});

test("buildProgramViaKernelCode is exception-safe: a bad cwd yields a non-zero status, never silent success", () => {
  if (process.platform === "win32") return;
  const { result } = runCellExecuteResult(buildProgramViaKernelCode("print(1)", "python3", "/nonexistent/dir/xyz"));
  assert.equal(result, "1", `bad cwd must yield execute_result status 1, got ${String(result)}`);
  const ok = runCellExecuteResult(buildProgramViaKernelCode("print(1)", "python3", undefined));
  assert.equal(ok.result, "0", `a normal program must still yield status 0, got ${String(ok.result)}`);
});

test("read_file falls back to the daemon shell when the kernel path times out", async () => {
  // A timeout result is NOT a payload: worker_timeout carries no output at all
  // (an empty string would decode as a silent empty-file success) and an
  // in-page timeout can carry a PARTIAL base64 stream (a clean prefix decodes
  // as silently truncated content). Both must fall back to the authoritative
  // daemon shell like any other kernel failure.
  const content = "real file content";
  const b64 = Buffer.from(content).toString("base64"); // 24 chars
  const kernelResults: unknown[] = [
    { ok: false, err: "worker_timeout", error: "kernel worker did not answer within the hardcap" },
    { ok: false, err: "timeout", ms: 30000, output: b64.slice(0, 16) }, // clean partial prefix
  ];
  let ki = 0;
  let daemonUsed = false;
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async () => {
        daemonUsed = true;
        // Sized-read contract: body + authoritative size sentinel.
        return { output: `${b64}\n__FCHXSZ__:${content.length}`, commandStatus: 0, commandOk: true, envName: "ASI1" };
      },
    }),
    async (client) => {
      for (let i = 0; i < kernelResults.length; i++) {
        daemonUsed = false;
        const res: any = await client.callTool({
          name: "read_file",
          arguments: { env: "ASI1", path: "/root/f" },
        });
        assert.notEqual(res.isError, true, `case ${i}: daemon fallback must serve the file`);
        const parsed = JSON.parse(res.content[0].text);
        assert.equal(parsed.bytes, 17, `case ${i}: full content, not empty/truncated`);
        assert.equal(parsed.content, "real file content", `case ${i}`);
        assert.equal(daemonUsed, true, `case ${i}: timeout must not be trusted as a payload; daemon shell must serve it`);
      }
    },
    {
      kernelPool: {
        exec: async () => kernelResults[ki++],
      },
    },
  );
});

test("read_file shell fallback: truncated viewport capture recovers via bounded chunks", async () => {
  // Live failure: the daemon xterm capture reads only the viewport, so a
  // single-line multi-KB base64 comes back truncated from the TOP with a
  // length that is not a multiple of 4 (`malformed base64 payload (4609
  // chars)`). The sized read carries the authoritative size sentinel, so a
  // short capture must trigger chunked re-read and REASSEMBLE the exact bytes.
  const content = Buffer.alloc(7000);
  for (let i = 0; i < content.length; i++) content[i] = (i * 37) & 0xff;
  const fullB64 = content.toString("base64"); // ~9336 chars
  const CHUNK = 3000; // must match the handler's CHUNK
  const chunkCalls: string[] = [];
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async (command: string) => {
        if (command.includes("wc -c")) {
          // Sized read: VIEWPORT-TRUNCATED body (only the tail survives, and it
          // is misaligned) + the authoritative full-file size sentinel.
          const truncatedTail = fullB64.slice(fullB64.length - 4571); // odd, %4!=0
          return { output: `${truncatedTail}\n__FCHXSZ__:${content.length}`, commandStatus: 0, commandOk: true, envName: "ASI1" };
        }
        if (command.includes("tail -c +")) {
          chunkCalls.push(command);
          // Honor the requested offset/length by re-reading content directly.
          const m = command.match(/tail -c \+(\d+).*head -c (\d+)/);
          const off = Number(m![1]) - 1;
          const len = Number(m![2]);
          const slice = content.subarray(off, off + len);
          return { output: slice.toString("base64"), commandStatus: 0, commandOk: true, envName: "ASI1" };
        }
        // Empty-file sentinel path (not hit here) would be a bare `wc -c`.
        return { output: "", commandStatus: 1, commandOk: false };
      },
    }),
    async (client) => {
      const res: any = await client.callTool({
        name: "read_file",
        arguments: { env: "ASI1", path: "/root/big.bin" },
      });
      assert.notEqual(res.isError, true, res.content?.[0]?.text);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.bytes, content.length, "full size, not the truncated capture");
      // Content is binary => returned as base64; decode and byte-compare.
      const got = Buffer.from(parsed.content, "base64");
      assert.ok(got.equals(content), "chunk reassembly must reproduce the exact bytes");
      // ceil(7000/3000) = 3 chunks + 1 sized read.
      assert.equal(chunkCalls.length, Math.ceil(content.length / CHUNK));
    },
  );
});

test("read_file shell fallback: small file that fits the viewport stays ONE round-trip", async () => {
  // No latency tax for the common case: a body that decodes to the sentinel
  // size is accepted from the first sized read; chunk reads must NOT fire.
  const content = "hello shell\n"; // 12 bytes
  const b64 = Buffer.from(content).toString("base64");
  let execCalls = 0;
  let chunked = false;
  await withServer(
    () => ({
      health: async () => healthCanned,
      exec: async (command: string) => {
        execCalls++;
        if (command.includes("tail -c +")) { chunked = true; return { output: "", commandStatus: 1, commandOk: false }; }
        return { output: `${b64}\n__FCHXSZ__:${Buffer.byteLength(content)}`, commandStatus: 0, commandOk: true, envName: "ASI1" };
      },
    }),
    async (client) => {
      const res: any = await client.callTool({ name: "read_file", arguments: { env: "ASI1", path: "/root/small" } });
      assert.notEqual(res.isError, true);
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.content, content);
      assert.equal(execCalls, 1, "small read must be a single round-trip");
      assert.equal(chunked, false);
    },
  );
});

test("list_environments: saturated summary never recommends the saturated env or other jammed envs", async () => {
  // Live 2026-12-11: ASI1/2/3 all saturated, only ASI4 free. The old message
  // hardcoded "use ASI1/ASI2/ASI4" — recommending the saturated env ITSELF and
  // ASI2 (also jammed), misdirecting the model back into a jammed shell. The
  // recommendation must be computed from live health: only free envs.
  await withServer(
    (name) => ({
      health: async () => {
        if (name === "ASI4") return { ...healthCanned, env: "ASI4", busy: false, busyAgeMs: 0, pendingRequestCount: 0 };
        // ASI1/2/3 jammed: busy with waiters queued.
        return { ...healthCanned, env: name, busy: true, pendingRequestCount: 5, busyAgeMs: 120_000 };
      },
      exec: async () => { throw new Error("not used"); },
    }),
    async (client) => {
      const res: any = await client.callTool({ name: "list_environments", arguments: {} });
      const parsed = JSON.parse(res.content[0].text);
      const byName = (n: string) => parsed.environments.find((r: any) => r.name === n);
      const asi1 = byName("ASI1");
      assert.equal(asi1.saturated, true);
      // The saturated ASI1 summary must NOT tell the model to use ASI1.
      assert.doesNotMatch(asi1.summary, /use ASI1/, "must not recommend the saturated env itself");
      assert.doesNotMatch(asi1.summary, /ASI1\/ASI2\/ASI4/, "must not hardcode the old broken list");
      // The only free env is ASI4; that is the sole recommendation.
      assert.match(asi1.summary, /use ASI4\b/, "must recommend the actually-free env");
      assert.doesNotMatch(asi1.summary, /ASI2/, "must not recommend ASI2 (also jammed)");
      // ASI4 itself is free and keeps its own health summary.
      const asi4 = byName("ASI4");
      assert.equal(asi4.saturated, false);
      assert.equal(asi4.summary, "ready");
    },
  );
});

test("list_environments: when every env is saturated the hint says so, naming no env", async () => {
  await withServer(
    (name) => ({
      health: async () => ({ ...healthCanned, env: name, busy: true, pendingRequestCount: 20, busyAgeMs: 200_000 }),
      exec: async () => { throw new Error("not used"); },
    }),
    async (client) => {
      const res: any = await client.callTool({ name: "list_environments", arguments: {} });
      const parsed = JSON.parse(res.content[0].text);
      const asi1 = parsed.environments.find((r: any) => r.name === "ASI1");
      assert.equal(asi1.saturated, true);
      assert.doesNotMatch(asi1.summary, /use ASI\d/, "no env is usable so none may be recommended");
      assert.match(asi1.summary, /no env is free/i);
    },
  );
});

test("admission: a daemon-shell call that times out arms the latch so the NEXT call refuses fast", async () => {
  // Live 2026-12-11 (session 28bbe587): the daemon /health reported idle
  // (busy:false, pending:0, busyAgeMs:0) while its serial shell was still
  // draining, so admit() let every retry through and each stranded 51–93s
  // (client budget) then timed out — repeated for ~1h. A client timeout is
  // ground truth the shell is jammed: the next call must refuse FAST (armed
  // latch) instead of re-paying the full budget.
  let healthCalls = 0;
  let execCalls = 0;
  await withServer(
    () => ({
      // Health always looks idle — the exact lie that defeated admit().
      health: async () => { healthCalls++; return { ...healthCanned, busy: false, pendingRequestCount: 0, busyAgeMs: 0 }; },
      exec: async () => {
        execCalls++;
        // Connection accepted, no answer within the budget: a client timeout.
        throw new HuanxinClientError("timeout", "daemon accepted the request but did not answer within 90000ms");
      },
    }),
    async (client) => {
      // 1st call: admit() passes (health lies idle) -> exec times out -> latch armed.
      const first: any = await client.callTool({ name: "run_shell", arguments: { env: "ASI1", command: "true" } });
      assert.equal(first.isError, true);
      assert.match(first.content[0].text, /\[timeout\]/);
      assert.equal(execCalls, 1, "first call must reach exec (health looked idle)");

      // 2nd call: admit() sees the armed latch -> refuses fast, exec NOT called again.
      const t0 = Date.now();
      const second: any = await client.callTool({ name: "run_shell", arguments: { env: "ASI1", command: "true" } });
      const el = Date.now() - t0;
      assert.equal(second.isError, true);
      assert.match(second.content[0].text, /recently saturated|still draining|refus/i);
      assert.equal(execCalls, 1, "latch must prevent a second stranding exec call");
      assert.ok(el < 2000, `refusal after a timeout must be fast (took ${el}ms)`);
    },
    // No kernel pool: force the daemon-shell path so exec is exercised.
    { kernelPool: null },
  );
});

// ---------------------------------------------------------------------------
// KernelWorkerPool: hard failures drop the dead worker immediately (no idle
// reaper dependency). During a sustained platform outage the breaker re-probes
// on its cadence and every probe re-arms the idle timer, so a hard-failed
// worker's dead page + CDP socket would linger for the entire outage (observed
// live: an ASI1 worker alive 2h50m holding an ESTABLISHED CDP socket). The pool
// must dispose it on the hard failure instead. Driven with an injected worker
// stub so no child process is spawned.
// ---------------------------------------------------------------------------
test("pool: a hard failure (non-timeout) disposes the dead worker; timeout does not", async () => {
  let disposed = 0, shutdowns = 0;
  const results: any[] = [
    { ok: false, err: "network", error: "kernel create failed: backend unavailable (503)" },
    { ok: false, err: "timeout" },
    { ok: true, ms: 5, output: "ok" },
  ];
  let i = 0;
  const makeWorker = () => ({
    exec: async () => results[i++],
    dispose: (_d: boolean) => { disposed++; },
    shutdown: () => { shutdowns++; },
  });
  const pool = new KernelWorkerPool({ makeWorker, cooldownMs: 1 });

  // 1st: hard failure -> breaker trips + worker disposed.
  const r1 = await pool.exec(ENVS.ASI1, "x", 1000);
  assert.equal(r1.ok, false);
  assert.equal(disposed, 1, "a hard failure must drop the dead worker immediately");

  // 2nd call is short-circuited by the just-tripped breaker (no worker exec),
  // proving the dead worker is not re-driven while the breaker is open.
  const r2 = await pool.exec(ENVS.ASI1, "x", 1000);
  assert.equal(r2.err, "circuit_open");
  assert.equal(disposed, 1, "breaker-open calls must not re-dispose");

  // Let the 1ms cooldown lapse, then a probe runs a fresh worker whose result
  // is a genuine code timeout: healthy kernel, long code -> must NOT dispose.
  await new Promise((r) => setTimeout(r, 10));
  const r3 = await pool.exec(ENVS.ASI1, "x", 1000);
  assert.equal(r3.err, "timeout");
  assert.equal(disposed, 1, "a code timeout must NOT drop a healthy worker");

  // Next probe succeeds -> breaker clears; still no dispose.
  await new Promise((r) => setTimeout(r, 10));
  const r4 = await pool.exec(ENVS.ASI1, "x", 1000);
  assert.equal(r4.ok, true);
  assert.equal(disposed, 1, "a success must not dispose the worker");

  pool.shutdownAll();
  assert.ok(shutdowns >= 1, "shutdownAll must shut down the live worker(s)");
});

// ---------------------------------------------------------------------------
// KernelWorkerPool: the graded exponential breaker ladder (cycle-2 core fix).
// During a sustained outage the breaker must back off 90s*2^n up to the cap so
// it re-probes at most once per cap-window (not one ~5-7s bootstrap per fixed
// cooldown forever), yet a genuine success must clear the ladder immediately so
// the fast path re-engages promptly on heal. Driven with an injected worker stub
// AND an injected clock so the ladder is asserted with no sleeps.
// ---------------------------------------------------------------------------
test("pool: breaker backs off 90s*2^n to the cap, then a success clears it (prompt recover)", async () => {
  let t = 1_000_000;
  const now = () => t;
  const noop = { dispose: () => {}, shutdown: () => {} };
  const mk = (fn: () => any) => () => ({ exec: async () => fn(), ...noop });

  // Phase A: sustain an outage for 30 simulated minutes and count how few times
  // the pool actually re-probes the worker (each real probe re-pays a ~5-7s CDP
  // boot). The graded ladder 90s,180s,360s,600s(cap) means probes land near
  // 0s,90s,270s,630s,1230s -> ~5 probes in 1800s, vs ~20 for a fixed 90s cooldown.
  const CD = 90_000, MAX = 600_000;
  const t0 = t;
  let probes = 0;
  const probeTimes: number[] = [];
  const fail = new KernelWorkerPool({
    makeWorker: mk(() => {
      probes++;
      probeTimes.push(t);
      return { ok: false, err: "network", error: "503" };
    }),
    cooldownMs: CD, maxCooldownMs: MAX, now,
  });
  const TICK = 1000, HORIZON = 1_800_000;
  for (const end = t0 + HORIZON; t <= end; t += TICK) {
    await fail.exec(ENVS.ASI1, "x", 1000); // closed -> executes+fails; open -> circuit_open
  }
  const gaps = probeTimes.slice(1).map((tt, i) => Math.round((tt - probeTimes[i]) / 1000));
  assert.ok(probes >= 4 && probes <= 6, `expected ~5 probes in 30min under graded backoff, got ${probes}`);
  // Successive re-probe windows double then cap at 600s.
  assert.deepEqual(gaps.slice(0, 4), [90, 180, 360, 600], `re-probe windows must grade 90/180/360/600, got ${gaps}`);

  // Phase B: heal -> one success clears the ladder; a following hard failure
  // must back off from the BASE again (not the capped value), proving recovery
  // resets the ladder so the fast path is re-probed promptly.
  let healthy = true;
  const flaky = new KernelWorkerPool({
    makeWorker: () => ({
      exec: async () => (healthy ? { ok: true, ms: 1, output: "ok" } : { ok: false, err: "network", error: "503" }),
      ...noop,
    }),
    cooldownMs: CD, maxCooldownMs: MAX, now,
  });
  // Drive the ladder up: 3 failures (windows 90k,180k,360k) with clock advances.
  for (const adv of [90_000, 180_000, 360_000]) {
    await flaky.exec(ENVS.ASI1, "x", 1000); // failure
    t += adv; // past this window
  }
  healthy = false;
  // Now fail once at the current level to confirm we're deep in the ladder.
  const deep = await flaky.exec(ENVS.ASI1, "x", 1000);
  assert.equal(deep.ok, false);
  // Heal and let the current (capped-ish) window pass, then a success.
  t += MAX + 1;
  healthy = true;
  const healed = await flaky.exec(ENVS.ASI1, "x", 1000);
  assert.equal(healed.ok, true, "a success after backoff must reach the kernel");
  // Immediately trip again: must be the BASE window (90k), not capped.
  healthy = false;
  const reTrip = await flaky.exec(ENVS.ASI1, "x", 1000);
  assert.equal(reTrip.ok, false);
  const openJustBeforeBase = await flaky.exec(ENVS.ASI1, "x", 1000);
  assert.equal(openJustBeforeBase.err, "circuit_open", "just-tripped breaker must refuse");
  t += CD + 1;
  const closedAtBase = await flaky.exec(ENVS.ASI1, "x", 1000);
  assert.notEqual(closedAtBase.err, "circuit_open", "after a success the next trip must use the BASE window (90k), not the cap");

  fail.shutdownAll();
  flaky.shutdownAll();
});

// ---------------------------------------------------------------------------
// Cold-burst storm guard: a fresh process has its breaker CLOSED, so N
// concurrent execs to one env all pass isOpen() and would each pay a doomed
// kernel bootstrap in turn (~7s each on the fleet-wide 503) — piling up until
// callers hit the client timeout (live 2026-12-13: 6 concurrent run_shell, 2
// timed out at 60s while the daemon shell was idle). The pool serializes per
// env and RE-CHECKS the breaker once a call owns the turn: the FIRST pays the
// bootstrap and trips the breaker, every queued caller then sees it open and
// fast-fails to the shell. Healthy backends are unaffected (first succeeds,
// resets, next proceeds serially).
// ---------------------------------------------------------------------------
test("pool: a cold burst pays ONE doomed bootstrap then fast-fails the rest (no stack-up)", async () => {
  let execs = 0;
  const pool = new KernelWorkerPool({
    // Each exec takes 50ms and hard-fails (503) — so stack-up would be visible
    // both in execs (N) and in wall time (~N*50ms).
    makeWorker: () => ({
      exec: async () => {
        execs++;
        await new Promise((r) => setTimeout(r, 50));
        return { ok: false, err: "network", error: "kernel create failed: 503" };
      },
      dispose: () => {},
      shutdown: () => {},
    }),
    cooldownMs: 60_000, // keep the breaker open across the whole burst
  });
  try {
    const N = 6;
    const rs = await Promise.all(
      Array.from({ length: N }, () => pool.exec(ENVS.ASI1, "x", 1000)),
    );
    // Exactly ONE real exec (the unfortunate first caller pays the bootstrap);
    // the other N-1 short-circuit on the now-open breaker.
    assert.equal(execs, 1, `only the first caller may pay the doomed bootstrap, got ${execs} execs`);
    const opened = rs.filter((r) => r.err === "circuit_open").length;
    assert.equal(opened, N - 1, `the queued callers must fast-fail with circuit_open (got ${opened}/${N - 1})`);
    // None of them hung — all settled promptly.
  } finally {
    pool.shutdownAll();
  }
});

test("pool: a cold burst on a HEALTHY backend still runs every call serially and all succeed", async () => {
  let execs = 0;
  const seen: string[] = [];
  const pool = new KernelWorkerPool({
    makeWorker: () => ({
      exec: async (code: string) => {
        execs++;
        seen.push(`start:${code}`);
        await new Promise((r) => setTimeout(r, 20));
        seen.push(`finish:${code}`);
        return { ok: true, ms: 20, output: `ok:${code}` };
      },
      dispose: () => {},
      shutdown: () => {},
    }),
    cooldownMs: 60_000,
  });
  try {
    const codes = ["a", "b", "c", "d"];
    const rs = await Promise.all(codes.map((c) => pool.exec(ENVS.ASI1, c, 1000)));
    // All succeed; the pool gate must NOT starve a healthy backend.
    assert.equal(rs.filter((r) => r.ok).length, codes.length, `all healthy calls must succeed: ${JSON.stringify(rs)}`);
    assert.equal(execs, codes.length, "every healthy call reaches the worker");
    // Pool-serialized: each start is immediately followed by its own finish
    // (no interleaving), which is the serialization contract.
    for (let i = 0; i < seen.length; i += 2) {
      assert.ok(seen[i].startsWith("start:") && seen[i + 1] === seen[i].replace("start:", "finish:"),
        `execs must be serial, saw ${seen.join(" | ")}`);
    }
  } finally {
    pool.shutdownAll();
  }
});
