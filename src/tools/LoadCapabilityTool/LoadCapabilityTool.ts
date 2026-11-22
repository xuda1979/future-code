import type { ToolResultBlockParam } from '@future/sdk/resources/index.mjs'
import { z } from 'zod/v4'
import {
  buildTool,
  findToolByName,
  type ToolDef,
  type Tools,
} from '../../Tool.js'
import { logForDebugging } from '../../utils/debug.js'
import { isLazyToolsEnabled } from '../../utils/lazyTools.js'
import { lazySchema } from '../../utils/lazySchema.js'
import {
  LAZY_CORE_TOOL_NAMES,
  LOAD_CAPABILITY_TOOL_NAME,
} from './constants.js'

export const inputSchema = lazySchema(() =>
  z.object({
    tools: z
      .array(z.string())
      .min(1)
      .describe(
        'Names of the tools to load, e.g. ["TodoWrite", "WebSearch"]',
      ),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

export const outputSchema = lazySchema(() =>
  z.object({
    available: z.array(z.string()),
    not_found: z.array(z.string()),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>

export type Output = z.infer<OutputSchema>

/**
 * Build the capability directory shown to the model: one line per deferred
 * tool (name + searchHint). Rendered from the live tool set so worktree-mode,
 * todo-v2 and MCP tool variations stay accurate without a static list.
 */
function buildDirectoryPrompt(tools: Tools): string {
  const lines: string[] = []
  for (const tool of tools) {
    if (tool.name === LOAD_CAPABILITY_TOOL_NAME) continue
    if (LAZY_CORE_TOOL_NAMES.has(tool.name)) continue
    lines.push(`- ${tool.name}${tool.searchHint ? ` — ${tool.searchHint}` : ''}`)
  }

  return [
    'Load additional tool capabilities into the session on demand.',
    '',
    `Always available: ${[...LAZY_CORE_TOOL_NAMES].join(', ')}.`,
    '',
    'Loadable tools:',
    ...(lines.length > 0 ? lines : ['- (none)']),
    '',
    'Call this tool with the tool names to load, e.g. {"tools": ["TodoWrite"]}.',
    'Loaded tools are available immediately after this call returns.',
  ].join('\n')
}

export const LoadCapabilityTool = buildTool({
  isEnabled() {
    return isLazyToolsEnabled()
  },
  isConcurrencySafe() {
    return true
  },
  isReadOnly() {
    return true
  },
  name: LOAD_CAPABILITY_TOOL_NAME,
  maxResultSizeChars: 10_000,
  async description() {
    return 'Load additional tool capabilities on demand'
  },
  async prompt(options) {
    return buildDirectoryPrompt(options.tools)
  },
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  async call(input, { options: { tools } }) {
    const requested = input.tools
    const available: string[] = []
    const notFound: string[] = []

    for (const name of requested) {
      // Resolve against the full host tool set — core tools resolve too, so
      // requesting an always-available tool is a harmless no-op rather than
      // retry churn.
      const tool = findToolByName(tools, name)
      if (tool && tool.name !== LOAD_CAPABILITY_TOOL_NAME) {
        if (!available.includes(tool.name)) available.push(tool.name)
      } else {
        notFound.push(name)
      }
    }

    logForDebugging(
      `LoadCapabilityTool: requested [${requested.join(', ')}] → ` +
        `available [${available.join(', ')}] not_found [${notFound.join(', ')}]`,
    )

    return {
      data: {
        available,
        not_found: notFound,
      },
    }
  },
  renderToolUseMessage() {
    return null
  },
  userFacingName: () => '',
  // Plain text on purpose: tool_reference blocks are 1P/Foundry-only. The
  // actual schema injection happens in the request-path filter
  // (utils/lazyTools.ts extractLazyLoadedToolNames), which reads the
  // load_capability tool_use arguments — this result text is advisory.
  mapToolResultToToolResultBlockParam(
    content: Output,
    toolUseID: string,
  ): ToolResultBlockParam {
    const parts: string[] = []
    if (content.available.length > 0) {
      parts.push(
        `Loaded: ${content.available.join(', ')}. The tools are available from this turn on.`,
      )
    }
    if (content.not_found.length > 0) {
      parts.push(`No tools found named: ${content.not_found.join(', ')}.`)
    }
    if (parts.length === 0) {
      parts.push('Nothing to load.')
    }
    return {
      type: 'tool_result',
      tool_use_id: toolUseID,
      content: parts.join(' '),
    }
  },
} satisfies ToolDef<InputSchema, Output>)
