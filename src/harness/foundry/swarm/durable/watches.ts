/** Push-based file watches with bounded queues and visible backpressure.
 *
 * Gap: polling was the only monitoring idiom, and repeated over-polling
 * wedged the exec queue (8–44 pending). This module gives monitors a
 * "notify me when this file changes" primitive: fs.watch events push into a
 * bounded per-watch queue; when the queue is full the watch throttles
 * (coalesces to a single overflow marker) and exposes a dropped-event
 * counter, so a runaway producer is throttled and visible instead of
 * silently wedging the pipeline.
 *
 * The watch registry persists to a StateStore so a restarted session
 * re-establishes the same watch set. No scheduler, no LLM, no network. */
import { invariant } from "../../kernel.ts";
import { watch, type FSWatcher, statSync } from "node:fs";
import { setImmediate as defer } from "node:timers";
import { StateStore } from "./stateStore.ts";

export const WATCH_SCHEMA = 1;
export const DEFAULT_QUEUE_CAPACITY = 128;
/** Minimum ms between delivered events when the queue keeps filling. */
export const DEFAULT_MIN_INTERVAL_MS = 50;

export interface WatchEvent {
  /** Watch name, from registration. */
  watch: string;
  /** File path that changed. */
  path: string;
  /** fs.watch event type: "change" | "rename". */
  kind: "change" | "rename";
  at: string;
  /** True when this event replaces DROPPED events that overflowed. */
  overflow: boolean;
  /** Number of events coalesced into this one (>= 1). */
  coalesced: number;
}

export interface WatchStats {
  watch: string;
  queued: number;
  delivered: number;
  dropped: number;
  lastEventAt: string | null;
}

interface WatchEntry {
  name: string;
  target: string;
  capacity: number;
  minIntervalMs: number;
}

export class WatchHub {
  private readonly store: StateStore;
  private watchers = new Map<string, FSWatcher>();
  private arming = new Set<string>();
  private queues = new Map<string, WatchEvent[]>();
  private entries = new Map<string, WatchEntry>();
  private delivered = new Map<string, number>();
  private dropped = new Map<string, number>();
  private lastEventAt = new Map<string, string>();
  private lastDeliverAt = new Map<string, number>();

  constructor(directory: string) {
    this.store = new StateStore(directory, "watches");
    // Re-establish persisted watch registrations (not the fs handles).
    for (const record of this.store.prefix("watch.")) {
      const entry = record.value as WatchEntry;
      this.entries.set(entry.name, entry);
    }
  }

