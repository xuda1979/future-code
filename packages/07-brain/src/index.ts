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

export {
  AGENTS_LINE_CAP,
  MEMORY_LINE_CAP,
  INDEX_LINE_CAP,
  INDEX_BYTE_CAP,
  assembleImmutablePrefix,
  assembleRequest,
  loadRepoIndex,
  serializeItem,
  serializeRuntimeDelta,
  sha256Hex,
} from "./prefix-assembler.ts";
export type { AssembledRequest, PrefixBlock, RepoIndex, RuntimeDelta, ToolDefinition } from "./prefix-assembler.ts";

export {
  ResponseRepair,
  ProviderRecovery,
  balanceBrackets,
  isIdempotent,
  recoverFragmentedFrame,
  repairRawArgs,
  stripFences,
  tryParse,
} from "./response-repair.ts";
export type { RepairOutcome, StreamRecovery } from "./response-repair.ts";

export {
  FcDaemonSpeculativeBoot,
  captureManifest,
  HANDS_LATCH_TIMEOUT_MS,
} from "./speculative-boot.ts";
export type { ManifestProbe, SpeculativeBoot } from "./speculative-boot.ts";

export { FcDaemon, FcDaemonServer, ThreadTrajectory, parseRequest, serializeResponse } from "./daemon.ts";
export type { RpcRequest, RpcResponse, ThreadHandleLike } from "./daemon.ts";

export type { HandsReadyLatch };
