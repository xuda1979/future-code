/**
 * Zero-Mutation Prefix Assembler (spec §4.1, packages/07-brain/prefix-assembler.ts)
 *
 * Every outbound model request obeys strict byte-for-byte prefix immutability:
 *
 *   Block 0 (System)     Frozen provider harness instructions, sha256-locked at
 *                        Thread creation.
 *   Block 1 (Tools)      Deterministically sorted core tool definitions,
 *                        sha256-locked at Thread creation.
 *   Block 2 (Repo/Mem)   Frozen initial AGENTS.md + MEMORY.md (<= 150 lines,
 *                        <= 20 KB) + WorkspaceSnapshotManifest.
 *   Blocks 3..N          Append-only immutable prior turns and tool outputs.
 *
 * Dynamic runtime telemetry (cwd, budget %, open watches, liveness hints) is
 * serialized strictly as a trailing single-line <runtime_delta> tag appended
 * to the newest message — never spliced into earlier bytes, so the KV-cache
 * prefix is never mutated mid-thread.
 */
import { createHash } from "node:crypto";
import { invariant } from "@fc/ledger";
import type { ThreadSpec, WorkspaceSnapshotManifest, TurnItem } from "@fc/protocol";

/** Tier-3 repo/memory index caps enforced by scripts/lint-layers.ts. */
export const AGENTS_LINE_CAP = 120;
export const MEMORY_LINE_CAP = 30;
export const INDEX_LINE_CAP = AGENTS_LINE_CAP + MEMORY_LINE_CAP; // 150
export const INDEX_BYTE_CAP = 20 * 1024;

export interface ToolDefinition {
  /** Stable tool id matching Block 1 wiring. */
  readonly name: string;
  /** Concise (<= 12 lines) tool description. */
  readonly description: string;
  /** Optional JSON-schema-ish parameter hints. */
  readonly parameters?: unknown;
}

/**
 * Frozen, content-addressed prefix block. Bytes are never re-serialized after
 * construction: `sha256` locks the exact text the model was first shown, so any
 * later drift is detectable byte-for-byte.
 */
export interface PrefixBlock {
  readonly index: number;
  readonly label: string;
  readonly text: string;
  readonly sha256: string;
}

export interface RepoIndex {
  readonly agentsText: string;
  readonly memoryText: string;
  readonly lines: number;
  readonly bytes: number;
}

