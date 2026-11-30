import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Remote / SSH / direct-connect sessions receive permission requests from the
// far side and must answer them WITHOUT parking an interactive dialog in the
// unattended default mode. Each hook previously enqueued a ToolUseConfirm whose
// permissionResult was always `behavior: 'ask'`, bypassing
// automaticPermissionDecision — an unanswerable prompt that stalls the session.
// The closure must be evaluated BEFORE the queue enqueue so an `ask` is turned
// into a `deny` (responded in place) rather than pushed onto the queue.

const hooks = ['useRemoteSession', 'useSSHSession', 'useDirectConnect'] as const

function source(name: string): string {
  return readFileSync(
    new URL(`../../src/hooks/${name}.ts`, import.meta.url),
    'utf8',
  )
}

for (const name of hooks) {
  test(`${name} applies automaticPermissionDecision before enqueueing a dialog`, () => {
    const src = source(name)

    // The closure must be wired in at all.
    assert.match(
      src,
      /import\s*\{[^}]*automaticPermissionDecision[^}]*\}\s*from\s*'\.\.\/utils\/permissions\/interactivePrompts\.js'/,
      `${name} must import automaticPermissionDecision`,
    )

    const decisionIdx = src.indexOf('automaticPermissionDecision(')
    const enqueueIdx = src.indexOf('setToolUseConfirmQueue(')
    assert.ok(decisionIdx >= 0, `${name} must call automaticPermissionDecision`)
    assert.ok(enqueueIdx >= 0, `${name} must still enqueue when prompts are enabled`)
    assert.ok(
      decisionIdx < enqueueIdx,
      `${name} must decide before enqueueing (decision@${decisionIdx}, enqueue@${enqueueIdx})`,
    )

    // On a deny the hook must respond to the remote request and return without
    // enqueueing. Check the deny branch responds then returns.
    const denyBranch = src.slice(decisionIdx, enqueueIdx)
    assert.match(
      denyBranch,
      /behavior\s*===\s*'deny'/,
      `${name} must branch on an effective deny decision`,
    )
    assert.match(
      denyBranch,
      /respondToPermissionRequest\(/,
      `${name} must respond to the remote request on deny`,
    )
    assert.match(
      denyBranch,
      /return\b/,
      `${name} must return after responding instead of enqueueing`,
    )
  })
}

// Leader-side inbox routing (tmux workers) and the in-process teammate
// runner both enqueued ToolUseConfirm entries with `behavior: 'ask'`
// directly, bypassing automaticPermissionDecision — the same unanswerable-
// dialog failure mode as the remote hooks. Both must go through the closure.
const queueSites = [
  { name: 'useInboxPoller', file: 'src/hooks/useInboxPoller.ts' },
  { name: 'inProcessRunner', file: 'src/utils/swarm/inProcessRunner.ts' },
] as const

for (const site of queueSites) {
  test(`${site.name} routes asks through automaticPermissionDecision before enqueue`, () => {
    const src = readFileSync(
      new URL(`../../${site.file}`, import.meta.url),
      'utf8',
    )
    assert.match(
      src,
      /import\s*\{[^}]*automaticPermissionDecision[^}]*\}\s*from\s*'[^']*interactivePrompts\.js'/,
      `${site.name} must import automaticPermissionDecision`,
    )
    const decisionIdx = src.indexOf('automaticPermissionDecision(')
    assert.ok(decisionIdx >= 0, `${site.name} must call automaticPermissionDecision`)
    const lastEnqueueIdx = src.lastIndexOf('setToolUseConfirmQueue(')
    assert.ok(lastEnqueueIdx >= 0, `${site.name} must still enqueue when prompts are enabled`)
    assert.ok(
      decisionIdx < lastEnqueueIdx,
      `${site.name} must decide before its enqueue (decision@${decisionIdx}, enqueue@${lastEnqueueIdx})`,
    )
    assert.match(
      src,
      /automaticPermissionDecision[\s\S]*behavior\s*===\s*'deny'|automaticPermissionDecision[\s\S]*behavior\s*!==\s*'ask'/,
      `${site.name} must branch on the closure result and stop before enqueueing`,
    )
    assert.match(
      src,
      /behavior\s*===\s*'deny'[\s\S]*?\b(continue|return)\b|behavior\s*!==\s*'ask'[\s\S]*?\breturn\b/,
      `${site.name} must exit the enqueue path when the ask is denied`,
    )
  })
}

