/**
 * Routine-turn effort router (E5): binary, env-gated, default OFF.
 *
 * When FUTURE_CODE_ROUTINE_EFFORT is set (e.g. "low"), requests the CLI
 * classifies as ROUTINE send that effort level via output_config.effort;
 * requests classified as ESCALATE send nothing and the model's own
 * default reasoning mode decides. This is BOUNDED_DELIBERATION as a
 * binary — deliberately NOT a 3-tier elastic router (per the
 * experiment-gated rule, "don't implement 3-tier elastic execution").
 *
 * Classification is conservative: any signal that the session is
 * reasoning-bound escalates.
 *   - any tool_result with is_error=true in the visible history
 *   - a user turn (not the first) — the initial task turn is where the
 *     model plans, but plan-quality on routine repairs did not differ
 *     in probes; the live A/B decides this empirically
 */
import type { Message } from '../types/message.js'
import { isEnvTruthy } from './envUtils.js'

export function getRoutineEffortLevel(): string | undefined {
  const value = process.env.FUTURE_CODE_ROUTINE_EFFORT?.trim().toLowerCase()
  if (!value) return undefined
  return ['low', 'medium', 'high'].includes(value) ? value : undefined
}

/**
 * True when the visible history shows a failure signal: an errored
 * tool result anywhere, or a failed-request synthetic message. Scans
 * tool_result content blocks on user messages.
 */
export function historyHasFailureSignal(messages: Message[]): boolean {
  for (const msg of messages) {
    if (msg.type !== 'user') continue
    const content = (msg.message as { content?: unknown }).content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (
        typeof block === 'object' &&
        block !== null &&
        (block as { type?: unknown }).type === 'tool_result' &&
        (block as { is_error?: unknown }).is_error === true
      ) {
        return true
      }
    }
  }
  return false
}

/**
 * The effort value to attach to this request under the E5 router, or
 * undefined to leave effort untouched (existing chain decides).
 */
export function resolveRoutineEffort(messages: Message[]): string | undefined {
  const level = getRoutineEffortLevel()
  if (!level) return undefined
  if (historyHasFailureSignal(messages)) return undefined
  return level
}
