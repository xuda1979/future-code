/**
 * Dependency-free resolution of ripgrep's search timeout, shared by the
 * ripgrep runner and its error message. Kept separate from ripgrep.ts so it can
 * be unit-tested without pulling in Bun/analytics/platform dependencies.
 */

const DEFAULT_TIMEOUT_MS = 20_000
// WSL has a 3-5x file-read penalty (WSL2), so it defaults higher.
const WSL_TIMEOUT_MS = 60_000

/**
 * Resolve the ripgrep timeout in milliseconds. Defaults per environment, but
 * callers can override with FUTURE_CODE_GLOB_TIMEOUT_SECONDS (whole seconds).
 */
export function resolveRipgrepTimeoutMs(
  isWsl: boolean,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const parsedSeconds = parseInt(env.FUTURE_CODE_GLOB_TIMEOUT_SECONDS || '', 10)
  if (parsedSeconds > 0) return parsedSeconds * 1000
  return isWsl ? WSL_TIMEOUT_MS : DEFAULT_TIMEOUT_MS
}

/**
 * Timeout error message that reports the timeout actually in effect, so the
 * model does not assume a fixed 20s budget when the environment overrode it.
 */
export function ripgrepTimeoutMessage(
  isWsl: boolean,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const seconds = Math.round(resolveRipgrepTimeoutMs(isWsl, env) / 1000)
  return `Ripgrep search timed out after ${seconds} seconds. The search may have matched files but did not complete in time. Try searching a more specific path or pattern.`
}
