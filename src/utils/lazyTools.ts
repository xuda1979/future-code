/**
 * Lazy tool registry (E2): helpers shared by the session bootstrap and the
 * request-path schema filter. Mirrors utils/toolSearch.ts but scans
 * assistant tool_use blocks (structured JSON input) instead of user
 * tool_result blocks.
 */
import type { Message } from '../types/message.js'
import {
  LAZY_CORE_TOOL_NAMES,
  LOAD_CAPABILITY_TOOL_NAME,
} from '../tools/LoadCapabilityTool/constants.js'
import { logForDebugging } from './debug.js'
import { isEnvTruthy } from './envUtils.js'

/**
 * Whether the lazy tool registry is enabled: boot sessions with only the
 * core-6 tool schemas plus a load_capability directory tool, deferring the
 * rest until explicitly loaded. Default OFF — env-gated.
 */
export function isLazyToolsEnabled(): boolean {
  return isEnvTruthy(process.env.FUTURE_CODE_LAZY_TOOLS)
}

/**
 * Extract the set of tool names whose schemas must be sent to the API on
 * the next request:
 *
 *  1. Names carried across a compaction boundary
 *     (compactMetadata.preCompactLazyLoadedTools).
 *  2. Names requested via load_capability tool_use blocks — the assistant's
 *     tool call arguments (block.input) carry the structured name list, so
 *     no text parsing of tool results is needed. Once the tool_use appears,
 *     the NEXT request's filter includes those tools' full schemas.
 *  3. Any other tool the assistant has already called (direct-call safety
 *     net: if the model invokes a deferred tool without loading it first,
 *     its schema is still appended so subsequent turns can use it).
 */
export function extractLazyLoadedToolNames(messages: Message[]): Set<string> {
  const loadedTools = new Set<string>()
  let carriedFromBoundary = 0

  for (const msg of messages) {
    // Compact boundary carries the pre-compact loaded set. Inline type
    // check rather than isCompactBoundaryMessage — utils/messages.ts
    // imports from toolSearch.js which follows the same pattern to avoid
    // a circular import.
    if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
      const carried = msg.compactMetadata?.preCompactLazyLoadedTools
      if (carried) {
        for (const name of carried) loadedTools.add(name)
        carriedFromBoundary += carried.length
      }
      continue
    }

    // Only assistant messages contain tool_use blocks (tool calls).
    if (msg.type !== 'assistant') continue

    const content = msg.message?.content
    if (!Array.isArray(content)) continue

    for (const block of content) {
      if (block.type !== 'tool_use') continue
      const toolUse = block as { type: 'tool_use'; name?: string; input?: unknown }

      if (toolUse.name === LOAD_CAPABILITY_TOOL_NAME) {
        // Structured JSON input: { tools: string[] }. Be defensive — the
        // model could emit an unexpected shape; ignore what isn't usable.
        const input = toolUse.input
        if (input && typeof input === 'object' && Array.isArray((input as { tools?: unknown }).tools)) {
          for (const name of (input as { tools: unknown[] }).tools) {
            if (typeof name === 'string' && name.length > 0) loadedTools.add(name)
          }
        }
        continue
      }

      // Direct-call safety net: a tool_use for any non-core tool means the
      // model already knows and uses it — append its schema from now on.
      if (typeof toolUse.name === 'string' && !LAZY_CORE_TOOL_NAMES.has(toolUse.name)) {
        loadedTools.add(toolUse.name)
      }
    }
  }

  if (loadedTools.size > 0) {
    logForDebugging(
      `Lazy tool registry: found ${loadedTools.size} loaded tools in message history` +
        (carriedFromBoundary > 0
          ? ` (${carriedFromBoundary} carried from compact boundary)`
          : ''),
    )
  }

  return loadedTools
}
