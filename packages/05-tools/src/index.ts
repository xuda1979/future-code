/**
 * @fc/tools (Layer 05) — Polymorphic provider-aligned tool surfaces, Dual-Mode
 * Virtual Registry (BM25/regex tool_search + tool_invoke), and the /run/fc/sdk
 * code-mode RPC bridge (spec FIX-2/FIX-3). Turn-0 tools[] never exceed 6.
 */
import type { CasUri } from "@fc/protocol";

/** Frozen Gateway Mode tool surface (spec FIX-2 Mode B). Never mutated at runtime. */
export const GATEWAY_TOOLS = [
  "edit",
  "bash",
  "ripgrep",
  "tool_search",
  "tool_invoke",
  "code_orchestrate",
] as const;

export interface VirtualToolEntry {
  name: string;
  description: string;
  inputExamples: string[]; // 1–3 examples powering BM25/regex ranking
}

export interface ToolResult {
  callId: string;
  conciseText: string;
  casUri?: CasUri;
  exitCode: number;
}
