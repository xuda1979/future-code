#!/usr/bin/env node
/**
 * Huanxin MCP adapter — exposes aihuanxin.cn train-dev environments (ASI1-4)
 * as MCP tools to Future Code over stdio.
 *
 *   Future Code  ──MCP stdio──▶  this server  ──loopback HTTP──▶  resident
 *                                                                 browser daemon
 *                                                                 (owns SSO + xterm)
 *
 * Run standalone or wire it into a project `.mcp.json`:
 *   "huanxin": { "command": "node", "args": ["--experimental-strip-types",
 *               "<repo>/adapters/huanxin/mcp-server.ts"] }
 *
 * IMPORTANT: stdout is the MCP transport. ALL human logging goes to stderr.
 */
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { DaemonClient, HuanxinClientError } from "./client.ts";
import { ENVS, ENV_NAMES, requireEnv, type EnvSpec } from "./envs.ts";
import { KernelWorkerPool } from "./kernel-worker-client.ts";
import { DaemonSupervisor, defaultSupervisorDeps } from "./supervisor.ts";
import {
  buildCapturedCommand,
  buildCodeCommand,
  CAPTURE_CAP_BYTES,
  buildProgramViaKernelCode,
  buildReadFileChunkCommand,
  buildReadFileCommand,
  buildReadFileSizedCommand,
  buildReadFileViaKernelCode,
  buildShellViaKernelCode,
  buildWriteFileCommand,
  buildWriteFileViaKernelCode,
  decodeBase64Payload,
  parseCapturedOutput,
  parseSizedRead,
  type ShellScriptOptions,
} from "./commands.ts";

/** Hard caps so a runaway command cannot flood the model context. */
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_READ_BYTES = 1024 * 1024;

/**
 * Stable per-process kernel session id, sent with in-daemon /kernel calls.
 * NOTE: the current daemon IGNORES it — /kernel serves one shared kernel per
 * env behind the daemon's global lock, so the daemon fallback path has NO
 * per-session namespace isolation (state can leak across sessions; calls
 * serialize). Per-process isolation is a property of the primary CDP
 * dedicated-page path (KernelWorkerPool: own page + kernel per env per MCP
 * process). Derived from the future-code session id when present (stable
 * across MCP reconnects within one session), else a random per-process id.
 */
const KERNEL_SESSION_ID = (() => {
  const fromEnv =
    process.env.FUTURE_SESSION_ID ||
    process.env.FUTURE_SESSION ||
    process.env.CLAUDE_SESSION_ID ||
    "";
  const base = fromEnv.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
  const rand = Math.random().toString(36).slice(2, 10);
  return base ? `s-${base}` : `s-${process.pid}-${rand}`;
})();

/** The daemon surface the MCP tools rely on (structural so tests can fake it). */
export type DaemonLike = Pick<DaemonClient, "health" | "exec"> &
  Partial<Pick<DaemonClient, "kernel" | "kernelDrop">>;

export function clip(text: string, limit = MAX_OUTPUT_BYTES): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= limit) return { text, truncated: false };
  // A raw byte slice can land mid-UTF-8-sequence, so the tail decode yields a
  // replacement char (U+FFFD) at the boundary — corrupting the last visible
  // char of multibyte output. Back the cut up over any continuation bytes
  // (10xxxxxx) to the start of the last complete code point.
  let cut = limit;
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut--;
  return {
    text: buf.subarray(0, cut).toString("utf8") + `\n…[truncated ${buf.length - cut} bytes]`,
    truncated: true,
  };
}

function ok(obj: unknown): { content: { type: "text"; text: string }[]; isError?: boolean } {
  return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] };
}

