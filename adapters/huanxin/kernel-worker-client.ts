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
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { EnvSpec } from "./envs.ts";
import { resolveNode } from "./node-resolve.ts";

export interface WorkerExecResult {
  ok: boolean;
  ms?: number;
  output?: string;
  result?: string;
  err?: string;
  error?: string;
}

function workerScriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, "kernel-worker.cjs");
}

interface Pending {
  resolve: (r: WorkerExecResult) => void;
  timer: ReturnType<typeof setTimeout>;
  /** The worker's own answering bound for this op (wrap = max(30s, T+15s)),
   *  i.e. how long it may legitimately hold the serial queue. */
  wrapMs: number;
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
          HX_ENV_NAME: this.spec.name,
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
    child.on("error", (e) => {
      // A spawn failure (EACCES/ENOENT/ENOMEM/EAGAIN/…) emits ONLY 'error'
      // then 'close' — never 'exit' (verified on node v22). So the failure
      // cleanup that lives in the exit handler below never runs for a failed
      // spawn: in-flight requests would sit in pending until the 45s stdio
      // hardcap (47s for a 2s timeout), this.child would stay a dead handle so
      // every later exec reuses it instead of re-spawning (no recovery until
      // the MCP server restarts), and the breaker would re-trip on every
      // cooldown probe. Fail fast + release the handle here instead.
      process.stderr.write(`[huanxin-kernel:${this.spec.name}] spawn error: ${e.message}\n`);
      if (this.child !== child) return; // a replacement already took over
      this.child = null;
      this.buf = "";
      const reason = `kernel worker spawn failed: ${e.message}`;
      for (const [id, p] of [...this.pending]) {
        clearTimeout(p.timer);
        this.pending.delete(id);
        p.resolve({ ok: false, error: reason });
      }
    });
    child.on("exit", () => {
      // Never let a stale late event from a replaced/failed child clear a live
      // new one: a crash can be followed by a new spawn (exitCode already set
      // while the exit event is still queued), and a failed spawn can surface a
      // late 'exit' on some engines after the error handler released the slot.
      if (this.child !== child) return;
      this.child = null;
      // Drop any partial line the dying child left in the buffer. If we keep it,
      // the replacement child's first full response gets prefixed with the stale
      // fragment, fails JSON.parse, and is consumed-and-dropped by onData — that
      // exec (and every later one on the same replacement) then stalls until the
      // stdio hardcap, the breaker re-trips on every probe, and the env's CDP
      // fast path stays dead until the MCP server restarts (~27s shell fallback).
      this.buf = "";
      // Fail any in-flight requests so callers can fall back.
      for (const [id, p] of [...this.pending]) {
        clearTimeout(p.timer);
        this.pending.delete(id);
        p.resolve({ ok: false, error: "kernel worker exited" });
      }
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
    wrapMs: number,
  ): Promise<WorkerExecResult> {
    const child = this.ensureChild();
    const id = this.nextId++;
    return new Promise<WorkerExecResult>((resolve) => {
      // The worker serves exec messages SERIALLY (one page = one exec; see the
      // worker's enqueue chain), so any request already pending on this child
      // delays this one's service by up to its OWN answering bound (wrap =
      // max(30s, T+15s), mirrored from kernel-worker.cjs doExec). A write-time
      // deadline of just hardCapMs would fire on a HEALTHY-but-BUSY worker —
      // the request queued behind a long cell would SIGKILL the child (dropping
      // the long exec mid-flight) and trip the breaker for a full cooldown.
      // Count the backlog: the hardcap timer starts only after every earlier
      // request has had its chance to be answered, so it fires only on a
      // GENUINELY wedged child (the head request trips at its own hardcap and
      // the kill below fails all queued requests immediately — identical wedge
      // detection latency as before).
      let ahead = 0;
      for (const p of this.pending.values()) ahead += p.wrapMs;
      // Deadline counted from write time plus the answering bounds of every
      // request already ahead in the serial queue: a healthy-but-BUSY worker
      // that serves the backlog first can only be answering this request past
      // its own write-time deadline. (If the HEAD request is genuinely wedged,
      // its OWN hardcap — earlier than any queued deadline here — fires first
      // and the fail-all loop below resolves every queued request, so this
      // generous deadline never delays wedge detection.)
      const timer = setTimeout(() => {
        // The stdio hardcap fired: the child never answered. A HEALTHY worker
        // always answers by min(in-page T, wrap T+15s), so a hardcap means the
        // child is genuinely WEDGED (stuck event loop / dead JS page / hung
        // CDP bootstrap). If we kept it, the next exec would reuse the same
        // alive-looking handle (exitCode === null) and re-burn a full hardcap,
        // the breaker would re-trip on every cooldown probe, and the env's CDP
        // fast path would stay dead until the MCP server restarts. Kill it so
        // the next exec spawns a fresh worker.
        this.pending.delete(id);
        if (this.child === child) {
          this.child = null;
          this.buf = "";
          try {
            child.kill("SIGKILL");
          } catch {}
          // Any other in-flight requests on the same wedged child can never be
          // answered either — fail them all so their callers fall back instead
          // of each stalling a full hardcap. If this.child was already
          // replaced, the replacement's exit handler already resolved them.
          for (const [pid, p] of [...this.pending]) {
            clearTimeout(p.timer);
            this.pending.delete(pid);
            p.resolve({
              ok: false,
              err: "worker_timeout",
              error: "kernel worker did not answer within the hardcap",
            });
          }
        }
        resolve({ ok: false, err: "worker_timeout" });
      }, hardCapMs + ahead);
      this.pending.set(id, { resolve, timer, wrapMs });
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
      // Stdio hardcap: a healthy worker answers by min(in-page T, wrap T+15s),
      // so this 45s overshoot only fires on a genuinely wedged child. Tunable
      // via HX_WORKER_HARDCAP_MS (tests shrink it; production default 45s).
      const extra = Number(process.env.HX_WORKER_HARDCAP_MS);
      const hardCap = timeoutMs + (Number.isFinite(extra) && extra > 0 ? extra : 45_000);
      // Mirror the worker's answering bound (kernel-worker.cjs doExec: wrap =
      // max(30s, T+15s)): the hardcap must never fire on a request the worker is
      // still legitimately entitled to answer.
      const wrapMs = Math.max(30_000, (timeoutMs || 60_000) + 15_000);
      return await this.request({ op: "exec", code, timeoutMs }, hardCap, wrapMs);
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
/** The surface the pool needs from a worker; EnvWorker is the real impl, tests
 *  inject a stub to assert breaker/drop policy deterministically (no child). */
export interface WorkerLike {
  exec(code: string, timeoutMs: number): Promise<WorkerExecResult>;
  dispose(dropKernel: boolean): void;
  shutdown(): void;
}

export class KernelWorkerPool {
  private workers = new Map<string, WorkerLike>();
  // Per-env circuit breaker: when the CDP kernel path hard-fails (expired SSO,
  // kernel cap, CDP miss), stop paying its ~5s bootstrap on every call. After
  // a trip, exec() returns immediately with circuit_open so the caller falls
  // straight to the daemon shell. One probe per (graded: cooldownMs * 2^n, up
  // to maxCooldownMs) window retries, so the fast path auto-recovers soon after
  // SSO/the backend heals — without re-paying the bootstrap every fixed tick
  // through a long outage.
  private breaker = new Map<string, { until: number; failures: number }>();
  // Per-env serialization tail: kernel execs for one env run one-at-a-time at
  // the POOL level (the worker is serial too, but the pool must gate so a
  // QUEUED caller can re-check the breaker AFTER the one ahead finishes). This
  // is what stops a cold burst from stacking doomed bootstraps: in a fresh
  // process the breaker is CLOSED, so N concurrent callers all pass isOpen()
  // and would each pay ~7s of dead-bootstrap time in turn. With the pool gate,
  // the FIRST pays it and trips the breaker; every caller queued behind then
  // re-checks, sees it open, and drops straight to the working daemon shell.
  // Healthy backends are unaffected: calls still run serially and all succeed
  // (a success resets the breaker, so the next queued call proceeds).
  private tail = new Map<string, Promise<void>>();
  private readonly idleMs: number;
  private readonly cooldownMs: number;
  private readonly maxCooldownMs: number;
  /** Worker factory — tests inject a stub; production builds a real EnvWorker. */
  private readonly makeWorker: (spec: EnvSpec) => WorkerLike;
  /** Clock — tests inject a fake now() to drive the backoff ladder without sleeps. */
  private readonly now: () => number;

  constructor(opts: {
    idleMs?: number; cooldownMs?: number; maxCooldownMs?: number;
    makeWorker?: (spec: EnvSpec) => WorkerLike; now?: () => number;
  } = {}) {
    const fromEnv = Number(process.env.HX_WORKER_IDLE_MS);
    this.idleMs = opts.idleMs ?? (Number.isFinite(fromEnv) ? fromEnv : 600_000);
    this.makeWorker = opts.makeWorker ?? ((spec) => new EnvWorker(spec, this.idleMs));
    this.now = opts.now ?? (() => Date.now());
    const cdEnv = Number(process.env.HX_KERNEL_BREAKER_MS);
    this.cooldownMs = opts.cooldownMs ?? (Number.isFinite(cdEnv) ? cdEnv : 90_000);
    const maxEnv = Number(process.env.HX_KERNEL_BREAKER_MAX_MS);
    // Cap the graded backoff so a healed path is re-probed at most once per
    // cap-window and never delayed longer than that after the backend returns.
    // 10 min (vs the 90s base) cuts wasted bootstrap re-probes ~6.6x during a
    // sustained outage while keeping recovery-detection latency bounded.
    this.maxCooldownMs = opts.maxCooldownMs ?? (Number.isFinite(maxEnv) ? maxEnv : 600_000);
    const cleanup = () => this.shutdownAll();
    process.once("exit", cleanup);
  }

  private isOpen(name: string): boolean {
    const b = this.breaker.get(name);
    if (!b) return false;
    // Keep the entry (do NOT delete on expiry): the failure count drives the
    // graded backoff below, and deleting here reset it to 0 every cooldown so
    // recordFailure always re-started the ladder from its base — a sustained
    // platform outage (the live multi-hour kernel 503 on 2026-12-12) then paid
    // a full ~5-7s bootstrap re-probe every fixed cooldown (default 90s)
    // forever. Only a genuine success clears the entry.
    return this.now() < b.until;
  }

  private recordFailure(name: string): void {
    const b = this.breaker.get(name) ?? { until: 0, failures: 0 };
    b.failures++;
    // Graded exponential backoff: trip on the FIRST hard failure (the path is
    // usually persistently broken, so don't waste ~5s per call re-probing),
    // then double the cooldown each consecutive failure up to a cap, so a
    // sustained outage costs one cheap probe per cap-window instead of one
    // bootstrap every fixed cooldown. Any success resets the ladder (see
    // recordSuccess). The first re-probe still fires after the base cooldown so
    // the path auto-recovers promptly the moment it heals.
    const exp = Math.min(b.failures - 1, 5); // 2^0..2^5
    const backoff = Math.min(this.cooldownMs * 2 ** exp, this.maxCooldownMs);
    b.until = this.now() + backoff;
    this.breaker.set(name, b);
  }

  private recordSuccess(name: string): void {
    if (this.breaker.has(name)) this.breaker.delete(name);
  }

  async exec(spec: EnvSpec, code: string, timeoutMs: number): Promise<WorkerExecResult> {
    if (this.isOpen(spec.name)) {
      return { ok: false, error: "circuit_open", err: "circuit_open" };
    }
    // Serialize at the POOL level per env, then RE-CHECK the breaker once this
    // call owns the turn. The worker is itself serial, so a queued caller used
    // to sit untouched until the one ahead finished — and in a fresh process
    // (breaker CLOSED) every concurrent caller would then pay its own doomed
    // bootstrap in turn (~7s each on the fleet-wide 503). Live 2026-12-13: 6
    // concurrent run_shell to one idle env stacked ~42s and 2 callers hit the
    // 60s client timeout, while the daemon shell was idle (forced-daemon N=6 =
    // all 6 ran serially in 19.5s). With the re-check, the FIRST call pays the
    // bootstrap and trips the breaker; every queued caller then sees it open
    // and drops straight to the working shell. A healthy backend is unchanged:
    // the first call succeeds (resetting the breaker) and the next proceeds, so
    // all still run serially and all succeed.
    const prev = this.tail.get(spec.name) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const chained = prev.then(() => mine);
    this.tail.set(spec.name, chained);
    try {
      await prev;
      if (this.isOpen(spec.name)) {
        return { ok: false, error: "circuit_open", err: "circuit_open" };
      }
      let w = this.workers.get(spec.name);
      if (!w) {
        w = this.makeWorker(spec);
        this.workers.set(spec.name, w);
      }
      let res: WorkerExecResult;
      try {
        res = await w.exec(code, timeoutMs);
      } catch (e) {
        // Spawn/transport throw = hard failure; caller falls back to shell.
        this.recordFailure(spec.name);
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
      // A genuine code timeout (err:'timeout') means the kernel is HEALTHY but
      // the code ran long — do not trip. Everything else that returns !ok
      // (kernel create failed, ws error, worker_timeout, worker exited) is a
      // hard failure.
      if (res.ok) this.recordSuccess(spec.name);
      else if (res.err !== "timeout") {
        this.recordFailure(spec.name);
        // A hard-failed worker (kernel 503, ws closed) holds a dead page/kernel
        // and a live CDP socket. Left to the idle timer it lingers for the full
        // idleMs AND is re-armed by every breaker re-probe, so during a
        // sustained platform outage it survives indefinitely (observed: an ASI1
        // worker live 2h50m holding an ESTABLISHED CDP socket, ~24s CPU of
        // repeated failed bootstraps). Drop it now so the dead page is released;
        // the next throttled probe re-spawns a fresh page on the breaker
        // cadence, so recovery latency is unchanged but live dead-page memory
        // is not pinned.
        this.workers.get(spec.name)?.dispose(true);
      }
      return res;
    } finally {
      release();
      // Drop the tail entry once this was the last waiter, so a long-idle env
      // does not hold a resolved-promise chain in memory.
      if (this.tail.get(spec.name) === chained) this.tail.delete(spec.name);
    }
  }

  drop(spec: EnvSpec): void {
    this.workers.get(spec.name)?.dispose(true);
  }

  shutdownAll(): void {
    for (const w of this.workers.values()) w.shutdown();
    this.workers.clear();
  }
}