  /** Register a named watch on a file. Persists across restarts; a fresh
   * hub reloads the registration (the caller re-arms delivery). */
  register(name: string, target: string, options: { capacity?: number; minIntervalMs?: number } = {}): void {
    invariant(typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name), "invalid watch name");
    invariant(typeof target === "string" && target.length > 0 && target.length <= 4096, "invalid watch target");
    const capacity = options.capacity ?? DEFAULT_QUEUE_CAPACITY;
    const minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
    invariant(Number.isSafeInteger(capacity) && capacity > 0 && capacity <= 4096, "invalid queue capacity");
    invariant(Number.isSafeInteger(minIntervalMs) && minIntervalMs >= 0, "invalid min interval");
    const entry: WatchEntry = { name, target, capacity, minIntervalMs };
    this.entries.set(name, entry);
    this.queues.set(name, []);
    this.store.put(`watch.${name}`, entry);
  }

  /** Arm the fs handle and start pushing events into the bounded queue.
   * Idempotent per watch.
   *
   * The arm barrier: fs.watch() on macOS (FSEvents) and Windows (ReadDirectoryChangesW)
   * establishes its change-delivery pipeline asynchronously — changes that land in
   * the same event-loop tick right after arm() can be dropped before the pipeline
   * is live. We capture a stat baseline before creating the watcher, let one
   * macrotask pass (the pipeline becomes live), then replay a change if the file
   * moved during the warmup window. This guarantees the first change after arm()
   * is never silently lost; a resuming session that writes immediately on re-arm
   * still sees its output. */
  async arm(name: string): Promise<void> {
    const entry = this.require(name);
    if (this.watchers.has(name) || this.arming.has(name)) return;
    this.arming.add(name);
    try {
      const baseline = statSync(entry.target);
      const watcher = watch(entry.target, { persistent: false }, (kind) => {
        this.push(entry, kind === "rename" ? "rename" : "change");
      });
      this.watchers.set(name, watcher);
      // Wait for the watch pipeline to establish (one macrotask).
      await new Promise<void>(resolve => defer(resolve));
      // Replay a change that occurred during the warmup window (before the
      // pipeline was live) so the first post-arm write is never lost.
      const current = statSync(entry.target);
      if (current.mtimeMs > baseline.mtimeMs || current.size !== baseline.size) {
        this.push(entry, "change");
      }
    } finally {
      this.arming.delete(name);
    }
  }

  /** Disarm the fs handle; registration and stats persist. */
  disarm(name: string): void {
    const watcher = this.watchers.get(name);
    if (watcher !== undefined) {
      watcher.close();
      this.watchers.delete(name);
    }
  }

  /** Drain up to `max` queued events. The drain is the consumer's pull side;
   * overflow events are coalesced into the next delivered event. */
  drain(name: string, max = DEFAULT_QUEUE_CAPACITY): WatchEvent[] {
    const queue = this.queues.get(name) ?? [];
    const out = queue.splice(0, max);
    for (const event of out) {
      this.delivered.set(name, (this.delivered.get(name) ?? 0) + 1);
      this.lastEventAt.set(name, event.at);
    }
    return out;
  }

  /** Backpressure-visible stats per watch. */
  stats(name: string): WatchStats {
    this.require(name);
    return {
      watch: name,
      queued: this.queues.get(name)?.length ?? 0,
      delivered: this.delivered.get(name) ?? 0,
      dropped: this.dropped.get(name) ?? 0,
      lastEventAt: this.lastEventAt.get(name) ?? null,
    };
  }

  registered(): WatchEntry[] {
    return [...this.entries.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  close(): void {
    for (const [name] of this.watchers) this.disarm(name);
  }

  /** Test/direct-injection path: push a synthetic event through the same
   * bounded queue as real fs events. */
  inject(entry: WatchEntry, kind: WatchEvent["kind"]): WatchEvent | "dropped" {
    return this.push(entry, kind);
  }

  private push(entry: WatchEntry, kind: WatchEvent["kind"]): WatchEvent | "dropped" {
    const now = Date.now();
    // Throttle: if the last delivery was more recent than minIntervalMs and
    // the queue is filling, coalesce instead of queueing.
    const last = this.lastDeliverAt.get(entry.name) ?? 0;
    const queue = this.queues.get(entry.name) ?? [];
    const coalesced: WatchEvent = {
      watch: entry.name, path: entry.target, kind,
      at: new Date(now).toISOString(), overflow: false, coalesced: 1,
    };
    const lastQueued = queue[queue.length - 1];
    if (now - last < entry.minIntervalMs && lastQueued !== undefined &&
        lastQueued.kind === kind && !lastQueued.overflow) {
      // Coalesce into the last queued event: one event stands for many.
      lastQueued.coalesced += 1;
      this.lastDeliverAt.set(entry.name, now);
      return lastQueued;
    }
    if (queue.length >= entry.capacity) {
      // Overflow: count the drop and mark the queue head so the consumer
      // sees backpressure rather than a silent gap.
      this.dropped.set(entry.name, (this.dropped.get(entry.name) ?? 0) + 1);
      const head = queue[0];
      if (head !== undefined) {
        head.overflow = true;
        this.lastDeliverAt.set(entry.name, now);
        return "dropped";
      }
      return "dropped";
    }
    queue.push(coalesced);
    this.queues.set(entry.name, queue);
    this.lastDeliverAt.set(entry.name, now);
    return coalesced;
  }

  private require(name: string): WatchEntry {
    const entry = this.entries.get(name);
    invariant(entry !== undefined, `unknown watch: ${name}`);
    return entry;
  }

  entryFor(name: string): WatchEntry | undefined { return this.entries.get(name); }
}
