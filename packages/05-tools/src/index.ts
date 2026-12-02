/**
 * @fc/tools (Layer 05) — Polymorphic provider-aligned tool surfaces, Dual-Mode
 * Virtual Registry (BM25/regex tool_search + tool_invoke), and the /run/fc/sdk
 * code-mode RPC bridge (spec FIX-2/FIX-3). Turn-0 tools[] never exceed 6.
 */
export * from "./polymorphic/types.ts";
export * from "./polymorphic/openai-v4a.ts";
export * from "./polymorphic/anthropic-native.ts";
export * from "./polymorphic/universal-gateway.ts";
export * from "./virtual-registry.ts";
export * from "./code-mode/code-bridge.ts";
