/**
 * Tests for the lazy tool registry (E2): env gate, load_capability
 * tool_use extraction, direct-call safety net, and compaction-boundary
 * carry. Runs under bun (main src/ uses .js import specifiers).
 */
import { describe, expect, test } from "bun:test"
import {
  extractLazyLoadedToolNames,
  isLazyToolsEnabled,
} from "../../src/utils/lazyTools.ts"
import { LAZY_CORE_TOOL_NAMES } from "../../src/tools/LoadCapabilityTool/constants.ts"
import type { Message } from "../../src/types/message.ts"

function assistantToolUse(name: string, input: unknown): Message {
  return {
    type: "assistant",
    message: { content: [{ type: "tool_use", name, input }] },
  } as unknown as Message
}

function compactBoundary(carried?: string[]): Message {
  return {
    type: "system",
    subtype: "compact_boundary",
    compactMetadata: carried ? { preCompactLazyLoadedTools: carried } : {},
  } as unknown as Message
}

describe("isLazyToolsEnabled", () => {
  test("defaults to false and follows FUTURE_CODE_LAZY_TOOLS", () => {
    const saved = process.env.FUTURE_CODE_LAZY_TOOLS
    try {
      delete process.env.FUTURE_CODE_LAZY_TOOLS
      expect(isLazyToolsEnabled()).toBe(false)
      process.env.FUTURE_CODE_LAZY_TOOLS = "1"
      expect(isLazyToolsEnabled()).toBe(true)
      process.env.FUTURE_CODE_LAZY_TOOLS = "0"
      expect(isLazyToolsEnabled()).toBe(false)
      process.env.FUTURE_CODE_LAZY_TOOLS = "yes"
      expect(isLazyToolsEnabled()).toBe(true)
    } finally {
      if (saved === undefined) delete process.env.FUTURE_CODE_LAZY_TOOLS
      else process.env.FUTURE_CODE_LAZY_TOOLS = saved
    }
  })
})

describe("extractLazyLoadedToolNames", () => {
  test("returns empty for empty history", () => {
    expect(extractLazyLoadedToolNames([]).size).toBe(0)
  })

  test("reads load_capability tool_use arguments", () => {
    const messages = [
      assistantToolUse("load_capability", {
        tools: ["TodoWrite", "WebSearch"],
      }),
    ]
    const names = extractLazyLoadedToolNames(messages)
    expect([...names].sort()).toEqual(["TodoWrite", "WebSearch"])
  })

  test("ignores malformed load_capability input without crashing", () => {
    const messages = [
      assistantToolUse("load_capability", { nope: true }),
      assistantToolUse("load_capability", "just a string"),
      assistantToolUse("load_capability", null),
    ]
    expect(extractLazyLoadedToolNames(messages).size).toBe(0)
  })

  test("adds non-core direct tool_use as a safety net", () => {
    const messages = [
      assistantToolUse("WebFetch", { url: "https://example.com" }),
      assistantToolUse("load_capability", { tools: ["TodoWrite"] }),
    ]
    const names = extractLazyLoadedToolNames(messages)
    expect([...names].sort()).toEqual(["TodoWrite", "WebFetch"])
  })

  test("does not add core tool calls", () => {
    const messages = [assistantToolUse("Bash", { command: "ls" })]
    expect(extractLazyLoadedToolNames(messages).size).toBe(0)
    // sanity: the core set actually contains Bash
    expect(LAZY_CORE_TOOL_NAMES.has("Bash")).toBe(true)
  })

  test("carries names across a compact boundary", () => {
    const messages = [
      assistantToolUse("load_capability", { tools: ["TodoWrite"] }),
      compactBoundary(["WebSearch", "TodoWrite"]),
    ]
    const names = extractLazyLoadedToolNames(messages)
    expect([...names].sort()).toEqual(["TodoWrite", "WebSearch"])
  })

  test("tolerates a boundary without the carry field", () => {
    const messages = [compactBoundary()]
    expect(extractLazyLoadedToolNames(messages).size).toBe(0)
  })

  test("skips assistant messages without array content", () => {
    const messages = [
      { type: "assistant", message: { content: "plain text" } },
      { type: "user", message: { content: [{ type: "tool_result" }] } },
    ] as unknown as Message[]
    expect(extractLazyLoadedToolNames(messages).size).toBe(0)
  })
})