// Leader-side worker sandbox requests are a separate ask path: the leader
// queues a network-access dialog and the worker's gate stays pending until an
// operator answers. Unattended, nothing drains that queue, so the leader must
// deny-in-place over the mailbox before queueing.
test('useInboxPoller denies worker sandbox requests in place when unattended', () => {
  const src = readFileSync(
    new URL('../../src/hooks/useInboxPoller.ts', import.meta.url),
    'utf8',
  )
  assert.match(
    src,
    /import\s*\{[^}]*interactivePromptsEnabled[^}]*\}\s*from\s*'[^']*interactivePrompts\.js'/,
    'useInboxPoller must import interactivePromptsEnabled',
  )
  assert.match(
    src,
    /import\s*\{[^}]*sendSandboxPermissionResponseViaMailbox[^}]*\}\s*from\s*'[^']*permissionSync\.js'/,
    'useInboxPoller must import sendSandboxPermissionResponseViaMailbox',
  )
  const guardIdx = src.indexOf('if (!interactivePromptsEnabled())')
  const queueIdx = src.indexOf('workerSandboxPermissions: {')
  assert.ok(guardIdx >= 0, 'sandbox branch must guard on interactivePromptsEnabled')
  assert.ok(queueIdx >= 0, 'sandbox branch must still queue when prompts are enabled')
  assert.ok(
    guardIdx < queueIdx,
    `guard must run before queueing (guard@${guardIdx}, queue@${queueIdx})`,
  )
  const guardBody = src.slice(guardIdx, queueIdx)
  assert.match(
    guardBody,
    /sendSandboxPermissionResponseViaMailbox\(/,
    'guard must answer the worker over the mailbox',
  )
  assert.match(guardBody, /\bfalse\b/, 'guard must deny rather than allow')
  assert.match(guardBody, /\bcontinue\b/, 'guard must skip queueing this request')
})

// The leader's follow-up desktop notification is driven from the *original*
// permissionRequests array, not from what actually got queued. Unattended every
// request was denied in place above, so an unguarded notification would page the
// operator about a question that no longer exists.
test('useInboxPoller only notifies about worker permission requests when interactive', () => {
  const src = readFileSync(
    new URL('../../src/hooks/useInboxPoller.ts', import.meta.url),
    'utf8',
  )
  const markerIdx = src.indexOf('needs permission for')
  assert.ok(markerIdx >= 0, 'worker permission notification message must still exist')
  const notifyIdx = src.lastIndexOf('if (', markerIdx)
  const block = src.slice(notifyIdx, markerIdx)
  assert.match(
    block,
    /interactivePromptsEnabled\(\)/,
    'the permission notification condition must require interactivePromptsEnabled()',
  )
  // Sandbox notifications are already gated by `newSandboxRequests.length > 0`,
  // which is only non-empty when the guard above queued something.
  assert.match(
    src,
    /newSandboxRequests\.length\s*>\s*0[\s\S]*?sendNotification/,
    'sandbox notification must stay inside the non-empty-queue branch',
  )
})

// MCP elicitations are the same failure class: the server's request handler
// awaits a promise that only the REPL ElicitationDialog resolves. Unattended,
// the request must be cancelled in place after hooks had their chance.
test('MCP elicitation handler cancels in place when unattended', () => {
  const src = readFileSync(
    new URL('../../src/services/mcp/elicitationHandler.ts', import.meta.url),
    'utf8',
  )
  assert.match(
    src,
    /import\s*\{[^}]*interactivePromptsEnabled[^}]*\}\s*from\s*'[^']*interactivePrompts\.js'/,
    'elicitationHandler must import interactivePromptsEnabled',
  )
  const hookIdx = src.indexOf('const hookResponse = await runElicitationHooks(')
  const guardIdx = src.indexOf('if (!interactivePromptsEnabled())')
  const queueIdx = src.indexOf('elicitation: {')
  assert.ok(hookIdx >= 0, 'hooks must still run first')
  assert.ok(guardIdx >= 0, 'handler must guard on interactivePromptsEnabled')
  assert.ok(queueIdx >= 0, 'handler must still queue when prompts are enabled')
  assert.ok(
    hookIdx < guardIdx && guardIdx < queueIdx,
    `order must be hooks -> guard -> queue (hook@${hookIdx}, guard@${guardIdx}, queue@${queueIdx})`,
  )
  const guardBody = src.slice(guardIdx, queueIdx)
  assert.match(
    guardBody,
    /action:\s*'cancel'/,
    'unattended guard must cancel rather than wait for a dialog',
  )
})

// Error-driven URL elicitations (-32042) use a second queue writer in the MCP
// client; it needs the same guard so the retry promise cannot hang.
test('MCP URL elicitation retry cancels in place when unattended', () => {
  const src = readFileSync(
    new URL('../../src/services/mcp/client.ts', import.meta.url),
    'utf8',
  )
  assert.match(
    src,
    /import\s*\{[^}]*interactivePromptsEnabled[^}]*\}\s*from\s*'[^']*interactivePrompts\.js'/,
    'client.ts must import interactivePromptsEnabled',
  )
  const guardIdx = src.indexOf('else if (!interactivePromptsEnabled())')
  const queueIdx = src.indexOf('requestId: `error-elicit-')
  assert.ok(guardIdx >= 0, 'URL elicitation retry must guard on interactivePromptsEnabled')
  assert.ok(queueIdx >= 0, 'URL elicitation retry must still queue when prompts are enabled')
  assert.ok(
    guardIdx < queueIdx,
    `guard must run before queueing (guard@${guardIdx}, queue@${queueIdx})`,
  )
  const guardBody = src.slice(guardIdx, queueIdx)
  assert.match(
    guardBody,
    /userResult\s*=\s*\{\s*action:\s*'cancel'\s*\}/,
    'unattended guard must resolve the retry with a cancel result',
  )
})

