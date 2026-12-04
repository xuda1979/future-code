/**
 * Helpers for the "no ripgrep executable" configuration failure.
 *
 * `getRipgrepConfig()` throws when the current build cannot locate an rg
 * executable. That error reaches Grep/Glob callers as the entire tool_result,
 * and without explicit guidance the model retries the same search (5 wasted
 * identical calls in one observed session) because nothing in the message
 * says the tool itself is unusable in this environment.
 *
 * Kept dependency-free so it can be unit-tested without loading the CLI graph.
 */

const UNAVAILABLE_PREFIX = 'ripgrep executable unavailable'

export function isRipgrepUnavailableError(error: unknown): boolean {
  return (
    error instanceof Error && error.message.startsWith(UNAVAILABLE_PREFIX)
  )
}

/**
 * Rewrites a ripgrep-unavailable error into an actionable message telling the
 * model to switch tools instead of retrying. Returns null for any other error
 * so callers can rethrow the original.
 */
export function ripgrepUnavailableError(error: unknown): Error | null {
  if (!isRipgrepUnavailableError(error)) {
    return null
  }
  const message = error instanceof Error ? error.message : String(error)
  return new Error(
    `${message}\n\n` +
      'Grep and Glob cannot run in this environment and retrying will fail the same way. ' +
      'Use Bash instead (e.g. `grep -rn PATTERN PATH`, `find PATH -name "*.ext"`) ' +
      'or Read specific file paths. To restore these tools, install ripgrep so `rg` is on PATH.',
  )
}
