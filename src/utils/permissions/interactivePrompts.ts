import { AsyncLocalStorage } from 'node:async_hooks'
import type { PermissionDecision, PermissionDecisionReason } from './PermissionResult.js'

const unattendedPrompts = new AsyncLocalStorage<true>()

/** Scope suppression to an autonomous turn and its tools, without mutating
 * settings or affecting a concurrent turn in a different session. */
export function runWithoutInteractivePrompts<T>(run: () => T): T {
  return unattendedPrompts.run(true, run)
}

/** Unattended by default. Explicit owner configuration can restore dialogs.
 * Suppressing a dialog never grants a missing capability or fabricates input. */
export function interactivePromptsEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return unattendedPrompts.getStore() !== true && /^(1|true|yes|on)$/i.test(env.FUTURE_CODE_INTERACTIVE_PROMPTS ?? '')
}

/** Keep Git from parking a shell on terminal/GUI credential input. Existing
 * credential helpers, commit hooks and signing are not disabled. */
export function unattendedGitEnvironment(env: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  return interactivePromptsEnabled(env) ? {} : { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '' }
}

/** The text a suppressed dialog would have shown. A denial that does not name
 * its restriction leaves the caller unable to diagnose or work around it, so
 * this is carried into the receipt rather than dropped. */
function decisionExplanation(reason: PermissionDecisionReason | undefined): string | undefined {
  if (!reason) return undefined
  switch (reason.type) {
    case 'workingDir':
    case 'safetyCheck':
    case 'other':
    case 'asyncAgent':
      return reason.reason
    case 'classifier':
      return reason.reason
    case 'rule': {
      const value = reason.rule?.ruleValue
      if (!value) return undefined
      return `Blocked by a '${reason.rule.ruleBehavior}' rule for ${value.toolName}${value.ruleContent ? `(${value.ruleContent})` : ''} from ${reason.rule.source}`
    }
    case 'hook':
      return reason.reason ?? `Required by hook ${reason.hookName}`
    case 'mode':
      return `Permission mode '${reason.mode}' requires approval`
    case 'sandboxOverride':
      return reason.reason === 'excludedCommand'
        ? 'The command is excluded from the sandbox'
        : 'Sandbox bypass was requested'
    case 'permissionPromptTool':
      return `The ${reason.permissionPromptToolName} permission tool did not approve it`
    case 'subcommandResults':
      return undefined
  }
}

export function automaticPermissionDecision(
  decision: PermissionDecision,
  toolName: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: { externalDecider?: boolean } = {},
): PermissionDecision {
  if (decision.behavior !== 'ask' || interactivePromptsEnabled(env)) return decision
  // An explicit external permission decider (--permission-prompt-tool) is the
  // owner's machine-resident decision surface, not an interactive dialog. Leave
  // the ask intact so the wrapper can delegate it instead of closing it here.
  if (options.externalDecider) return decision
  const explanation = decisionExplanation(decision.decisionReason)
  const base = decision.message ?? 'The requested capability is unavailable under the configured policy.'
  return {
    behavior: 'deny',
    decisionReason: decision.decisionReason,
    message: `Unattended execution cannot obtain interactive approval for ${toolName}. ` +
      // Emission sites may already name the restriction in the message; only
      // add the decision's own explanation when it is not already present.
      (explanation && !base.includes(explanation) ? `${base} ${explanation}.` : base) +
      ' Continue permitted work, diagnose the restriction, or report its exact external prerequisite. Do not request another approval or claim the action succeeded.',
  }
}
