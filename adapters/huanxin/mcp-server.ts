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
  buildCodeCommand,
  buildReadFileCommand,
  buildShellCommand,
  buildShellViaKernelCode,
  buildWriteFileCommand,
  decodeBase64Payload,
} from "./commands.ts";

/** Hard caps so a runaway command cannot flood the model context. */
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_READ_BYTES = 1024 * 1024;

/**
 * Stable per-process kernel session id. Each future-code session spawns its
 * own MCP server process, so this isolates this session's Jupyter kernel
 * (own namespace) from every other session sharing the same env. Derived from
 * the future-code session id when present (so it is stable across MCP
 * reconnects within one session), else a random per-process id.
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

function clip(text: string, limit = MAX_OUTPUT_BYTES): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= limit) return { text, truncated: false };
  return {
    text: buf.subarray(0, limit).toString("utf8") + `\n…[truncated ${buf.length - limit} bytes]`,
    truncated: true,
  };
}

function ok(obj: unknown): { content: { type: "text"; text: string }[]; isError?: boolean } {
  return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] };
}

function fail(message: string): { content: { type: "text"; text: string }[]; isError: true } {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** Run a built command in the env via the daemon, clipping output and surfacing status. */
async function runInEnv(
  client: DaemonLike,
  command: string,
  waitMs: number,
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  try {
    const res = await client.exec(command, waitMs);
    const clipped = clip(res.output ?? "");
    return ok({
      env: res.envName,
      ok: res.ok,
      exitStatus: res.commandStatus,
      commandOk: res.commandOk,
      durationMs: res.durationMs,
      truncated: clipped.truncated,
      output: clipped.text,
      ...(res.error ? { error: res.error } : {}),
    });
  } catch (e) {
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
      "Run a shell command in the environment's interactive shell and return output + exit status.",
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
          const rows = await Promise.all(
            ENV_NAMES.map(async (n) => {
              const spec = ENVS[n];
              try {
                const h = await createClient(spec).health();
                return {
                  name: n,
                  envId: spec.envId,
                  port: spec.port,
                  reachable: true,
                  ready: h.ready,
                  startupState: h.startupState,
                  shellSurfaceReady: h.shellSurfaceReady,
                  busy: h.busy,
                  authDriftDetected: h.authDriftDetected,
                  uptime: h.uptime,
                  commandCount: h.commandCount,
                  summary: h.healthSummary,
                  ...(h.startupError ? { startupError: h.startupError } : {}),
                };
              } catch (e) {
                return { name: n, envId: spec.envId, port: spec.port, reachable: false, error: errorText(e) };
              }
            }),
          );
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

          // The CDP path above does not touch the daemon, so it needs no
          // readiness gate. Paths 2/3 do — ensure the daemon is up + logged in
          // before we depend on it (auto-start / auto-login / keepalive).
          const ready = await ensure(spec);
          if (ready) return ready;

          // Path 2: in-daemon /kernel (serialized with the shell lock).
          if (typeof client.kernel === "function") {
            try {
              const res = await client.kernel(code, timeoutMs, KERNEL_SESSION_ID);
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
          const waitMs = clampWait(undefined);
          return runInEnv(client, buildCodeCommand(code, "python3"), waitMs);
        }

        case "run_shell": {
          const spec = requireEnv(a.env);
          const command = String(a.command ?? "");
          if (!command) return fail("command is required");
          const cwd = a.cwd ? String(a.cwd) : undefined;
          const timeoutMs = clampWait(a.waitMs);
          const forceDaemon = process.env.HX_SHELL_FORCE_DAEMON === "1";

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
          const ready = await ensure(spec);
          if (ready) return ready;
          const cmd = buildShellCommand(command, { cwd });
          return runInEnv(createClient(spec), cmd, timeoutMs);
        }

        case "run_code": {
          const spec = requireEnv(a.env);
          const code = String(a.code ?? "");
          if (!code) return fail("code is required");
          const interp = (a.interpreter as "python3" | "node" | "bash") ?? "python3";
          if (!["python3", "node", "bash"].includes(interp)) return fail("interpreter must be python3|node|bash");
          const ready = await ensure(spec);
          if (ready) return ready;
          const waitMs = clampWait(a.waitMs);
          const prog = buildCodeCommand(code, interp);
          const cmd = a.cwd ? buildShellCommand(prog, { cwd: String(a.cwd) }) : prog;
          return runInEnv(createClient(spec), cmd, waitMs);
        }

        case "read_file": {
          const spec = requireEnv(a.env);
          const path = String(a.path ?? "");
          if (!path) return fail("path is required");
          const ready = await ensure(spec);
          if (ready) return ready;
          const maxBytes = Math.min(Number(a.maxBytes ?? 262144) || 262144, MAX_READ_BYTES);
          const waitMs = clampWait(a.waitMs);
          const res = await createClient(spec).exec(buildReadFileCommand(path, maxBytes), waitMs);
          if (!res.commandOk) {
            return fail(`read failed (status ${res.commandStatus}): ${clip(res.output ?? "").text}`);
          }
          // pipefail in buildReadFileCommand makes head failures surface above;
          // anything that survives must be a clean base64 payload or it is corrupt.
          const payload = decodeBase64Payload(res.output ?? "");
          if (!payload.ok) {
            return fail(`${payload.reason} for ${JSON.stringify(path)} (status ${res.commandStatus})`);
          }
          const buf = payload.bytes;
          const asText = buf.toString("utf8");
          const isText = Buffer.from(asText, "utf8").equals(buf);
          const clippedText = isText ? clip(asText) : undefined;
          return ok({
            env: res.envName,
            path,
            bytes: buf.length,
            encoding: isText ? "utf8" : "base64",
            content: clippedText ? clippedText.text : buf.toString("base64"),
            truncated: buf.length >= maxBytes || Boolean(clippedText?.truncated),
          });
        }

        case "write_file": {
          const spec = requireEnv(a.env);
          const path = String(a.path ?? "");
          if (!path) return fail("path is required");
          const raw = String(a.content ?? "");
          const encoding = (a.encoding as "utf8" | "base64") ?? "utf8";
          if (!["utf8", "base64"].includes(encoding)) return fail("encoding must be utf8|base64");
          const ready = await ensure(spec);
          if (ready) return ready;
          const b64 = encoding === "base64" ? raw : Buffer.from(raw, "utf8").toString("base64");
          const waitMs = clampWait(a.waitMs);
          const res = await createClient(spec).exec(buildWriteFileCommand(path, b64), waitMs);
          return ok({
            env: res.envName,
            path,
            bytesWritten: Buffer.from(b64, "base64").length,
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