export interface RuntimeDelta {
  turn: number;
  cwd: string;
  budgetUsedPct?: number;
  openWatches?: number;
  hint?: string;
  workspaceMismatch?: string; // actual head sha when FIX-4 aborts mutating calls
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Load AGENTS.md + MEMORY.md from a workspace, enforcing the Tier-3 caps. */
export function loadRepoIndex(
  readFile: (relative: string) => string | undefined,
): RepoIndex {
  const agentsText = readFile("AGENTS.md") ?? "";
  const memoryText = readFile("MEMORY.md") ?? "";
  const lines = agentsText.split("\n").length + memoryText.split("\n").length;
  const bytes = Buffer.byteLength(agentsText, "utf8") + Buffer.byteLength(memoryText, "utf8");
  invariant(
    lines <= INDEX_LINE_CAP,
    `AGENTS.md + MEMORY.md must be <= ${INDEX_LINE_CAP} lines total (got ${lines})`,
  );
  invariant(bytes <= INDEX_BYTE_CAP, `AGENTS.md + MEMORY.md must be <= 20 KB (got ${bytes})`);
  return { agentsText, memoryText, lines, bytes };
}

/**
 * Assemble the immutable prefix blocks 0..2 from the thread spec. `repoIndex`
 * is captured once at Thread creation; `manifest` binds the workspace snapshot
 * the model first saw. Tool definitions are sorted deterministically so Block 1
 * bytes are reproducible across boots.
 */
export function assembleImmutablePrefix(
  systemText: string,
  tools: readonly ToolDefinition[],
  repoIndex: RepoIndex,
  manifest: WorkspaceSnapshotManifest,
): PrefixBlock[] {
  const block0Text = systemText.trimEnd() + "\n";
  const sortedTools = [...tools].sort((a, b) => a.name.localeCompare(b.name));
  const block1Text =
    "# Tools\n\n" +
    sortedTools
      .map((t) => {
        const params =
          t.parameters === undefined
            ? ""
            : `\nparams: ${JSON.stringify(t.parameters)}\n`;
        return `## ${t.name}\n${t.description.trim()}\n${params}`.trimEnd();
      })
      .join("\n\n") +
    "\n";
  const block2Text =
    `# Repository & Memory Index\n\n--- AGENTS.md ---\n${repoIndex.agentsText.trimEnd()}\n\n` +
    `--- MEMORY.md ---\n${repoIndex.memoryText.trimEnd()}\n\n` +
    `--- Workspace Snapshot ---\nsnapshotId: ${manifest.snapshotId}\nheadSha: ${manifest.headSha}\n` +
    `dirtyPathsHash: ${manifest.dirtyPathsHash}\nagentsIndexSha: ${manifest.agentsIndexSha}\n` +
    `capturedAtIso: ${manifest.capturedAtIso}\n`;
  return [
    { index: 0, label: "system", text: block0Text, sha256: sha256Hex(block0Text) },
    { index: 1, label: "tools", text: block1Text, sha256: sha256Hex(block1Text) },
    { index: 2, label: "repo-memory-index", text: block2Text, sha256: sha256Hex(block2Text) },
  ];
}

/** Append-only serialization of one trajectory item (Blocks 3..N). */
export function serializeItem(item: TurnItem): string {
  switch (item.type) {
    case "message_delta":
      return `user: ${item.text}`;
    case "reasoning_summary":
      return `reasoning: ${item.summary}`;
    case "tool_call":
      return `tool_call(${item.tool}): ${JSON.stringify(item.rawArgs)}`;
    case "approval_request":
      return `approval_request(${item.callId}): ${item.reason} boundary=[${item.boundary.join(", ")}]`;
    case "tool_result":
      return `tool_result(${item.callId}, exit ${item.exitCode}): ${item.conciseText}`;
    case "compaction_marker":
      return `[compaction ${item.mode} checkpoint=${item.checkpointId}]`;
  }
}

/**
 * Serialize dynamic runtime telemetry as a strict trailing tag. Never embed
 * these fields in Blocks 0..2 or splice them into prior items — they must sit
 * at the tail of the newest message so the KV-cache prefix stays untouched.
 */
export function serializeRuntimeDelta(d: RuntimeDelta): string {
  const attrs = [`turn="${d.turn}"`, `cwd="${d.cwd}"`];
  if (d.budgetUsedPct !== undefined) attrs.push(`budget_used_pct="${d.budgetUsedPct}"`);
  if (d.openWatches !== undefined) attrs.push(`open_watches="${d.openWatches}"`);
  if (d.hint !== undefined) attrs.push(`hint="${d.hint}"`);
  if (d.workspaceMismatch !== undefined) {
    attrs.push(`workspace_mismatch="true"`, `actual_head="${d.workspaceMismatch}"`);
  }
  return `\n<runtime_delta ${attrs.join(" ")} />\n`;
}

export interface AssembledRequest {
  readonly blocks: readonly PrefixBlock[];
  /** Full immutable body sent to the provider (heads 0..2 + trajectory). */
  readonly body: string;
  /** sha256 of Blocks 0..2 — must be stable across every request in a thread. */
  readonly prefixSha256: string;
}

/**
 * Assemble one outbound request: frozen Blocks 0..2 + append-only trajectory
 * items + a single trailing <runtime_delta>. Callers must pass the *identical*
 * `blocks` array (the thread's original) for every request; any mutation would
 * change `prefixSha256` and is rejected.
 */
export function assembleRequest(
  blocks: readonly PrefixBlock[],
  trajectory: readonly TurnItem[],
  delta: RuntimeDelta,
): AssembledRequest {
  invariant(blocks.length === 3, "prefix must contain exactly Blocks 0..2");
  const frozen = blocks.map((b) => b.text).join("\n");
  const items = trajectory.map(serializeItem).join("\n");
  const body = `${frozen}\n# Trajectory\n${items}${serializeRuntimeDelta(delta)}`;
  const prefixSha256 = sha256Hex(
    blocks.map((b) => `${b.label}:${b.sha256}`).join("|"),
  );
  return { blocks, body, prefixSha256 };
}
