/**
 * @fc/protocol (Layer 01) — JSON-RPC Lite schemas, Thread/Turn/Item wire types,
 * CAS URIs, and cross-layer interface contracts. Layer 0 of the dependency
 * lattice: every other package may import from here; this package imports nothing.
 */

/** Newline-delimited JSON-RPC Lite lifecycle for fc-daemon threads. */
export interface ThreadSpec {
  threadId: string;
  objective: string;
  workspaceRoot: string;
  providerProfile: "openai-responses" | "anthropic-messages" | "universal-gateway";
  modelId: string;
  autonomyMode: "interactive" | "auto-gated" | "unattended-ci";
  budgetLimitUsd?: number;
}

/** Signed snapshot of the workspace seen by the latest Hands boot (FIX-4). */
export interface WorkspaceSnapshotManifest {
  snapshotId: string;
  /** git rev-parse HEAD (or tree hash if non-git). */
  headSha: string;
  /** sha256 of `git status --porcelain`. */
  dirtyPathsHash: string;
  /** sha256(AGENTS.md + MEMORY.md). */
  agentsIndexSha: string;
  capturedAtIso: string;
}

/** One append-only WAL item within a Turn. */
export type TurnItem =
  | { type: "message_delta"; itemId: string; text: string }
  | { type: "reasoning_summary"; itemId: string; summary: string }
  | { type: "tool_call"; callId: string; tool: string; rawArgs: unknown }
  | { type: "approval_request"; callId: string; reason: string; boundary: string[] }
  | { type: "tool_result"; callId: string; conciseText: string; casUri?: string; exitCode: number }
  | { type: "compaction_marker"; mode: "zdr-encrypted" | "summary"; checkpointId: string };

/** Canonical CAS (content-addressed storage) URI: cas:<scheme>:<sha256>. */
export type CasUri = `cas:${string}:${string}`;

export type {
  FastVerdict,
  GateCertificatePayload,
  DomainAdapter,
} from "./adapter.ts";
export { isDomainAdapter } from "./adapter.ts";

/**
 * Migration map (spec §3.3): experiments/durable-substrate e1..e7 land in
 * packages/03-ledger; kernel-v3 k1..k5 land in 07-brain + 06-memory;
 * e1_prefix_recorder.py becomes observability/prefix-canary.ts; arch-rewrites
 * r1..r5 land in 05-tools + 04-sandbox; HACT lands in 03-ledger + 08-fleet.
 */
export const LAYER_ORDER = [
  "01-protocol",
  "02-config",
  "03-ledger",
  "04-sandbox",
  "05-tools",
  "06-memory",
  "07-brain",
  "08-fleet",
] as const;

export type LayerName = (typeof LAYER_ORDER)[number];
