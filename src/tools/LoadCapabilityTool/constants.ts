/**
 * Lazy tool registry (E2): constants shared by the registry filter
 * (utils/lazyTools.ts), the request-path schema filter (services/api/future.ts)
 * and the LoadCapabilityTool itself. Kept import-free to avoid cycles.
 */

export const LOAD_CAPABILITY_TOOL_NAME = 'load_capability'

/**
 * Tools always sent to the API when the lazy registry is enabled.
 * Everything else is deferred behind load_capability. Chosen from the
 * measured default-session enumeration: these 6 cover file/navigation/
 * execution for most tasks at ~26k chars, vs ~66k for all 19 tools.
 */
export const LAZY_CORE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'Bash',
  'Read',
  'Edit',
  'Write',
  'Glob',
  'Grep',
])
