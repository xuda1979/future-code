/**
 * Spawns and speaks to kernel-worker.cjs (the CDP dedicated-page Jupyter
 * kernel). One worker child process per environment, lazily started, restarted
 * on crash, its kernel dropped after an idle timeout so a shared env never
 * accumulates orphaned kernels across many future-code sessions.
 *
 * Why a child process: the worker holds a live CDP connection and a page; a
 * crash/hang there must not take down the MCP server. The transport is
 * newline-delimited JSON over stdio.
 *
 * Why node (not bun): bun's CDP WebSocket client times out against the
 * daemon's Chrome (verified 2026-12-07); node connects in <1s.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { EnvSpec } from "./envs.ts";

export interface WorkerExecResult {
  ok: boolean;
  ms?: number;
  output?: string;
  result?: string;
  err?: string;
  error?: string;
}

/** Resolve a real node binary (bun's CDP path is broken). */
function resolveNode(): string {
  const explicit = process.env.HX_NODE;
  if (explicit && existsSync(explicit)) return explicit;
  const fnmRoot = path.join(process.env.HOME ?? "", ".local/share/fnm/node-versions");
  try {
    const versions = readdirSync(fnmRoot).sort().reverse();
    for (const v of versions) {
      const p = path.join(fnmRoot, v, "installation/bin/node");
      if (existsSync(p)) return p;
    }
  } catch {}
  return process.execPath;
}

function workerScriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, "kernel-worker.cjs");
}

interface Pending {
  resolve: (r: WorkerExecResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

class EnvWorker {
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private buf = "";
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private readonly spec: EnvSpec;
  private readonly idleMs: number;

  constructor(spec: EnvSpec, idleMs: number) {
    this.spec = spec;
    this.idleMs = idleMs;
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null) return this.child;
    const node = resolveNode();
    const child = spawn(
      node,
      [workerScriptPath()],
      {
        env: {
          ...process.env,
          HX_CDP_PORT: String(this.spec.cdpPort),
          HX_ENV_ID: this.spec.envId,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    ) as ChildProcessWithoutNullStreams;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      // Worker diagnostics must never pollute MCP stdout; forward to stderr.
      process.stderr.write(`[huanxin-kernel:${this.spec.name}] ${chunk}`);
    });
    child.on("exit", () => {
      this.child = null;
      // Fail any in-flight requests so callers can fall back.
      for (const [id, p] of [...this.pending]) {
        clearTimeout(p.timer);
        this.pending.delete(id);
        p.resolve({ ok: false, error: "kernel worker exited" });
      }
    });
    child.on("error", (e) => {
      process.stderr.write(`[huanxin-kernel:${this.spec.name}] spawn error: ${e.message}\n`);
    });
    this.child = child;
    return child;
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      const p = this.pending.get(msg.id);
      if (!p) continue;
      clearTimeout(p.timer);
      this.pending.delete(msg.id);
      const { id: _id, ...rest } = msg;
      p.resolve(rest as WorkerExecResult);
    }
  }

  private request(
    msg: Record<string, unknown>,
    hardCapMs: number,
  ): Promise<WorkerExecResult> {
    const child = this.ensureChild();
    const id = this.nextId++;
    return new Promise<WorkerExecResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, err: "worker_timeout" });
      }, hardCapMs);
      this.pending.set(id, { resolve, timer });
      try {
        child.stdin.write(JSON.stringify({ ...msg, id }) + "\n");
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    });
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size > 0) return this.armIdle(); // busy; re-arm
      this.dispose(true);
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  async exec(code: string, timeoutMs: number): Promise<WorkerExecResult> {
    if (this.disposed) throw new Error("worker disposed");
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    try {
      return await this.request({ op: "exec", code, timeoutMs }, timeoutMs + 45_000);
    } finally {
      this.armIdle();
    }
  }

  /** Close the child (dropping its kernel) but keep this object reusable. */
  dispose(dropKernel: boolean): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const child = this.child;
    this.child = null;
    if (!child) return;
    if (dropKernel && child.exitCode === null) {
      try {
        child.stdin.write(JSON.stringify({ id: this.nextId++, op: "drop" }) + "\n");
      } catch {}
    }
    try {
      child.stdin.end();
    } catch {}
    // Grace period for the worker to delete its kernel, then hard kill.
    const t = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, 3000);
    t.unref?.();
    child.once("exit", () => clearTimeout(t));
  }

  shutdown(): void {
    this.disposed = true;
    this.dispose(true);
  }
}

/**
 * Per-MCP-process registry of env workers. Sessions share the *environment*
 * but each gets its own dedicated kernel, so a busy cell in one session never
 * blocks another (the whole point of the dedicated-page CDP path).
 */
export class KernelWorkerPool {
  private workers = new Map<string, EnvWorker>();
  private readonly idleMs: number;

  constructor(opts: { idleMs?: number } = {}) {
    const fromEnv = Number(process.env.HX_WORKER_IDLE_MS);
    this.idleMs = opts.idleMs ?? (Number.isFinite(fromEnv) ? fromEnv : 600_000);
    const cleanup = () => this.shutdownAll();
    process.once("exit", cleanup);
  }

  exec(spec: EnvSpec, code: string, timeoutMs: number): Promise<WorkerExecResult> {
    let w = this.workers.get(spec.name);
    if (!w) {
      w = new EnvWorker(spec, this.idleMs);
      this.workers.set(spec.name, w);
    }
    return w.exec(code, timeoutMs);
  }

  drop(spec: EnvSpec): void {
    this.workers.get(spec.name)?.dispose(true);
  }

  shutdownAll(): void {
    for (const w of this.workers.values()) w.shutdown();
    this.workers.clear();
  }
}
