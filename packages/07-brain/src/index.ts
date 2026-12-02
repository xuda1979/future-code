/**
 * @fc/brain (Layer 07) — fc-daemon: Speculative Turn-1 Streamer +
 * HandsReadyLatch sync, Zero-Mutation Prefix Assembler, Pre-Ledger
 * ResponseRepair & ProviderRecovery, capability-tiered deliberation (k1),
 * budget (k3), goal liveness (k4) (spec §4.1, FIX-4).
 */
import type { ThreadSpec, WorkspaceSnapshotManifest, TurnItem } from "@fc/protocol";
import type { HandsReadyLatch } from "@fc/sandbox";

export interface ThreadHandle {
  threadId: string;
  spec: ThreadSpec;
  manifest: WorkspaceSnapshotManifest;
  latch: HandsReadyLatch;
  openLlmStream(): Promise<AsyncIterable<TurnItem>>;
  handoff(): void;
}
