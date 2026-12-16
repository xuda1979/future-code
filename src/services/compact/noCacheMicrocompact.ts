/**
 * No-cache microcompact decision logic.
 *
 * Pure module (no runtime imports) so the Node strip-types correctness gate
 * can exercise it directly — microCompact.ts itself imports `bun:bundle` and
 * is only testable inside Bun builds.
 *
 * Premise: on providers that never report a cached prompt share (verified
 * empirically for the aihuanxin kunlun gateway: prompt_tokens_details=null
 * on identical shared-prefix calls), the full context is re-billed as fresh
 * input on every single call. Old tool results — measured at ~54% of the
 * billed window on the largest transcripts — are pure recurring cost, and
 * clearing them can never cause a cache miss because no cache exists.
 *
 * The trigger therefore requires the last assistant usage to prove the
 * absence of a cache signal (no cache_read / cache_creation), so deployments
 * on real prompt-cache providers never take a one-time miss penalty: there,
 * the usage carries non-zero cache fields and this path stays dormant.
 *
 * Clearing reuses the time-based microcompact semantics: all but the most
 * recent N compactable tool results are content-replaced with a stub marker,
 * keeping at least one result as working context.
 */

export type NoCacheMCConfig = {
  /** Master switch. FUTURE_CODE_DISABLE_NO_CACHE_MC=1 turns the path off. */
  enabled: boolean
  /** Fire when the estimated context reaches this many tokens. */
  triggerTokens: number
  /** Keep this many most-recent compactable tool results (floor 1). */
  keepRecent: number
}

export const NO_CACHE_MC_DEFAULTS: NoCacheMCConfig = {
  enabled: true,
  triggerTokens: 100_000,
  keepRecent: 5,
}

const TRIGGER_FLOOR = 50_000
const TRIGGER_CEILING = 500_000
const KEEP_FLOOR = 1
const KEEP_CEILING = 50

function parseClampedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

/**
 * Resolve config from an env-like record (injectable for tests).
 * Enabled by default: the trigger only fires when provider usage proves no
 * cache exists, so default-on costs nothing on real-cache providers.
 */
export function resolveNoCacheMCConfig(
  env: Record<string, string | undefined> = {},
): NoCacheMCConfig {
  if (env.FUTURE_CODE_DISABLE_NO_CACHE_MC === '1') {
    return { ...NO_CACHE_MC_DEFAULTS, enabled: false }
  }
  return {
    enabled: true,
    triggerTokens: parseClampedInt(
      env.FUTURE_CODE_NO_CACHE_MC_TRIGGER_TOKENS,
      NO_CACHE_MC_DEFAULTS.triggerTokens,
      TRIGGER_FLOOR,
      TRIGGER_CEILING,
    ),
    keepRecent: parseClampedInt(
      env.FUTURE_CODE_NO_CACHE_MC_KEEP_RECENT,
      NO_CACHE_MC_DEFAULTS.keepRecent,
      KEEP_FLOOR,
      KEEP_CEILING,
    ),
  }
}

/**
 * True when the usage record proves the provider billed the whole context
 * as fresh input: a real input anchor (> 0) and no positive cached share.
 * Absent cache fields count as "no signal" — the bridge only emits them
 * when the provider reports one (cache-field passthrough).
 */
export function hasNoCacheSignal(usage: unknown): boolean {
  if (!usage || typeof usage !== 'object') return false
  const record = usage as Record<string, unknown>
  const input = record.input_tokens
  if (typeof input !== 'number' || !Number.isFinite(input) || input <= 0) {
    return false
  }
  const read =
    typeof record.cache_read_input_tokens === 'number' &&
    Number.isFinite(record.cache_read_input_tokens)
      ? record.cache_read_input_tokens
      : 0
  const creation =
    typeof record.cache_creation_input_tokens === 'number' &&
    Number.isFinite(record.cache_creation_input_tokens)
      ? record.cache_creation_input_tokens
      : 0
  return read <= 0 && creation <= 0
}

/**
 * Trigger decision: config enabled + context at/over the trigger threshold +
 * last assistant usage proving no cached share was billed.
 *
 * Two context measures feed the threshold, whichever is larger:
 * - `estimatedTokens` (messages-only estimate) — always available, but
 *   excludes the system prompt + tool schemas fixed tax, so it undershoots
 *   the real billed context.
 * - `billedInputTokens` (last assistant usage input share) — on no-cache
 *   providers this is the EXACT billed context (no cache share exists), so
 *   it is the authoritative measure; it lags one turn behind the pending
 *   request, which is acceptable inside the autocompact headroom.
 *
 * Taking the max makes the trigger fire before autocompact even when the
 * messages estimate alone would never reach the threshold (large fixed tax,
 * e.g. MCP-heavy sessions where autocompact was observed at ~134K billed
 * while the messages estimate stayed under 100K).
 */
