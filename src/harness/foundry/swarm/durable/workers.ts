/** Durable worker registry: named, persistent workers that survive process
 * restart, with heartbeats and inspectable lifecycle.
 *
 * Gap: workers were shell-loop pollers whose only durable trace was
 * hand-written markdown; a manager process restart lost the fleet. This
 * registry persists worker identity + last heartbeat + output-tail path per
 * worker into a StateStore, so a restarted supervisor reloads the fleet,
 * marks workers stale by heartbeat age, and can show every worker's state
 * without being the sole observer.
 *
 * The registry records state; it does not spawn, kill, or schedule. */
import { invariant } from "../../kernel.ts";
import { StateStore } from "./stateStore.ts";
import { readFileSync, existsSync } from "node:fs";

export const WORKER_SCHEMA = 1;
/** Default staleness: a worker whose heartbeat is older than this is stale. */
export const DEFAULT_STALE_MS = 60_000;
const TAIL_BYTES = 4096;

export interface WorkerState {
  schema: 1;
  name: string;
  /** What the worker is for, one line. */
  purpose: string;
  status: "starting" | "running" | "stalled" | "stopped" | "failed";
  startedAt: string;
  /** ISO timestamp of the last heartbeat. */
  heartbeatAt: string;
  /** Path to the worker's output file, if any. */
  outputPath?: string;
  /** Free-form JSON metadata (owner, pid, host). */
  meta?: Record<string, unknown>;
}

export interface WorkerHealth {
  worker: WorkerState;
  stale: boolean;
  ageMs: number;
}

function keyFor(name: string): string { return `worker.${name}`; }

export class WorkerRegistry {
  private readonly store: StateStore;
  private readonly staleMs: number;

  constructor(directory: string, staleMs = DEFAULT_STALE_MS) {
    invariant(Number.isSafeInteger(staleMs) && staleMs > 0, "invalid staleness window");
    this.store = new StateStore(directory, "workers");
    this.staleMs = staleMs;
  }

  /** Register (or re-register) a named worker. Re-registration preserves the
   * original startedAt and refreshes the heartbeat. */
  register(name: string, purpose: string, options: { outputPath?: string; meta?: Record<string, unknown> } = {}): WorkerState {
    invariant(typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name), "invalid worker name");
    invariant(typeof purpose === "string" && purpose.trim().length > 0 && purpose.length <= 512, "invalid worker purpose");
    const existing = this.store.get(keyFor(name)) as WorkerState | undefined;
    const worker: WorkerState = {
      schema: 1,
      name,
      purpose,
      status: existing?.status === "running" ? "running" : "starting",
      startedAt: existing?.startedAt ?? new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
    };
    if (options.outputPath !== undefined) {
      invariant(typeof options.outputPath === "string" && options.outputPath.length > 0, "invalid output path");
      worker.outputPath = options.outputPath;
    }
    if (options.meta !== undefined) {
      invariant(options.meta !== null && typeof options.meta === "object", "invalid worker meta");
      worker.meta = options.meta;
    }
    this.store.put(keyFor(name), worker);
    return worker;
  }

  /** Record a heartbeat; flips status back to running when it was stalled. */
  heartbeat(name: string, status: WorkerState["status"] = "running"): WorkerState {
    const worker = this.require(name);
    const next: WorkerState = { ...worker, status, heartbeatAt: new Date().toISOString() };
    this.store.put(keyFor(name), next);
    return next;
  }

  /** Mark a worker stopped or failed (terminal, but kept for inspection). */
  finish(name: string, status: "stopped" | "failed"): WorkerState {
    const worker = this.require(name);
    const next: WorkerState = { ...worker, status, heartbeatAt: new Date().toISOString() };
    this.store.put(keyFor(name), next);
    return next;
  }

  get(name: string): WorkerState | undefined {
    return this.store.get(keyFor(name)) as WorkerState | undefined;
  }

  /** Full fleet with staleness computed against now. */
  health(now = Date.now()): WorkerHealth[] {
    const workers = this.list();
    return workers.map(worker => {
      const ageMs = now - Date.parse(worker.heartbeatAt);
      const stale = (worker.status === "running" || worker.status === "starting") && ageMs > this.staleMs;
      return { worker, stale, ageMs };
    });
  }

  /** Every worker whose status is not terminal. */
  active(): WorkerState[] {
    return this.list().filter(w => w.status === "starting" || w.status === "running" || w.status === "stalled");
  }

  list(): WorkerState[] {
    return this.store.prefix("worker.").map(r => r.value as WorkerState)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Last TAIL_BYTES of a worker's output file, for control-plane display. */
  tail(name: string): string | undefined {
    const worker = this.require(name);
    if (worker.outputPath === undefined || !existsSync(worker.outputPath)) return undefined;
    const body = readFileSync(worker.outputPath);
    return body.subarray(Math.max(0, body.byteLength - TAIL_BYTES)).toString("utf8");
  }

  private require(name: string): WorkerState {
    const worker = this.get(name);
    invariant(worker !== undefined, `unknown worker: ${name}`);
    return worker;
  }
}
