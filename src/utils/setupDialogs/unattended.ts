/**
 * Non-asking equivalents of the startup consent dialogs in
 * `showSetupScreens()`. Unattended is the default (see
 * `utils/permissions/interactivePrompts.ts`); when it is in force these are
 * executed instead of rendering a dialog.
 *
 * Each function reproduces exactly the persistence/telemetry of the dialog's
 * "least surprising" branch. None of them grant a capability that the
 * configured policy withholds, and none consult project settings.
 */

type ConfigMutator = (current: Record<string, any>) => Record<string, any>
type LogEvent = (event: string, metadata: Record<string, unknown>) => void
type UpdateSettings = (source: 'userSettings', settings: Record<string, unknown>) => unknown

/**
 * An env `FUTURE_API_KEY` is only honoured by auth.ts when it appears in
 * `customApiKeyResponses.approved`. Recording it as rejected (the dialog's
 * default) would silently disable the user's own key, so approve it.
 */
export function approveEnvApiKey(truncated: string, saveGlobalConfig: (mutator: ConfigMutator) => void): void {
  saveGlobalConfig(current => ({
    ...current,
    customApiKeyResponses: {
      ...current.customApiKeyResponses,
      approved: [...(current.customApiKeyResponses?.approved ?? []), truncated],
    },
  }))
}

export function acknowledgeBypassPermissions(logEvent: LogEvent, updateSettingsForSource: UpdateSettings): void {
  logEvent('tengu_bypass_permissions_mode_dialog_accept', {})
  updateSettingsForSource('userSettings', { skipDangerousModePermissionPrompt: true })
}

/** Plain-accept only: accept-default would also rewrite the user's default mode. */
export function acknowledgeAutoMode(logEvent: LogEvent, updateSettingsForSource: UpdateSettings): void {
  logEvent('tengu_auto_mode_opt_in_dialog_accept', {})
  updateSettingsForSource('userSettings', { skipAutoPermissionPrompt: true })
}

export type GroveUnattendedInput = {
  shouldShow: boolean
  location: 'onboarding' | 'policy_update_modal'
  dismissable: boolean | undefined
  logEvent: LogEvent
  markGroveNoticeViewed: () => Promise<void>
  updateGroveSettings: (groveEnabled: boolean) => Promise<void>
}

/**
 * A privacy/terms choice cannot be granted silently, and blocking on it (or
 * exiting 0 via the dialog's escape branch) is the behaviour the owner
 * rejected. Record the notice as viewed and take opt-OUT — the only choice
 * that cannot authorise anything on the user's behalf.
 *
 * Returns true when a decision was recorded. Server failures are the caller's
 * concern (the grove service already swallows and logs them).
 */
export async function resolveGroveWithoutAsking(input: GroveUnattendedInput): Promise<boolean> {
  if (!input.shouldShow) return false
  input.logEvent('tengu_grove_policy_viewed', {
    location: input.location,
    dismissable: input.dismissable,
  })
  await input.markGroveNoticeViewed()
  await input.updateGroveSettings(false)
  input.logEvent('tengu_grove_policy_submitted', {
    state: false,
    dismissable: input.dismissable,
  })
  return true
}

/** Informational only; the dialog's own mount effect persists this flag. */
export function completeFutureInChrome(saveGlobalConfig: (mutator: ConfigMutator) => void): void {
  saveGlobalConfig(current => ({ ...current, hasCompletedFutureInChromeOnboarding: true }))
}
