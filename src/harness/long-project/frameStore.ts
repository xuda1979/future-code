/**
 * Durable objective-frame store.
 *
 * The frame survives compaction, restart and child return. It is host-owned
 * state under the project's existing `.future-code` boundary, written through
 * StateStore (crash-safe append log, latest-per-key). No model write access:
 * only the host mints, advances or fences a frame.
 */
import { join } from "node:path";
import { StateStore } from "../foundry/swarm/durable/stateStore.ts";
import { invariant } from "../foundry/kernel.ts";
import { validateFrame, type ObjectiveFrameFields } from "./objectiveHandoff.ts";

const KEY = "frame";

export class FrameStore {
  private readonly store: StateStore;

  constructor(projectDir: string) {
    invariant(typeof projectDir === "string" && projectDir.length > 0, "invalid project directory");
    this.store = new StateStore(join(projectDir, ".future-code", "long-project"), "objective");
  }

  read(): ObjectiveFrameFields | null {
    const raw = this.store.get(KEY);
    if (raw === undefined) return null;
    validateFrame(raw);
    return raw;
  }

  has(): boolean {
    return this.read() !== null;
  }

  /** Persist a frame. Revisions are monotonic: a late writer with an older
   *  rootRevision is refused rather than silently overwriting newer state. */
  write(frame: ObjectiveFrameFields): void {
    validateFrame(frame);
    const current = this.read();
    invariant(!current || frame.rootRevision >= current.rootRevision, "stale objective frame write");
    this.store.put(KEY, frame);
  }
}
