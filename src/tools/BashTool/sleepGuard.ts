/**
 * Foreground `sleep N` at or above this many seconds is blocked. Short delays
 * (rate limiting, deliberate pacing — the prompt documents 1-5s) stay allowed;
 * a multi-second-to-minute blocking wait must run in the background so the
 * foreground stays responsive and an operator interrupt can still land between
 * tool calls instead of mid-wait.
 */
export const MAX_FOREGROUND_SLEEP_SECONDS = 30;

/**
 * Detect a standalone or leading `sleep N` that blocks the foreground long
 * enough to be a problem. Catches `sleep 900`, `sleep 900 && check`,
 * `sleep 900; check`, `sleep 900 | tee ...` — but not short pacing sleeps
 * (< MAX_FOREGROUND_SLEEP_SECONDS) nor a sleep that only appears deeper in a
 * command (`echo hi && sleep 900`, `bash -c "sleep 900"`, `run.sh sleep 900`),
 * which is not a bare foreground wait.
 *
 * Self-contained (no shell parser) so it is trivially unit-testable and its
 * behavior cannot drift from an unrelated splitting convention.
 */
export function detectBlockedSleepPattern(command: string): string | null {
  const trimmed = command.trim();
  // A leading `sleep N` whose next non-space char is end-of-string or a command
  // separator. The number must be a whole second count (float seconds like
  // `sleep 0.5` are legit pacing and won't match \d+\s*$).
  const m = /^sleep\s+(\d+)\s*(.*)$/.exec(trimmed);
  if (!m) return null;
  const secs = parseInt(m[1]!, 10);
  if (secs < MAX_FOREGROUND_SLEEP_SECONDS) return null; // short pacing sleeps are fine
  const tail = m[2]!.trim();
  // If something follows, it must be a command separator: `&&`, `||`, `;`, `|`.
  if (tail.length > 0 && !/^(?:&&|\|\||;|\|)/.test(tail)) return null;
  const rest = tail.replace(/^(?:&&|\|\||;|\|)+\s*/, '');
  return rest ? `sleep ${secs} followed by: ${rest}` : `standalone sleep ${secs}`;
}