// The REPL itself holds two local queues whose only drain is the UI. Both must
// refuse to park a request when nothing can answer it.
test('REPL refuses to enqueue local sandbox and hook-prompt dialogs when unattended', () => {
  const src = readFileSync(
    new URL('../../src/screens/REPL.tsx', import.meta.url),
    'utf8',
  )
  assert.match(
    src,
    /import\s*\{[^}]*interactivePromptsEnabled[^}]*\}\s*from\s*'[^']*interactivePrompts\.js'/,
    'REPL must import interactivePromptsEnabled',
  )

  const sandboxGuard = src.indexOf('Unattended: denying sandbox request')
  assert.ok(sandboxGuard >= 0, 'sandbox ask callback must deny in place when unattended')
  const firstSandboxQueue = src.indexOf('setSandboxPermissionRequestQueue(prev => [...prev, {')
  assert.ok(firstSandboxQueue >= 0, 'sandbox dialog queue must still exist for interactive runs')
  assert.ok(
    sandboxGuard < firstSandboxQueue,
    `sandbox guard must precede the queue write (guard@${sandboxGuard}, queue@${firstSandboxQueue})`,
  )

  const promptGuard = src.indexOf('Unattended: refusing hook prompt')
  assert.ok(promptGuard >= 0, 'requestPrompt must refuse in place when unattended')
  const promptQueueIdx = src.indexOf('setPromptQueue(prev => [...prev, {')
  assert.ok(promptQueueIdx >= 0, 'hook prompt queue must still exist for interactive runs')
  assert.ok(
    promptGuard < promptQueueIdx,
    `prompt guard must precede the queue write (guard@${promptGuard}, queue@${promptQueueIdx})`,
  )
})

// The it2 setup prompt in spawnMultiAgent renders through setToolJSX, which an
// unattended REPL still provides, and resolves only from its own dialog. It is
// advisory (detection only asks for it when tmux is already the fallback), so
// unattended runs must skip the dialog rather than await it forever.
test('spawnMultiAgent skips the iTerm2 setup dialog when unattended', () => {
  const src = readFileSync(
    new URL('../../src/tools/shared/spawnMultiAgent.ts', import.meta.url),
    'utf8',
  )
  assert.match(
    src,
    /import\s*\{[^}]*interactivePromptsEnabled[^}]*\}\s*from\s*'[^']*interactivePrompts\.js'/,
    'spawnMultiAgent must import interactivePromptsEnabled',
  )
  const guardIdx = src.indexOf('detectionResult.needsIt2Setup &&')
  const promptIdx = src.indexOf('React.createElement(It2SetupPrompt')
  assert.ok(guardIdx >= 0, 'it2 setup branch must gate on interactive prompts')
  assert.ok(promptIdx >= 0, 'it2 setup dialog must still render for interactive runs')
  const guardBlock = src.slice(guardIdx, promptIdx)
  assert.match(
    guardBlock,
    /interactivePromptsEnabled\(\)/,
    'it2 setup branch must consult interactivePromptsEnabled',
  )
  assert.ok(
    guardIdx < promptIdx,
    `guard must precede the dialog render (guard@${guardIdx}, render@${promptIdx})`,
  )
})

// The bridge's first-run Remote Control consent uses readline.question, whose
// promise is only settled by an answer or a line on stdin: on closed stdin it
// stays pending after the interface emits 'close' (verified empirically). An
// unattended `future-code bridge` launch would therefore park forever, so the
// consent block must refuse with the exact prerequisite unless stdin is a TTY.
test('bridgeMain refuses first-run consent instead of parking on readline', () => {
  const src = readFileSync(
    new URL('../../src/bridge/bridgeMain.ts', import.meta.url),
    'utf8',
  )
  const promptIdx = src.indexOf("rl.question('Enable Remote Control? (y/n) '")
  assert.ok(promptIdx >= 0, 'bridge consent prompt must still exist for real terminals')
  const guardIdx = src.indexOf('!getGlobalConfig().remoteDialogSeen && !process.stdin.isTTY')
  assert.ok(guardIdx >= 0, 'first-run consent must be guarded on stdin being a TTY')
  assert.ok(
    guardIdx < promptIdx,
    `consent guard must precede the readline prompt (guard@${guardIdx}, prompt@${promptIdx})`,
  )
  const guardBlock = src.slice(guardIdx, promptIdx)
  assert.match(
    guardBlock,
    /!process\.stdin\.isTTY/,
    'consent guard must check process.stdin.isTTY',
  )
  assert.match(
    guardBlock,
    /requires one-time interactive consent/,
    'unattended consent failure must name the exact prerequisite',
  )
  assert.match(
    guardBlock,
    /process\.exit\(1\)/,
    'unattended consent failure must terminate instead of awaiting an answer',
  )
})
