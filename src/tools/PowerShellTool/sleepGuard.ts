/**
 * Foreground PowerShell waits at or above this many seconds are blocked. Short
 * delays (rate limiting, deliberate pacing) stay allowed. A long blocking wait
 * must run in the background so the foreground stays responsive and an operator
 * interrupt can land between tool calls instead of mid-wait.
 *
 * Mirrors BashTool's MAX_FOREGROUND_SLEEP_SECONDS so the two shells have the
 * same contract.
 */
export const MAX_FOREGROUND_SLEEP_SECONDS = 30;

/**
 * PS-flavored port of BashTool's detectBlockedSleepPattern. Catches a leading
 * `Start-Sleep N`, `Start-Sleep -Seconds N`, `Start-Sleep -s N`, or `sleep N`
 * (built-in alias) when the wait is a long foreground block. Does NOT block
 * `Start-Sleep -Milliseconds` (sub-second pacing is fine), float seconds, or a
 * sleep nested deeper in a pipeline/script block/newline sequence.
 *
 * Self-contained (no PS parser / no React deps) so it is trivially
 * unit-testable under Node's strip-types harness.
 */
export function detectBlockedSleepPattern(command: string): string | null {
  // First statement only — split on PS statement separators: `;`, `|`,
  // `&`/`&&`/`||` (pwsh 7+), and newline (PS's primary separator). This is
  // intentionally shallow — sleep inside script blocks, subshells, or later
  // pipeline stages is fine.
  const first = command.trim().split(/[;|&\r\n]/)[0]?.trim() ?? '';
  // Match: Start-Sleep N, Start-Sleep -Seconds N, Start-Sleep -s N, sleep N
  // (case-insensitive; -Seconds can be abbreviated to -s per PS convention)
  const m = /^(?:start-sleep|sleep)(?:\s+-s(?:econds)?)?\s+(\d+)\s*$/i.exec(first);
  if (!m) return null;
  const secs = parseInt(m[1]!, 10);
  // Only long foreground waits are a problem; short pacing sleeps are fine.
  if (secs < MAX_FOREGROUND_SLEEP_SECONDS) return null;

  const rest = command.trim().slice(first.length).replace(/^[\s;|&]+/, '');
  return rest ? `Start-Sleep ${secs} followed by: ${rest}` : `standalone Start-Sleep ${secs}`;
}