export function evaluateNoCacheTrigger(input: {
  estimatedTokens: number
  billedInputTokens?: number
  usage: unknown
  config: NoCacheMCConfig
}): boolean {
  if (!input.config.enabled) return false
  const estimate = Number.isFinite(input.estimatedTokens)
    ? input.estimatedTokens
    : 0
  const billed =
    typeof input.billedInputTokens === 'number' &&
    Number.isFinite(input.billedInputTokens)
      ? input.billedInputTokens
      : 0
  if (Math.max(estimate, billed) < input.config.triggerTokens) {
    return false
  }
  return hasNoCacheSignal(input.usage)
}

export type NoCacheClearOutcome = {
  messages: unknown[]
  tokensSaved: number
  clearedCount: number
  keptCount: number
}

/**
 * Key for the distilled tool_use input preview. The object shape keeps the
 * Anthropic tool_use.input schema (object) intact while signaling that the
 * original arguments were removed.
 */
export const TOOL_USE_DISTILLED_KEY = 'distilled_arguments'

/**
 * Distill a tool_use input to a short labeled preview. Idempotent by
 * construction: once distilled the input is small, and inputs at or under
 * the preview limit pass through untouched.
 */
export function distillToolUseInput(input: unknown, previewChars: number): unknown {
  let raw: string
  try {
    raw = JSON.stringify(input) ?? ''
  } catch {
    raw = String(input)
  }
  if (raw.length <= previewChars) return input
  return {
    [TOOL_USE_DISTILLED_KEY]:
      raw.slice(0, previewChars) + `…(${raw.length} chars removed)`,
  }
}

/**
 * Content-replace all but the most recent `keepRecent` compactable tool
 * results with `stubMarker`, and distill the paired assistant tool_use
 * inputs for the same cleared ids (measured at ~30-32% of the billed
 * window — pure recurring cost in the no-cache regime). Idempotent: result
 * blocks already showing the stub (from this path or time-based MC, which
 * shares the marker) and inputs already at/under the preview limit are
 * skipped, and a run that would save zero tokens returns null (no-op).
 *
 * `compactableToolIds` is the caller's compactable tool_use_id list in
 * encounter order (microCompact.ts collectCompactableToolIds); the last
 * `keepRecent` entries are kept as working context.
 */
export function clearOldToolResultsForNoCache(input: {
  messages: unknown[]
  compactableToolIds: readonly string[]
  keepRecent: number
  stubMarker: string
  calculateTokens: (block: unknown) => number
  toolUsePreviewChars?: number
  calculateInputTokens?: (input: unknown) => number
}): NoCacheClearOutcome | null {
  const keepRecent = Math.max(1, input.keepRecent)
  const previewChars = input.toolUsePreviewChars ?? 200
  const ids = input.compactableToolIds
  if (ids.length <= keepRecent) return null
  const keepSet = new Set(ids.slice(-keepRecent))
  const clearSet = new Set(ids.filter(id => !keepSet.has(id)))
  if (clearSet.size === 0) return null

  let tokensSaved = 0
  let clearedCount = 0
  const messages = (input.messages as readonly Record<string, unknown>[]).map(
    message => {
      const type = (message as Record<string, unknown>)?.type
      const inner = (message as Record<string, unknown>)?.message
      const content = inner
        ? (inner as Record<string, unknown>).content
        : undefined
      if (type !== 'user' && type !== 'assistant') return message
      if (!Array.isArray(content)) return message
      let touched = false
      const newContent = (
        content as readonly Record<string, unknown>[]
      ).map(block => {
        const blockType = block?.type
        if (blockType === 'tool_result') {
          if (
            !clearSet.has(
              (block as Record<string, unknown>).tool_use_id as string,
            ) ||
            (block as Record<string, unknown>).content === input.stubMarker
          ) {
            return block
          }
          const saved = input.calculateTokens(block)
          if (saved <= 0) return block
          tokensSaved += saved
          clearedCount += 1
          touched = true
          return { ...(block as object), content: input.stubMarker }
        }
        if (blockType === 'tool_use' && input.calculateInputTokens) {
          const id = (block as Record<string, unknown>).id as string
          const toolInput = (block as Record<string, unknown>).input
          if (!clearSet.has(id)) return block
          // Idempotency: never re-distill an already-distilled input.
          if (
            toolInput &&
            typeof toolInput === 'object' &&
            TOOL_USE_DISTILLED_KEY in (toolInput as object)
          ) {
            return block
          }
          const distilled = distillToolUseInput(toolInput, previewChars)
          if (distilled === toolInput) return block
          const original = JSON.stringify(toolInput) ?? ''
          const replacement = JSON.stringify(distilled) ?? ''
          const saved = input.calculateInputTokens(original) - input.calculateInputTokens(replacement)
          if (saved <= 0) return block
          tokensSaved += saved
          clearedCount += 1
          touched = true
          return { ...(block as object), input: distilled }
        }
        return block
      })
      if (!touched) return message
      return {
        ...message,
        message: {
          ...(inner as object),
          content: newContent,
        },
      }
    },
  )

  if (tokensSaved === 0 || clearedCount === 0) return null
  return {
    messages,
    tokensSaved,
    clearedCount,
    keptCount: keepSet.size,
  }
}