function fail(message: string): { content: { type: "text"; text: string }[]; isError: true } {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** True when the client budget fired against a connection-accepted daemon. */
function isClientTimeout(e: unknown): boolean {
  return e instanceof HuanxinClientError && e.kind === "timeout";
}

/**
 * Saturation-latch window for the Nth consecutive client-side daemon timeout
 * (streak >= 1). Doubles from `base` per timeout, capped at `cap`. Pure so the
 * escalation policy is unit-testable without a live daemon. `streak` is clamped
 * before the exponent so a long outage cannot overflow 2**n to Infinity (which
 * would still Math.min to `cap`, but the clamp keeps the math explicit).
 */
export function escalatedLatchMs(streak: number, base: number, cap: number): number {
  const n = Math.max(1, Math.floor(streak));
  return Math.min(cap, base * 2 ** Math.min(n - 1, 16));
}

/**
 * Run a command in the env via the daemon's in-page xterm shell, but through
 * the viewport-safe capture wrapper (buildCapturedCommand): combined output is
 * captured to a temp file (head-preserving, capped at CAPTURE_CAP_BYTES) and a
 * tail sentinel carries the real exit status, captured byte size and temp-file
 * path. The xterm capture only sees the visible viewport (~4.6 KB TAIL), so
 * without this a long command silently loses its head while reporting
 * truncated:false (verified live on ASI2 2026-12-13).
 *
 * Semantics with the capped, head-preserving file:
 *   - The file holds the FIRST `bytes` bytes of output (capped at the bound).
 *   - `truncated:true` when the daemon viewport dropped part of the file — then
 *     `outputPath` + `totalBytes` let the caller read the rest via read_file.
 *   - `capped:true` when the file itself hit the bound (output flooded past
 *     CAPTURE_CAP_BYTES); `outputPath` is still where that prefix lives.
 * A missing sentinel (mktemp failed / capture dropped tail) degrades but flags
 * truncated:true so the model is never told the output is complete when we
 * cannot prove it.
 */
async function runCapturedInEnv(
  client: DaemonLike,
  command: string,
  opts: ShellScriptOptions,
  waitMs: number,
  onTimeout?: () => void,
  onSuccess?: () => void,
  extra?: Record<string, unknown>,
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  const x = extra ?? {};
  try {
    const res = await client.exec(buildCapturedCommand(command, opts), waitMs);
    // The shell actually answered — clear any escalated saturation streak so a
    // later one-off timeout restarts from the base window.
    onSuccess?.();
    const raw = res.output ?? "";
    const cap = parseCapturedOutput(raw);
    const body = cap ? cap.output : raw;
    const clipped = clip(body);
    if (!cap) {
      // No sentinel: cannot prove completeness — never silently claim it.
      return ok({
        env: res.envName,
        ...x,
        ok: res.ok,
        exitStatus: res.commandStatus,
        commandOk: res.commandOk,
        durationMs: res.durationMs,
        truncated: true,
        truncatedUnknown: true,
        output: clipped.text,
        ...(res.error ? { error: res.error } : {}),
      });
    }
    if (cap.path === "-") {
      // Degraded path: mktemp failed, so the command ran directly to the
      // viewport (no capture file). It still ran and its real status is known,
      // but completeness cannot be proven and there is no file to read — never
      // emit a bogus outputPath.
      return ok({
        env: res.envName,
        ...x,
        ok: cap.status === 0,
        exitStatus: cap.status,
        durationMs: res.durationMs,
        truncated: true,
        truncatedUnknown: true,
        output: clipped.text,
        ...(res.error ? { error: res.error } : {}),
      });
    }
    // The file holds `cap.bytes` bytes; the viewport capture may have handed us
    // fewer (tail-only). Either the viewport clipped a complete file, or the
    // file itself hit the bound — both mean the inline `output` is incomplete.
    const bodyBytes = Buffer.byteLength(body, "utf8");
    const capped = cap.bytes >= CAPTURE_CAP_BYTES;
    const viewportLost = bodyBytes < cap.bytes || clipped.truncated;
    const lost = viewportLost || capped;
    return ok({
      env: res.envName,
      ...x,
      ok: cap.status === 0,
      exitStatus: cap.status,
      durationMs: res.durationMs,
      truncated: lost,
      ...(capped ? { capped: true } : {}),
      ...(lost ? { outputPath: cap.path, totalBytes: cap.bytes } : { outputPath: cap.path }),
      output: clipped.text,
    });
  } catch (e) {
    onTimeout?.(isClientTimeout(e));
    return fail(errorText(e));
  }
}

function errorText(e: unknown): string {
  if (e instanceof HuanxinClientError) return `[${e.kind}] ${e.message}`;
  return e instanceof Error ? e.message : String(e);
}

const ENV_SCHEMA = {
  type: "string",
  enum: [...ENV_NAMES],
  description: `Target environment: ${ENV_NAMES.join(", ")}.`,
} as const;

const TOOLS = [
  {
    name: "list_environments",
    description:
      "List the Huanxin train-dev environments (ASI1/ASI2/ASI3/ASI4) with live daemon health (ready, shell surface, auth drift, busy).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "environment_health",
    description: "Report one environment's resident-daemon health and readiness.",
    inputSchema: {
      type: "object",
      properties: { env: ENV_SCHEMA },
      required: ["env"],
      additionalProperties: false,
    },
  },
  {
    name: "run_shell",
    description:
      "Run a shell command in the environment's interactive shell and return output + exit status. " +
      "Background processes MUST redirect stdout+stderr, e.g. `cmd >log 2>&1 &` or `cmd >/dev/null 2>&1 &`: " +
      "an unredirected `cmd &` keeps the output-capture pipe open after the command returns, so this call " +
      "(and the single-threaded env shell) blocks until that background process exits — potentially for hours " +
      "for a long-running job. Launch long jobs detached-and-redirected the same way (`nohup cmd >log 2>&1 &`).",
    inputSchema: {
      type: "object",
      properties: {
        env: ENV_SCHEMA,
        command: { type: "string", description: "Shell command (POSIX bash).", maxLength: 100000 },
        cwd: { type: "string", description: "Optional working directory to cd into first." },
        waitMs: { type: "integer", minimum: 1000, maximum: 1_500_000, description: "Max wait (default 120000)." },
      },
      required: ["env", "command"],
      additionalProperties: false,
    },
  },
  {
    name: "run_code",
    description: "Run a code snippet via python3 / node / bash over stdin and return output + exit status.",
    inputSchema: {
      type: "object",
      properties: {
        env: ENV_SCHEMA,
        code: { type: "string", description: "Program source.", maxLength: 200000 },
        interpreter: { type: "string", enum: ["python3", "node", "bash"], description: "Runtime (default python3)." },
        cwd: { type: "string", description: "Optional working directory." },
        waitMs: { type: "integer", minimum: 1000, maximum: 1_500_000 },
      },
      required: ["env", "code"],
      additionalProperties: false,
    },
  },
  {
    name: "run_kernel",
    description:
      "FAST PATH: run Python in the environment's persistent Jupyter kernel (~150-250ms warm, vs ~0.5-2.7s for run_shell). Variables/imports persist across calls. Use for iterative ML debugging, quick data checks, and tight edit-run loops. Falls back to run_shell if the kernel fast path is unavailable (e.g. ASI3 not yet provisioned).",
    inputSchema: {
      type: "object",
      properties: {
        env: ENV_SCHEMA,
        code: { type: "string", description: "Python source to execute in the kernel.", maxLength: 200000 },
        timeoutMs: { type: "integer", minimum: 1000, maximum: 3_600_000, description: "Exec timeout (default 60000)." },
      },
      required: ["env", "code"],
      additionalProperties: false,
    },
  },
  {
    name: "read_file",
    description: "Read a file from the environment (lossless via base64) and return its contents.",
    inputSchema: {
      type: "object",
      properties: {
        env: ENV_SCHEMA,
        path: { type: "string", description: "Absolute file path inside the env." },
        maxBytes: { type: "integer", minimum: 1, maximum: MAX_READ_BYTES, description: "Max bytes to read (default 262144)." },
        waitMs: { type: "integer", minimum: 1000, maximum: 1_500_000 },
      },
      required: ["env", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "write_file",
    description: "Write a file into the environment (creates parent dirs). Content is utf8 text or base64.",
    inputSchema: {
      type: "object",
      properties: {
        env: ENV_SCHEMA,
        path: { type: "string", description: "Absolute file path inside the env." },
        content: { type: "string", description: "File content.", maxLength: 2_000_000 },
        encoding: { type: "string", enum: ["utf8", "base64"], description: "Content encoding (default utf8)." },
        waitMs: { type: "integer", minimum: 1000, maximum: 1_500_000 },
      },
      required: ["env", "path", "content"],
      additionalProperties: false,
    },
  },
] as const;

/** Minimal surface of the CDP kernel worker pool used by run_kernel. */
export interface KernelPoolLike {
  exec(spec: EnvSpec, code: string, timeoutMs: number): Promise<{
    ok: boolean;
    ms?: number;
    output?: string;
    result?: string;
    err?: string;
    error?: string;
  }>;
}

export interface HuanxinServerOptions {
  /** Daemon client factory; defaults to the real 127.0.0.1 DaemonClient. */
  createClient?: (spec: EnvSpec) => DaemonLike;
  /**
   * CDP dedicated-page kernel pool (fast + stable path). Defaults to a real
   * pool; pass `null` to disable (tests) or a fake to stub it.
   */
  kernelPool?: KernelPoolLike | null;
  /**
   * Daemon supervisor: auto-starts a dead daemon, logs in on auth drift, and
   * runs a keepalive loop so `huanxin(...)` never fails just because the
   * resident daemon died or its SSO lapsed. In production (no injected
   * `createClient`) a real supervisor is created; tests pass `null`.
   */
  supervisor?: DaemonSupervisor | null;
}

/**
 * Build the MCP server instance. Kept importable (no module-load side effects)
 * so tests can drive it over InMemoryTransport with a fake daemon client.
 */
export function createHuanxinServer(opts: HuanxinServerOptions = {}): Server {
  const createClient = opts.createClient ?? ((spec: EnvSpec) => new DaemonClient(spec));
  // CDP dedicated-page worker pool is the primary run_kernel transport. It is
  // immune to the daemon's shell lock (verified ~0.4s while a long command
  // holds the daemon) and gives each session its own kernel on a shared env.
  const kernelPool: KernelPoolLike | null =
    opts.kernelPool === undefined ? new KernelWorkerPool() : opts.kernelPool;

  // Daemon supervisor: keeps the resident browser daemons alive + logged in.
  // Only constructed in production (no injected client, not disabled); tests
  // pass `supervisor: null`. It auto-starts a dead daemon, logs in on auth
  // drift, and runs a low-frequency keepalive so an idle pool never rots.
  // Production (no injected client) gets the real supervisor; an injected
  // client means tests/wrappers manage the daemon themselves, so skip it.
  const supervisor: DaemonSupervisor | null =
    opts.supervisor !== undefined
      ? opts.supervisor
      : opts.createClient
        ? null
        : new DaemonSupervisor({
            deps: defaultSupervisorDeps((spec) => createClient(spec).health()),
            envs: ENV_NAMES.map((n) => ENVS[n]),
            keepaliveMs: Number(process.env.HX_KEEPALIVE_MS ?? 120_000),
          });
  supervisor?.startKeepalive();

  // Sticky per-env saturation latch: set when admit() refuses or a daemon-shell
  // call times out; all exec calls to that env are refused for the latch window
  // even as the queue briefly dips.
  const saturatedUntil = new Map<string, number>();
  // Consecutive-timeout streak per env. A fixed base latch is not enough: a jam
  // that outlives the 60s base keeps re-timing-out because inter-call gaps in a
  // real session routinely exceed 60s, so the latch has always expired before
  // the next poll and EVERY poll re-pays the full client budget (~90-150s).
  // Live 2026-12-16 quantum-services: 103 sequential timeouts = 3.4h of pure
  // stall on two daemons, median 94s each. Escalate the latch window on each
  // consecutive timeout so a persisting jam is refused fast (2ms) for
  // progressively longer, then reset on the first call the shell actually
  // answers so recovery stays automatic and a one-off timeout does not leave
  // the latch inflated.
  const saturationStreak = new Map<string, number>();
  const admitLatchMs = () => Number(process.env.HX_ADMIT_LATCH_MS ?? 60_000);
  const admitLatchMaxMs = () => Number(process.env.HX_ADMIT_LATCH_MAX_MS ?? 600_000);

  // Sticky per-env latch for the IN-DAEMON /kernel transport (run_kernel path 2).
  // The daemon's Jupyter backend can be down (observed fleet-wide HTTP 500
  // "kernel create http 503") while the daemon in-page shell stays perfectly
  // healthy. The CDP pool (path 1) has its own circuit breaker; the in-daemon
  // path had NONE, so every run_kernel re-paid a doomed ~0.8s /kernel attempt
  // before the shell fallback. Latch here (mirrors the CDP breaker) so kept-down
  // backends are skipped and auto-re-probed once the window elapses.
  const kernelDownUntil = new Map<string, number>();
  const kernelLatchMs = () => Number(process.env.HX_KERNEL_DAEMON_LATCH_MS ?? 60_000);

  /**
   * Arm the saturation latch after a daemon-shell call actually timed out on
   * the client. The daemon's /health snapshot can report idle
   * (busy:false, pending:0, busyAgeMs:0) while its serial shell is still
   * draining a long command — so admit() lets the call through, then it strands
   * behind the lock for the full client budget and times out. That repeats each
   * retry (live 2026-12-11: session 28bbe587 re-handed ASI4 a call every ~2 min
   * for ~1h — each payed 51–93s — because the snapshot kept looking idle).
   * A timeout is ground truth the shell is jammed; latch it so subsequent
   * calls refuse fast instead of re-paying the full budget.
   *
   * The latch WINDOW escalates on each consecutive timeout (base → ×2 → … →
   * capped at admitLatchMaxMs). A fixed 60s base is defeated by real sessions:
   * the model's own retry pacing (and its intervening thinking) routinely
   * leaves >60s between polls, so a persisting jam re-times-out on every poll
   * and each one re-pays the full client budget. Live 2026-12-16
   * quantum-services: 103 sequential timeouts on two daemons = 3.4h of pure
   * stall, median 94s each, gaps 100–1800s. Escalation makes a jam that keeps
   * timing out get refused fast (2ms) for minutes at a time instead of being
   * re-probed and re-paying ~94–150s per attempt. The streak (and thus the
   * window) resets on the first call the shell actually answers — see
   * resetSaturation — so recovery stays automatic and a one-off timeout does
   * not leave the latch inflated.
   */
  function armSaturation(spec: EnvSpec): void {
    const streak = (saturationStreak.get(spec.name) ?? 0) + 1;
    saturationStreak.set(spec.name, streak);
    const escalated = escalatedLatchMs(streak, admitLatchMs(), admitLatchMaxMs());
    saturatedUntil.set(spec.name, Date.now() + escalated);
    console.error(
      `[huanxin-mcp] daemon call to ${spec.name} timed out (shell busy behind an ` +
        `idle-looking snapshot); arming saturation latch for ${escalated}ms ` +
        `(consecutive-timeout streak ${streak})`,
    );
  }

  /**
   * Clear the saturation streak after a call the shell actually answered, so
   * the next timeout (if the env re-jams) restarts from the base window rather
   * than an inflated one. Called on every successful daemon-shell exec.
   */
  function resetSaturation(spec: EnvSpec): void {
    saturationStreak.delete(spec.name);
  }

  /**
   * Admission control for the daemon's in-page xterm shell. The shell is a
   * single global mutex with an UNCAPPED FIFO queue, so a background flood (e.g.
   * training telemetry) can pile up hundreds of waiters and starve an
   * interactive call for tens of seconds — which then just times out at the
   * client. When the queue is over the cap we REFUSE the call fast and tell the
   * model the situation, instead of silently enqueuing and blocking.
   *
   * Call sites are the daemon-shell fallback paths only: since 08d01a9 the CDP
   * Jupyter-kernel attempt runs FIRST and un-gated (the dedicated kernel page
   * never touches the daemon shell lock, so a shell-saturated env can still
   * have a healthy kernel — gating before CDP refused the one path that
   * works). Refusing fast here (2ms) beats enqueuing behind a backlog that
   * strands the call ~60s. Cap tunable via HX_MAX_QUEUE_DEPTH.
   */
  async function admit(spec: EnvSpec): Promise<{ content: { type: "text"; text: string }[]; isError: true } | null> {
    const cap = Number(process.env.HX_MAX_QUEUE_DEPTH ?? 20);
    const staleBusyMs = Number(process.env.HX_ADMIT_STALE_BUSY_MS ?? 60_000);
    const latchMs = Number(process.env.HX_ADMIT_LATCH_MS ?? 60_000);
    // Sticky latch: once an env is seen saturated, refuse ALL its exec calls for
    // the next latchMs even if a health() snapshot momentarily looks OK. Without
    // this, a call sneaks in during a queue dip, then strands behind the re-filled
    // jam for ~60s (exactly what the admission control exists to prevent).
    const latchUntil = saturatedUntil.get(spec.name) ?? 0;
    if (Date.now() < latchUntil) {
      const busyS = Math.max(0, Math.round((latchUntil - Date.now()) / 1000));
      return fail(
        `${spec.name} shell recently saturated and is still draining; refusing for ~${busyS}s more. ` +
          `Was refused to keep this call from blocking behind the backlog. ` +
          `The fast Jupyter-kernel path is unavailable for ${spec.name} (SSO/kernel not usable), so ` +
          `this env's serial shell is the only transport and it is overloaded. ` +
          `Wait for the queue to drain, reduce background pollers hitting ${spec.name}, or use a less busy env.`,
      );
    }
    try {
      const h = await createClient(spec).health();
      const pending = Number((h as Record<string, unknown>).pendingRequestCount ?? 0);
      const busyAgeMs = Number((h as Record<string, unknown>).busyAgeMs ?? 0);
      const busy = Boolean((h as Record<string, unknown>).busy);
      // Refuse when the shell is busy with ANY waiter queued (a healthy env
      // always has pending=0 at rest; on a jammed env a call that sneaks in
      // during a momentary dip strands ~60s behind commands that each take
      // 10-110s), OR when the current command has held the shell stale-busy
      // well past any sane foreground command (exec hard-deadline), OR when
      // the queue is AT/AX the hard cap. Any of these => refuse fast with a
      // clear message instead of enqueuing behind the backlog.
      const saturated = (busy && pending >= 1) || busyAgeMs > staleBusyMs || (Number.isFinite(pending) && pending >= cap);
      if (saturated) {
        saturatedUntil.set(spec.name, Date.now() + latchMs);
        const busyS = Math.round(busyAgeMs / 1000);
        return fail(
          `${spec.name} shell is saturated: ${pending} requests queued (current command busy ${busyS}s), ` +
            `cap ${cap}. Refused to enqueue so this call does not block behind the backlog. ` +
            `The fast Jupyter-kernel path is unavailable for ${spec.name} (SSO/kernel not usable), so ` +
            `this env's serial shell is the only transport and it is overloaded. ` +
            `Wait for the queue to drain, reduce background pollers hitting ${spec.name}, or use a less busy env.`,
        );
      }
    } catch {
      // Daemon unreachable/slow on /health: don't block here — let ensure()/exec
      // surface the real transport error with its own message.
    }
    return null;
  }

  /**
   * Ensure an env's daemon is reachable + ready + authenticated before an
   * exec. Returns an error result to surface to the model, or null if usable.
   */
  async function ensure(spec: EnvSpec): Promise<{ content: { type: "text"; text: string }[]; isError: true } | null> {
    if (!supervisor) return null;
    const r = await supervisor.ensureReady(spec);
    if (r.ok) return null;
    return fail(
      `[${r.action}] ${spec.name} not ready after ${r.waitedMs}ms${r.detail ? `: ${r.detail}` : ""}`,
    );
  }

  const server = new Server(
    { name: "future-code-huanxin", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;
    const a = args as Record<string, unknown>;
    console.error(`[huanxin-mcp] tool=${name} env=${String(a.env ?? "-")}`);

    try {
      switch (name) {
        case "list_environments": {
          const cap = Number(process.env.HX_MAX_QUEUE_DEPTH ?? 20);
          const raw = await Promise.all(
            ENV_NAMES.map(async (n) => {
              const spec = ENVS[n];
              try {
                const h = await createClient(spec).health();
                const pending = Number((h as Record<string, unknown>).pendingRequestCount ?? 0);
                const busyAgeMs = Number((h as Record<string, unknown>).busyAgeMs ?? 0);
                const saturated =
                  (h.busy === true && pending >= 1) || busyAgeMs > 60_000 || pending >= cap;
                return {
                  name: n,
                  envId: spec.envId,
                  port: spec.port,
                  reachable: true,
                  ready: h.ready,
                  startupState: h.startupState,
                  shellSurfaceReady: h.shellSurfaceReady,
                  busy: h.busy,
                  saturated,
                  pendingRequestCount: pending,
                  busyAgeMs,
                  authDriftDetected: h.authDriftDetected,
                  uptime: h.uptime,
                  commandCount: h.commandCount,
                  healthSummary: h.healthSummary,
                  ...(h.startupError ? { startupError: h.startupError } : {}),
                };
              } catch (e) {
                return { name: n, envId: spec.envId, port: spec.port, reachable: false, error: errorText(e) };
              }
            }),
          );
          // Recommend only envs that are actually usable: reachable, ready and
          // NOT saturated. The old message hardcoded "use ASI1/ASI2/ASI4", which
          // recommended the saturated env itself and other jammed envs (live
          // 2026-12-11: ASI1/2/3 all saturated, only ASI4 free) — actively
          // misdirecting the model into re-targeting a jammed shell.
          const usable = raw
            .filter((r) => r.reachable && r.ready && !("saturated" in r && r.saturated))
            .map((r) => r.name);
          const hint =
            usable.length > 0
              ? `use ${usable.join("/")}`
              : `no env is free right now — wait for a queue to drain or reduce background pollers`;
          const rows = raw.map((r) => {
            if (!("saturated" in r) || !r.saturated) {
              return "healthSummary" in r
                ? { ...r, summary: r.healthSummary }
                : r;
            }
            return {
              ...r,
              summary:
                `${r.name} shell saturated: ${r.pendingRequestCount} queued ` +
                `(busy ${Math.round(r.busyAgeMs / 1000)}s) — exec calls refused fast; ${hint}`,
            };
          });
          return ok({ environments: rows });
        }

        case "environment_health": {
          const spec = requireEnv(a.env);
          const h = await createClient(spec).health();
          return ok({ name: spec.name, envId: spec.envId, port: spec.port, ...h });
        }

        case "run_kernel": {
          const spec = requireEnv(a.env);
          const code = String(a.code ?? "");
          if (!code) return fail("code is required");
          const timeoutMs = Math.min(Math.max(Number(a.timeoutMs ?? 60000) || 60000, 1000), 3_600_000);
          const client = createClient(spec);

          // Path 1 (fast + stable): CDP dedicated-page kernel. A dedicated
          // page/tab per env sidesteps the daemon's shell lock, so execs stay
          // fast even while a long shell/training command holds the daemon.
          if (kernelPool) {
            try {
              const res = await kernelPool.exec(spec, code, timeoutMs);
              if (res.ok || res.err === "timeout" || res.err === "worker_timeout") {
                const combined = [res.output ?? "", res.result != null ? res.result : ""]
                  .filter(Boolean)
                  .join("");
                const clipped = clip(combined);
                return ok({
                  env: spec.name,
                  path: "kernel",
                  transport: "cdp",
                  ok: res.ok,
                  durationMs: res.ms,
                  truncated: clipped.truncated,
                  output: clipped.text,
                  ...(res.err ? { kernelError: res.err } : {}),
                  ...(res.error ? { error: res.error } : {}),
                });
              }
              console.error(
                `[huanxin-mcp] cdp kernel failed for ${spec.name}: ${res.error ?? res.err ?? "unknown"}; trying in-daemon kernel`,
              );
            } catch (e) {
              console.error(
                `[huanxin-mcp] cdp kernel transport failed for ${spec.name}: ${errorText(e)}; trying in-daemon kernel`,
              );
            }
          }

          // The CDP path above does not touch the daemon, so it runs FIRST and
          // un-gated: the dedicated page sidesteps the daemon's shell lock, so a
          // shell-saturated env can still have a perfectly healthy kernel (live
          // ASI1: shell saturated, CDP kernel 224ms). The old code gated on shell
          // saturation BEFORE CDP and refused the one path that works. Only the
          // daemon-serialized paths below (2/3) need the gate + readiness.
          {
            const admitted = await admit(spec);
            if (admitted) return admitted;
          }
          const ready = await ensure(spec);
          if (ready) return ready;

          // Path 2: in-daemon /kernel (serialized with the shell lock). Gated by
          // a per-env latch: when the daemon's Jupyter backend is down (HTTP 500
          // "kernel create http 503") the call is still doomed but the in-page
          // shell is healthy, so re-probing it every call only adds ~0.8s of
          // dead time before the shell fallback. Skip while latched; auto-
          // re-probe once the window elapses so recovery is automatic.
          let kernelTimedOut = false;
          if (typeof client.kernel === "function" && Date.now() >= (kernelDownUntil.get(spec.name) ?? 0)) {
            try {
              let res: Awaited<ReturnType<DaemonLike["kernel"]>>;
              try {
                res = await client.kernel(code, timeoutMs, KERNEL_SESSION_ID);
              } catch (e) {
                if (isClientTimeout(e)) {
                  armSaturation(spec);
                  kernelTimedOut = true;
                } else {
                  // Transport/http error (e.g. backend 500) — the kernel path is
                  // down, not merely busy. Arm the latch so the next calls skip
                  // straight to the shell instead of re-paying this attempt.
                  kernelDownUntil.set(spec.name, Date.now() + kernelLatchMs());
                }
                throw e;
              }
              const combined = [res.output ?? "", res.result != null ? res.result : ""].filter(Boolean).join("");
              const clipped = clip(combined);
              return ok({
                env: res.envName,
                path: "kernel",
                transport: "daemon",
                ok: res.ok,
                durationMs: res.ms,
                truncated: clipped.truncated,
                output: clipped.text,
                ...(res.err ? { kernelError: res.err } : {}),
                ...(res.error ? { error: res.error } : {}),
              });
            } catch (e) {
              console.error(`[huanxin-mcp] in-daemon kernel failed for ${spec.name}: ${errorText(e)}; falling back to run_shell`);
            }
          }

          // Path 3: stdin python over the shell (slow but always available).
          // Viewport-safe capture so long kernel output is not silently lost.
          // Re-admit ONLY when path 2 timed out mid-flight: that armed the
          // saturation latch (the in-daemon kernel shares the shell lock), so a
          // shell exec would strand behind the same jam. When path 2 was skipped
          // (latched down) or failed on transport, nothing armed saturation
          // since the first admit at the top of this case, so re-probing /health
          // here is a redundant round-trip.
          if (kernelTimedOut) {
            const reAdmitted = await admit(spec);
            if (reAdmitted) return reAdmitted;
          }
          // Honor the caller's timeoutMs on the shell fallback too: paths 1/2
          // (kernel) already bound the exec by timeoutMs (up to 60min), but the
          // shell path used to hardcode a 120s wait, silently killing a long
          // run_kernel computation (e.g. timeoutMs:600000) ~120s in. With the
          // kernel backend down fleet-wide this path is the ONLY transport, so
          // the mismatch affected every run_kernel.
          const waitMs = clampWait(timeoutMs);
          return runCapturedInEnv(
            client,
            buildCodeCommand(code, "python3"),
            {},
            waitMs,
            () => armSaturation(spec),
            () => resetSaturation(spec),
            // Honest transport signal: the caller asked for a PERSISTENT kernel
            // (variables survive across calls); this fallback is a ONE-SHOT
            // stdin subprocess over the shell — same result, but no namespace
            // persists between calls. Never let a shell fallback masquerade as a
            // real kernel success (the model would then assume state carried
            // over and silently break its next call).
            { transport: "shell", kernelPersistent: false, fallback: "kernel backend unavailable" },
          );
        }

        case "run_shell": {
          const spec = requireEnv(a.env);
          const command = String(a.command ?? "");
          if (!command) return fail("command is required");
          const cwd = a.cwd ? String(a.cwd) : undefined;
          const timeoutMs = clampWait(a.waitMs);
          const forceDaemon = process.env.HX_SHELL_FORCE_DAEMON === "1";

          // NOTE: the kernel-subprocess fast path below does NOT touch the daemon
          // shell lock, so shell saturation must NOT gate it (live ASI1: shell
          // saturated while the CDP kernel answered in 224ms). The daemon-shell
          // fallback at the bottom re-checks admit()/ensure() instead.

          // Fast path: run the command as a subprocess inside the persistent
          // Jupyter kernel (~0.35s) instead of the daemon's in-page xterm shell
          // (~27s). This is what makes huanxin(env, "ls -lrt") usable. The
          // daemon's shell surface is still reconciled by `ensure()`/keepalive
          // so the fallback stays warm.
          if (kernelPool && !forceDaemon) {
            try {
              const res = await kernelPool.exec(
                spec,
                buildShellViaKernelCode(command, cwd),
                timeoutMs,
              );
              if (res.ok || res.err === "timeout" || res.err === "worker_timeout") {
                const status = res.result != null ? Number(res.result) : null;
                const clipped = clip(res.output ?? "");
                return ok({
                  env: spec.name,
                  ok: res.ok && (status === null || status === 0),
                  transport: "kernel-subprocess",
                  exitStatus: Number.isFinite(status) ? status : null,
                  durationMs: res.ms,
                  truncated: clipped.truncated,
                  output: clipped.text,
                  ...(res.err ? { kernelError: res.err } : {}),
                  ...(res.error ? { error: res.error } : {}),
                });
              }
              console.error(
                `[huanxin-mcp] kernel-subprocess shell failed for ${spec.name}: ${res.error ?? res.err ?? "unknown"}; using daemon shell`,
              );
            } catch (e) {
              console.error(
                `[huanxin-mcp] kernel-subprocess shell transport failed for ${spec.name}: ${errorText(e)}; using daemon shell`,
              );
            }
          }

          // Fallback: the daemon's in-page xterm shell (slower but authoritative).
          const admitted = await admit(spec);
          if (admitted) return admitted;
          const ready = await ensure(spec);
          if (ready) return ready;
          // Use the viewport-safe captured path: raw daemon output silently
          // loses the head of long output (xterm viewport = TAIL only).
          return runCapturedInEnv(createClient(spec), command, { cwd }, timeoutMs, () => armSaturation(spec), () => resetSaturation(spec));
        }

        case "run_code": {
          const spec = requireEnv(a.env);
          const code = String(a.code ?? "");
          if (!code) return fail("code is required");
          const interp = (a.interpreter as "python3" | "node" | "bash") ?? "python3";
          if (!["python3", "node", "bash"].includes(interp)) return fail("interpreter must be python3|node|bash");
          const waitMs = clampWait(a.waitMs);
          const cwd = a.cwd ? String(a.cwd) : undefined;

          // NOTE: the kernel fast path below runs off the kernel page,
          // not the daemon shell lock, so shell saturation must NOT gate it;
          // the daemon-shell fallback re-checks admit()/ensure() instead.
          // Fast path: run the program as a subprocess inside the persistent
          // Jupyter kernel (~0.35s) instead of the daemon's in-page xterm shell
          // (~27s, serialized behind a lock a long command can hold). Same
          // semantics: a fresh subprocess, no variable leakage.
          if (kernelPool && !process.env.HX_CODE_FORCE_DAEMON) {
            try {
              const res = await kernelPool.exec(
                spec,
                buildProgramViaKernelCode(code, interp, cwd),
                waitMs,
              );
              if (res.ok || res.err === "timeout" || res.err === "worker_timeout") {
                const status = res.result != null ? Number(res.result) : null;
                const clipped = clip(res.output ?? "");
                return ok({
                  env: spec.name,
                  ok: res.ok && (status === null || status === 0),
                  transport: "kernel-subprocess",
                  exitStatus: Number.isFinite(status) ? status : null,
                  durationMs: res.ms,
                  truncated: clipped.truncated,
                  output: clipped.text,
                  ...(res.err ? { kernelError: res.err } : {}),
                  ...(res.error ? { error: res.error } : {}),
                });
              }
              console.error(
                `[huanxin-mcp] kernel-subprocess code failed for ${spec.name}: ${res.error ?? res.err ?? "unknown"}; using daemon shell`,
              );
            } catch (e) {
              console.error(
                `[huanxin-mcp] kernel-subprocess code transport failed for ${spec.name}: ${errorText(e)}; using daemon shell`,
              );
            }
          }

          const admitted = await admit(spec);
          if (admitted) return admitted;
          const ready = await ensure(spec);
          if (ready) return ready;
          const prog = buildCodeCommand(code, interp);
          // Viewport-safe capture: raw daemon output loses the head of long
          // output (xterm viewport = TAIL only) and would report truncated:false.
          return runCapturedInEnv(createClient(spec), prog, { cwd }, waitMs, () => armSaturation(spec));
        }

        case "read_file": {
          const spec = requireEnv(a.env);
          const path = String(a.path ?? "");
          if (!path) return fail("path is required");
          const maxBytes = Math.min(Number(a.maxBytes ?? 262144) || 262144, MAX_READ_BYTES);
          const waitMs = clampWait(a.waitMs);

          // NOTE: the kernel fast path below runs off the kernel page,
          // not the daemon shell lock, so shell saturation must NOT gate it;
          // the daemon-shell fallback re-checks admit()/ensure() instead.
          // Fast path: read the file inside the persistent Jupyter kernel
          // (~0.35s) instead of the daemon's in-page xterm shell (~27s, and
          // serialized behind a lock a long command can hold). Same base64
          // payload contract, so the decode below is shared with the fallback.
          // Kernel fast path yields the FULL base64 payload (streamed over the
          // CDP websocket / in-page IOPub, not the terminal DOM), so it decodes
          // whole. The daemon-shell fallback below does NOT see the whole
          // payload: the xterm capture reads only the visible viewport, so a
          // single-line multi-KB base64 comes back as a TRUNCATED suffix whose
          // length is not a multiple of 4 (`malformed base64 payload (4609
          // chars)` — the live failure in two sessions on saturated ASI4). The
          // shell path therefore reads an authoritative size, then fetches
          // viewport-safe bounded chunks and verifies the total.
          let readOutput: string | null = null;
          let readEnvName = spec.name;
          let shellBuf: Buffer | null = null;
          if (kernelPool && !process.env.HX_CODE_FORCE_DAEMON) {
            try {
              const res = await kernelPool.exec(
                spec,
                buildReadFileViaKernelCode(path, maxBytes),
                waitMs,
              );
              // Only a healthy completion is a base64 payload. A timeout is
              // NOT one: worker_timeout carries no output (it would decode as
              // a silent empty-file success) and an in-page timeout can carry
              // a partial stream (a clean prefix decodes as silently
              // truncated content) — both must fall back to the authoritative
              // daemon shell like any other kernel failure.
              if (res.ok) {
                const status = res.result != null ? Number(res.result) : null;
                if (/^ERROR:/m.test(res.output ?? "") || (status !== null && status !== 0)) {
                  return fail(`read failed (status ${status ?? "?"}): ${clip(res.output ?? "").text}`);
                }
                readOutput = res.output ?? "";
              } else {
                console.error(
                  `[huanxin-mcp] kernel-subprocess read failed for ${spec.name}: ${res.error ?? res.err ?? "unknown"}; using daemon shell`,
                );
              }
            } catch (e) {
              console.error(
                `[huanxin-mcp] kernel-subprocess read transport failed for ${spec.name}: ${errorText(e)}; using daemon shell`,
              );
            }
          }

          if (readOutput === null) {
            const admitted = await admit(spec);
            if (admitted) return admitted;
            const ready = await ensure(spec);
            if (ready) return ready;
            // Shell fallback. ONE round-trip for the common case: a combined
            // command prints the base64 body then an authoritative size sentinel
            // (buildReadFileSizedCommand). The xterm capture only sees the
            // viewport, so a payload that fits is decoded and verified whole;
            // only when the captured base64 is short vs. the sentinel size do we
            // re-read in bounded, viewport-safe chunks. This preserves the
            // single-probe latency for small files (the kernel is currently down
            // platform-wide, so the shell IS the only transport) while making
            // ordinary multi-KB reads correct instead of `malformed base64`.
            const CHUNK = 3000; // → ~4000 b64 chars/chunk, inside the ~4.6 KB window
            const shellMax = Number(process.env.HX_SHELL_READ_MAX ?? 65536) || 65536;
            try {
              const client = createClient(spec);
              const sized = await client.exec(buildReadFileSizedCommand(path, maxBytes), waitMs);
              resetSaturation(spec);
              if (!sized.commandOk) {
                return fail(`read failed (status ${sized.commandStatus}): ${clip(sized.output ?? "").text}`);
              }
              readEnvName = sized.envName;
              const parsed = parseSizedRead(sized.output ?? "");
              if (!parsed) {
                return fail(
                  `read failed: size sentinel missing from daemon output for ${JSON.stringify(path)}`,
                );
              }
              const want = Math.min(parsed.size, maxBytes);
              const first = decodeBase64Payload(parsed.b64);
              // Fast accept: the captured body decoded AND is exactly the
              // authoritative size — no truncation.
              if (first.ok && first.bytes.length === want) {
                shellBuf = first.bytes;
              } else if (want === 0) {
                shellBuf = Buffer.alloc(0);
              } else {
                // Truncated/malformed single-shot capture: re-read chunked.
                if (want > shellMax) {
                  return fail(
                    `read of ${JSON.stringify(path)} needs ${want} bytes but the kernel fast path is down and the ` +
                      `daemon shell is limited to ${shellMax} bytes/call (viewport-safe chunked reads). ` +
                      `Retry with maxBytes<=${shellMax}, or restore the Jupyter kernel backend.`,
                  );
                }
                const parts: Buffer[] = [];
                for (let off = 0; off < want; off += CHUNK) {
                  const len = Math.min(CHUNK, want - off);
                  const cres = await client.exec(buildReadFileChunkCommand(path, off, len), waitMs);
                  if (!cres.commandOk) {
                    return fail(`read failed at offset ${off} (status ${cres.commandStatus}): ${clip(cres.output ?? "").text}`);
                  }
                  const dec = decodeBase64Payload(cres.output ?? "");
                  if (!dec.ok) {
                    return fail(`${dec.reason} at offset ${off} for ${JSON.stringify(path)}`);
                  }
                  if (dec.bytes.length !== len) {
                    return fail(
                      `read truncated at offset ${off}: expected ${len} bytes, decoded ${dec.bytes.length} for ${JSON.stringify(path)}`,
                    );
                  }
                  parts.push(dec.bytes);
                  readEnvName = cres.envName;
                }
                shellBuf = Buffer.concat(parts);
              }
            } catch (e) {
              if (isClientTimeout(e)) armSaturation(spec);
              return fail(errorText(e));
            }
          }

          let buf: Buffer;
          if (shellBuf !== null) {
            buf = shellBuf;
          } else {
            // Kernel-sourced whole payload: a malformed decode is real corruption.
            const payload = decodeBase64Payload(readOutput ?? "");
            if (!payload.ok) {
              return fail(`${payload.reason} for ${JSON.stringify(path)}`);
            }
            buf = payload.bytes;
          }
          const asText = buf.toString("utf8");
          const isText = Buffer.from(asText, "utf8").equals(buf);
          if (isText) {
            const clipped = clip(asText);
            return ok({
              env: readEnvName,
              path,
              bytes: buf.length,
              encoding: "utf8",
              content: clipped.text,
              truncated: buf.length >= maxBytes || clipped.truncated,
            });
          }
          // Binary: base64 inflates ~4/3, so a large read could otherwise return
          // a payload far past MAX_OUTPUT_BYTES and flood the model context (the
          // text path is clipped; this one previously was NOT — a 1MB binary
          // read yielded ~1.37MB of base64). Bound the encoded bytes so the
          // returned base64 is a valid decodable prefix <= MAX_OUTPUT_BYTES;
          // `bytes` still reports the true read size and truncated flags the cut.
          const maxEncBytes = Math.floor(MAX_OUTPUT_BYTES / 4) * 3;
          const shown = buf.length > maxEncBytes ? buf.subarray(0, maxEncBytes) : buf;
          return ok({
            env: readEnvName,
            path,
            bytes: buf.length,
            encoding: "base64",
            content: shown.toString("base64"),
            truncated: buf.length >= maxBytes || shown.length < buf.length,
          });
        }

        case "write_file": {
          const spec = requireEnv(a.env);
          const path = String(a.path ?? "");
          if (!path) return fail("path is required");
          // content:"" is a legitimate empty-file write (create/truncate);
          // only a MISSING content argument is a parameter error. Check before
          // admit()/ensure() so no daemon side effects precede the rejection.
          if (a.content === undefined || a.content === null) return fail("content is required");
          const raw = String(a.content ?? "");
          const encoding = (a.encoding as "utf8" | "base64") ?? "utf8";
          if (!["utf8", "base64"].includes(encoding)) return fail("encoding must be utf8|base64");
          const b64 = encoding === "base64" ? raw : Buffer.from(raw, "utf8").toString("base64");
          const waitMs = clampWait(a.waitMs);

          // NOTE: the kernel fast path below runs off the kernel page,
          // not the daemon shell lock, so shell saturation must NOT gate it;
          // the daemon-shell fallback re-checks admit()/ensure() instead.
          // Fast path: write the file inside the persistent Jupyter kernel
          // (~0.35s) instead of the daemon's in-page xterm shell (~27s,
          // serialized behind a lock a long command can hold).
          if (kernelPool && !process.env.HX_CODE_FORCE_DAEMON) {
            try {
              const res = await kernelPool.exec(
                spec,
                buildWriteFileViaKernelCode(path, b64),
                waitMs,
              );
              if (res.ok || res.err === "timeout" || res.err === "worker_timeout") {
                const status = res.result != null ? Number(res.result) : null;
                const wroteOk = res.ok && (status === null || status === 0);
                return ok({
                  env: spec.name,
                  path,
                  // Report bytesWritten ONLY on a real success — on failure the
                  // write may have produced nothing/partial output, so echoing
                  // the intended length would imply N bytes landed when they did
                  // not (silent mislead; this adapter's honesty contract).
                  ...(wroteOk ? { bytesWritten: Buffer.from(b64, "base64").length } : {}),
                  ok: wroteOk,
                  exitStatus: Number.isFinite(status) ? status : null,
                  // Surface a kernel timeout (err:'timeout') so a failed write is
                  // distinguishable from an indeterminate one (the cell may have
                  // partially landed before the in-page timeout) — mirrors the
                  // kernelError field run_shell/run_code already emit.
                  ...(res.err ? { kernelError: res.err } : {}),
                  ...(wroteOk ? {} : { error: clip(res.output ?? "").text }),
                });
              }
              console.error(
                `[huanxin-mcp] kernel-subprocess write failed for ${spec.name}: ${res.error ?? res.err ?? "unknown"}; using daemon shell`,
              );
            } catch (e) {
              console.error(
                `[huanxin-mcp] kernel-subprocess write transport failed for ${spec.name}: ${errorText(e)}; using daemon shell`,
              );
            }
          }

          const admitted = await admit(spec);
          if (admitted) return admitted;
          const ready = await ensure(spec);
          if (ready) return ready;
          let res: Awaited<ReturnType<DaemonLike["exec"]>>;
          try {
            res = await createClient(spec).exec(buildWriteFileCommand(path, b64), waitMs);
            resetSaturation(spec);
          } catch (e) {
            if (isClientTimeout(e)) armSaturation(spec);
            return fail(errorText(e));
          }
          return ok({
            env: res.envName,
            path,
            // Same honesty contract as the kernel path: only claim bytesWritten
            // when the write actually succeeded. On failure the file may be
            // absent/partial, so the intended length would be a false claim.
            ...(res.commandOk ? { bytesWritten: Buffer.from(b64, "base64").length } : {}),
            ok: res.commandOk,
            exitStatus: res.commandStatus,
            ...(res.commandOk ? {} : { error: clip(res.output ?? "").text }),
          });
        }

        default:
          return fail(`unknown tool: ${name}`);
      }
    } catch (e) {
      return fail(errorText(e));
    }
  });

  return server;
}

function clampWait(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return 120_000;
  return Math.min(Math.max(Math.floor(n), 1000), 1_500_000);
}

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  const server = createHuanxinServer();
  await server.connect(transport);
  console.error(
    `[huanxin-mcp] ready — ${ENV_NAMES.map((n) => `${n}:${ENVS[n].port}`).join(" ")}`,
  );
}

/** True when this file is the node entry point (vs being imported by tests). */
function isDirectlyRun(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return (
      import.meta.url === pathToFileURL(argv1).href ||
      import.meta.url === pathToFileURL(realpathSync(argv1)).href
    );
  } catch {
    return false;
  }
}

if (isDirectlyRun()) {
  main().catch((e) => {
    console.error("[huanxin-mcp] fatal:", errorText(e));
    process.exit(1);
  });
}
