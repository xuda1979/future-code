/** Persistent, named task queues with ownership that span sessions.
 *
 * Gap: session task lists die with the session; the project rebuilt them as
 * a markdown queue (bugqueue.md, 772KB) rewritten whole-file on every claim.
 * This queue keeps one NDJSON file per named queue: claims take an
 * exclusive cross-process lock (O_EXCL lockfile, stale-steal), reload the
 * store from disk under the lock, and append the claim — so concurrent
 * claimers (separate processes) never double-claim, and the queue survives
 * restarts with its pending set intact.
 *
 * The queue stores and claims; it does not execute. */
import { invariant } from "../../kernel.ts";
import { StateStore } from "./stateStore.ts";
import { openSync, closeSync, unlinkSync, statSync } from "node:fs";
import { join } from "node:path";

export const QUEUE_SCHEMA = 1;
const MAX_TASKS = 10_000;
/** A lock older than this is a crashed claimer and gets stolen. */
export const LOCK_STALE_MS = 10_000;
/** Total spin time before a claim gives up with "lock-busy". */
const LOCK_SPIN_MS = 5000;

export interface QueueTask {
  schema: 1;
  /** Unique within the queue: caller-supplied or generated. */
  id: string;
  title: string;
  /** Claim owner; set when claimed, cleared when released. */
  owner?: string;
  /** Monotonic claim sequence: higher wins on load-time conflict. */
  claimSeq: number;
  status: "pending" | "claimed" | "done" | "dropped";
  createdAt: string;
  claimedAt?: string;
  doneAt?: string;
}

export interface ClaimResult {
  claimed: QueueTask | null;
  /** Why nothing was claimed: "empty", "race-lost", or "lock-busy". */
  reason?: "empty" | "race-lost" | "lock-busy";
}

export class TaskQueue {
  private readonly store: StateStore;
  private readonly lockPath: string;
  private readonly directory: string;
  private readonly name: string;

  constructor(directory: string, name: string) {
    invariant(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name), "invalid queue name");
    this.store = new StateStore(directory, `queue-${name}`);
    this.directory = directory;
    this.name = name;
    this.lockPath = join(directory, `queue-${name}.claim.lock`);
  }

  /** Add a task. Ids are unique per queue; re-adding an existing id is a
   * no-op returning the existing task. */
  add(id: string, title: string): QueueTask {
    invariant(typeof id === "string" && id.length > 0 && id.length <= 128 && !id.includes("\n"), "invalid task id");
    invariant(typeof title === "string" && title.trim().length > 0 && title.length <= 2048, "invalid task title");
    const existing = this.store.get(`task.${id}`) as QueueTask | undefined;
    if (existing !== undefined) return existing;
    invariant(this.count() < MAX_TASKS, "queue exceeds task bound");
    const task: QueueTask = { schema: 1, id, title, claimSeq: 0, status: "pending", createdAt: new Date().toISOString() };
    this.store.put(`task.${id}`, task);
    return task;
  }

  /** Atomically claim the oldest pending task for an owner. Safe across
   * processes: an exclusive lockfile serializes the read-pending + append-
   * claim pair, so exactly one claimer wins each task. */
  claim(owner: string): ClaimResult {
    invariant(typeof owner === "string" && owner.length > 0 && owner.length <= 128, "invalid owner");
    const lock = acquireLock(this.lockPath);
    if (lock === null) return { claimed: null, reason: "lock-busy" };
    try {
      // Reload from disk under the lock: another process may have claimed.
      const fresh = new StateStore(this.directory, `queue-${this.name}`);
      const pending = fresh.prefix("task.")
        .map(r => r.value as QueueTask)
        .filter(t => t.status === "pending")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      if (pending.length === 0) return { claimed: null, reason: "empty" };
      const task = pending[0]!;
      const claimed: QueueTask = {
        ...task, status: "claimed", owner, claimSeq: task.claimSeq + 1, claimedAt: new Date().toISOString(),
      };
      fresh.put(`task.${task.id}`, claimed);
      // Keep this instance's view coherent with what landed on disk.
      this.store.put(`task.${task.id}`, claimed);
      return { claimed };
    } finally {
      releaseLock(this.lockPath, lock);
    }
  }

  /** Mark a claimed task done. Only the owner may complete it. */
  complete(id: string, owner: string): QueueTask {
    const fresh = new StateStore(this.directory, `queue-${this.name}`);
    const task = fresh.get(`task.${id}`) as QueueTask | undefined;
    invariant(task !== undefined, `unknown task: ${id}`);
    invariant(task.status === "claimed", "task is not claimed");
    invariant(task.owner === owner, "only the claiming owner may complete the task");
    const done: QueueTask = { ...task, status: "done", doneAt: new Date().toISOString() };
    fresh.put(`task.${id}`, done);
    return done;
  }

  /** Release a claim back to pending (worker died, task bounced). */
  release(id: string, owner: string): QueueTask {
    const fresh = new StateStore(this.directory, `queue-${this.name}`);
    const task = fresh.get(`task.${id}`) as QueueTask | undefined;
    invariant(task !== undefined, `unknown task: ${id}`);
    invariant(task.status === "claimed", "task is not claimed");
    invariant(task.owner === owner, "only the claiming owner may release the task");
    const released: QueueTask = { ...task, status: "pending", owner: undefined, claimSeq: task.claimSeq + 1, claimedAt: undefined };
    fresh.put(`task.${id}`, released);
    return released;
  }

  get(id: string): QueueTask | undefined { return this.store.get(`task.${id}`) as QueueTask | undefined; }

  pending(): QueueTask[] {
    return this.list("pending");
  }

  /** Tasks by status, oldest first. */
  list(status?: QueueTask["status"]): QueueTask[] {
    const tasks = this.store.prefix("task.").map(r => r.value as QueueTask);
    const filtered = status === undefined ? tasks : tasks.filter(t => t.status === status);
    return filtered.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  count(): number { return this.store.prefix("task.").length; }

  /** Load-time race resolution: called by the concurrency bench to merge
   * concurrent claim logs; the store's latest-seq-wins merge already
   * implements this per key. */
  private require(id: string): QueueTask {
    const task = this.get(id);
    invariant(task !== undefined, `unknown task: ${id}`);
    return task;
  }
}

interface LockHandle { fd: number; path: string; mine: boolean }

/** Exclusive cross-process claim lock: O_EXCL create with stale-steal. */
function acquireLock(path: string): LockHandle | null {
  const deadline = Date.now() + LOCK_SPIN_MS;
  for (;;) {
    try {
      const fd = openSync(path, "wx");
      return { fd, path, mine: true };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      // Stale steal: a lock older than LOCK_STALE_MS is a crashed claimer.
      try {
        const age = Date.now() - statSync(path).mtimeMs;
        if (age > LOCK_STALE_MS) { unlinkSync(path); continue; }
      } catch { continue; } // lock vanished: retry immediately
      if (Date.now() > deadline) return null;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}

function releaseLock(path: string, lock: LockHandle): void {
  try { closeSync(lock.fd); } finally { unlinkSync(path); }
}
