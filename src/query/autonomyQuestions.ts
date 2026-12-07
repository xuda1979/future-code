import { AUTONOMY_QUESTION_REDIRECT_MARKER } from '../harness/autonomyPolicy.ts'

/** Recognize a rejected question by its actual call/result pairing.
 * Text from a human, another tool, or an unrelated receipt is never a signal. */
export function hasAutonomyQuestionRejection(
  calls: ReadonlyArray<{ id: string; name: string }>,
  results: ReadonlyArray<{ type: string; origin?: unknown; message?: { content?: unknown } }>,
  unattendedGoal = false,
): boolean {
  const questions = new Set(calls.filter(call => call.name === 'AskUserQuestion' || call.name === 'EnterPlanMode').map(call => call.id))
  if (questions.size === 0) return false
  return results.some(message => message.type === 'user' && message.origin === undefined && Array.isArray(message.message?.content) &&
    message.message.content.some(block => {
      if (block?.type !== 'tool_result' || block.is_error !== true || !questions.has(block.tool_use_id)) return false
      // Validation or tool discovery can reject a question before the host
      // redirect runs. That still counts as a failed handoff in an unattended goal.
      if (unattendedGoal) return true
      const content = typeof block.content === 'string' ? block.content : Array.isArray(block.content) ?
        block.content.filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
          .map((part: any) => part.text).join('\n') : ''
      return content.includes(AUTONOMY_QUESTION_REDIRECT_MARKER)
    }))
}
