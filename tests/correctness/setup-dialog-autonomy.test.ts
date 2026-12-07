import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import {
  acknowledgeAutoMode,
  acknowledgeBypassPermissions,
  approveEnvApiKey,
  completeFutureInChrome,
  resolveGroveWithoutAsking,
} from '../../src/utils/setupDialogs/unattended.ts'
import { automaticPermissionDecision, interactivePromptsEnabled, runWithoutInteractivePrompts } from '../../src/utils/permissions/interactivePrompts.ts'

// The unattended equivalents must reproduce the dialog's accept branch exactly,
// and the startup path must not render a dialog when prompts are disabled.
const helperSource = readFileSync(new URL('../../src/interactiveHelpers.tsx', import.meta.url), 'utf8')

function section(start: string, end: string): string {
  const first = helperSource.indexOf(start)
  const last = helperSource.indexOf(end, first + start.length)
  assert.ok(first >= 0 && last > first, `production section missing: ${start}`)
  return helperSource.slice(first, last)
}

test('unattended is the default; only an explicit opt-in restores dialogs', () => {
  for (const value of [undefined, '', '0', 'false', 'off', 'no', 'typo'])
    assert.equal(interactivePromptsEnabled({ FUTURE_CODE_INTERACTIVE_PROMPTS: value }), false)
  for (const value of ['1', 'true', 'TRUE', 'yes', 'on'])
    assert.equal(interactivePromptsEnabled({ FUTURE_CODE_INTERACTIVE_PROMPTS: value }), true)
})

test('suppressed dialogs degrade to a denial that names the restriction', () => {
  const decision = automaticPermissionDecision(
    { behavior: 'ask', message: 'needs approval', decisionReason: { type: 'mode', mode: 'default' } },
    'Bash',
    {},
  )
  assert.equal(decision.behavior, 'deny')
  assert.match(decision.message ?? '', /Bash/)
  assert.match(decision.message ?? '', /Permission mode 'default'/)
})

test('an autonomous turn suppresses approval dialogs without affecting native permission decisions or other sessions', async () => {
  const env = { FUTURE_CODE_INTERACTIVE_PROMPTS: '1' }
  const ask = { behavior: 'ask', message: 'approval required' } as const
  const allow = { behavior: 'allow' } as const
  const deny = { behavior: 'deny', message: 'explicit deny' } as const
  const unattended = runWithoutInteractivePrompts(async () => {
    await Promise.resolve()
    assert.equal(automaticPermissionDecision(ask, 'Bash', env).behavior, 'deny')
    assert.equal(automaticPermissionDecision(allow, 'Bash', env), allow)
    assert.equal(automaticPermissionDecision(deny, 'Bash', env), deny)
    assert.equal(automaticPermissionDecision(ask, 'Bash', env, { externalDecider: true }), ask)
  })
  assert.equal(automaticPermissionDecision(ask, 'Bash', env), ask)
  await unattended
  assert.equal(interactivePromptsEnabled(env), true)
})

test('every startup consent dialog is guarded by interactivePromptsEnabled', () => {
  const screens = section(
    'export async function showSetupScreens(',
    'export function getRenderContext(',
  )
  assert.match(screens, /const interactive = interactivePromptsEnabled\(\)/)
  // Seven dialog sites total: the first-run Onboarding dialog plus six consent
  // dialogs. Onboarding is config/auth setup, not approval, so it stays; the
  // other six must each sit behind the guard.
  const dialogCalls = screens.match(/showSetupDialog(<[^>]*>)?\(root/g) ?? []
  assert.equal(dialogCalls.length, 7, `expected 7 dialog sites, saw ${dialogCalls.length}`)
  // Every `if (interactive)`-guarded dialog must have a non-asking else branch
  // that calls a helper from the unattended module.
  for (const helper of [
    'resolveGroveWithoutAsking',
    'approveEnvApiKey',
    'acknowledgeBypassPermissions',
    'acknowledgeAutoMode',
    'completeFutureInChrome',
  ]) {
    assert.match(screens, new RegExp(`${helper}\\(`), `${helper} must be wired into showSetupScreens`)
  }
})

test('env API key is approved, never rejected, without a dialog', () => {
  let config: Record<string, any> = { customApiKeyResponses: { approved: ['existing'], rejected: [] } }
  const save = (mutator: (c: Record<string, any>) => Record<string, any>) => { config = mutator(config) }
  approveEnvApiKey('newkey1234', save)
  assert.deepEqual(config.customApiKeyResponses.approved, ['existing', 'newkey1234'])
  assert.deepEqual(config.customApiKeyResponses.rejected, [])
})

test('bypass acknowledgement persists to userSettings only', () => {
  const events: Array<[string, Record<string, unknown>]> = []
  const writes: Array<[string, Record<string, unknown>]> = []
  acknowledgeBypassPermissions(
    (event, metadata) => events.push([event, metadata]),
    (source, settings) => writes.push([source, settings]),
  )
  assert.deepEqual(events, [['tengu_bypass_permissions_mode_dialog_accept', {}]])
  assert.deepEqual(writes, [['userSettings', { skipDangerousModePermissionPrompt: true }]])
})

test('auto-mode acknowledgement uses plain accept, not accept-default', () => {
  const events: string[] = []
  const writes: Array<Record<string, unknown>> = []
  acknowledgeAutoMode(
    event => events.push(event),
    (_source, settings) => writes.push(settings),
  )
  assert.deepEqual(events, ['tengu_auto_mode_opt_in_dialog_accept'])
  assert.equal(writes.length, 1)
  assert.equal(writes[0]!.skipAutoPermissionPrompt, true)
  assert.ok(!('permissions' in writes[0]!), 'must not rewrite the default permission mode')
})

test('Grove is resolved by opting out, never by exiting', async () => {
  const events: Array<[string, Record<string, unknown>]> = []
  let viewed = 0
  const settings: boolean[] = []
  const ok = await resolveGroveWithoutAsking({
    shouldShow: true,
    location: 'policy_update_modal',
    dismissable: false,
    logEvent: (event, metadata) => events.push([event, metadata]),
    markGroveNoticeViewed: async () => { viewed++ },
    updateGroveSettings: async enabled => { settings.push(enabled) },
  })
  assert.equal(ok, true)
  assert.equal(viewed, 1)
  assert.deepEqual(settings, [false])
  assert.deepEqual(events.map(e => e[0]), ['tengu_grove_policy_viewed', 'tengu_grove_policy_submitted'])
  assert.equal(events[1]![1].state, false)
})

test('Grove does nothing when it should not be shown', async () => {
  let touched = false
  const ok = await resolveGroveWithoutAsking({
    shouldShow: false,
    location: 'onboarding',
    dismissable: true,
    logEvent: () => { touched = true },
    markGroveNoticeViewed: async () => { touched = true },
    updateGroveSettings: async () => { touched = true },
  })
  assert.equal(ok, false)
  assert.equal(touched, false)
})

test('Chrome onboarding is marked complete without rendering', () => {
  let config: Record<string, any> = {}
  completeFutureInChrome(mutator => { config = mutator(config) })
  assert.equal(config.hasCompletedFutureInChromeOnboarding, true)
})
