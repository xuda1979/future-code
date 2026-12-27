// Regression gate for no-cache microcompact: external builds get no
// microcompaction today (cached MC is ant-gated, time-based MC defaults
// off), so old tool results recur in the billed window on providers that
// report no cached prompt share. The trigger must require proof of "no
// cache signal" in the last assistant usage so real-cache deployments are
// never harmed, and clearing must be idempotent and keep working context.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  NO_CACHE_MC_DEFAULTS,
  TOOL_USE_DISTILLED_KEY,
  clearOldToolResultsForNoCache,
  distillToolUseInput,
  evaluateNoCacheTrigger,
  hasNoCacheSignal,
  resolveNoCacheMCConfig,
} from '../../src/services/compact/noCacheMicrocompact.ts'

function userMessage(toolResults: Array<{ id: string; text: string }>) {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: toolResults.map(r => ({
        type: 'tool_result',
        tool_use_id: r.id,
        content: r.text,
      })),
    },
  }
}

function calculateTokens(block: unknown): number {
  const content = (block as { content?: unknown }).content
  return typeof content === 'string' ? Math.ceil(content.length / 4) : 0
}

test('resolveNoCacheMCConfig: defaults, disable flag, and clamping', () => {
  const defaults = resolveNoCacheMCConfig({})
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.triggerTokens, NO_CACHE_MC_DEFAULTS.triggerTokens)
  assert.equal(defaults.keepRecent, NO_CACHE_MC_DEFAULTS.keepRecent)

  const disabled = resolveNoCacheMCConfig({
    FUTURE_CODE_DISABLE_NO_CACHE_MC: '1',
  })
  assert.equal(disabled.enabled, false)

  // Clamped to sane ranges, falls back on garbage.
  assert.equal(
    resolveNoCacheMCConfig({ FUTURE_CODE_NO_CACHE_MC_TRIGGER_TOKENS: '1000' })
      .triggerTokens,
    50_000,
  )
  assert.equal(
    resolveNoCacheMCConfig({
      FUTURE_CODE_NO_CACHE_MC_TRIGGER_TOKENS: '999999999',
    }).triggerTokens,
    500_000,
  )
  assert.equal(
    resolveNoCacheMCConfig({ FUTURE_CODE_NO_CACHE_MC_KEEP_RECENT: '0' })
      .keepRecent,
    1,
  )
  assert.equal(
    resolveNoCacheMCConfig({ FUTURE_CODE_NO_CACHE_MC_KEEP_RECENT: 'abc' })
      .keepRecent,
    NO_CACHE_MC_DEFAULTS.keepRecent,
  )
})

test('hasNoCacheSignal: real input anchor with no cached share', () => {
  // No cache fields at all (bridge omits them when provider reports none).
  assert.equal(hasNoCacheSignal({ input_tokens: 88_000, output_tokens: 512 }), true)
  // Explicit zero cache fields count as no signal.
  assert.equal(
    hasNoCacheSignal({
      input_tokens: 88_000,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    }),
    true,
  )
  // Any positive cached share means a real cache exists — not this path.
  assert.equal(
    hasNoCacheSignal({ input_tokens: 400, cache_read_input_tokens: 87_600 }),
    false,
  )
  assert.equal(
    hasNoCacheSignal({
      input_tokens: 88_000,
      cache_creation_input_tokens: 5_000,
    }),
    false,
  )
  // No real input anchor (estimate shape / garbage) → refuse to fire.
  assert.equal(hasNoCacheSignal(undefined), false)
  assert.equal(hasNoCacheSignal({}), false)
  assert.equal(hasNoCacheSignal({ input_tokens: 0 }), false)
  assert.equal(hasNoCacheSignal('nope'), false)
})

test('evaluateNoCacheTrigger: requires enabled + threshold + no-cache usage', () => {
  const config = resolveNoCacheMCConfig({})
  const noCacheUsage = { input_tokens: 120_000, output_tokens: 100 }
  const cacheUsage = { input_tokens: 2_000, cache_read_input_tokens: 118_000 }

  // Fires: over threshold, no cache signal.
  assert.equal(
    evaluateNoCacheTrigger({
      estimatedTokens: 150_000,
      usage: noCacheUsage,
      config,
    }),
    true,
  )
  // Under threshold → no fire even without cache.
  assert.equal(
    evaluateNoCacheTrigger({ estimatedTokens: 90_000, usage: noCacheUsage, config }),
    false,
  )
  // Cache present → never fires (real-cache deployment stays dormant).
  assert.equal(
    evaluateNoCacheTrigger({ estimatedTokens: 150_000, usage: cacheUsage, config }),
    false,
  )
  // Disabled config → never fires.
  assert.equal(
    evaluateNoCacheTrigger({
      estimatedTokens: 150_000,
      usage: noCacheUsage,
      config: { ...config, enabled: false },
    }),
    false,
  )
  // Usage with no anchor → never fires.
  assert.equal(
    evaluateNoCacheTrigger({ estimatedTokens: 150_000, usage: {}, config }),
    false,
  )
})

test('evaluateNoCacheTrigger: billed input drives threshold past fixed-tax race', () => {
  const config = resolveNoCacheMCConfig({})
  const noCacheUsage = { input_tokens: 120_000, output_tokens: 100 }
  const cacheUsage = { input_tokens: 2_000, cache_read_input_tokens: 118_000 }

  // Fires on the billed measure alone: messages-only estimate undershoots
  // because it excludes the system+tools fixed tax (observed autocompact
  // boundary ~134K billed while the estimate stayed near the trigger).
  assert.equal(
    evaluateNoCacheTrigger({
      estimatedTokens: 60_000,
      billedInputTokens: 120_000,
      usage: noCacheUsage,
      config,
    }),
    true,
  )
  // Both measures under threshold → no fire.
  assert.equal(
    evaluateNoCacheTrigger({
      estimatedTokens: 60_000,
      billedInputTokens: 90_000,
      usage: noCacheUsage,
      config,
    }),
    false,
  )
  // Billed measure never overrides the usage gate: cache present → dormant.
  assert.equal(
    evaluateNoCacheTrigger({
      estimatedTokens: 60_000,
      billedInputTokens: 150_000,
      usage: cacheUsage,
      config,
    }),
    false,
  )
  // Undefined billed measure falls back to the estimate alone.
  assert.equal(
    evaluateNoCacheTrigger({
      estimatedTokens: 150_000,
      billedInputTokens: undefined,
      usage: noCacheUsage,
      config,
    }),
    true,
  )
})

test('only estimate the transcript when the estimate can change the decision', () => {
  const config = resolveNoCacheMCConfig({})
  let scans = 0
  const input = {
    config,
    usage: { input_tokens: 80_000 },
    billedInputTokens: 80_000,
    estimatedTokens: () => { scans++; return 110_000 },
  }
  assert.equal(evaluateNoCacheTrigger({ ...input, config: { ...config, enabled: false } }), false)
  assert.equal(evaluateNoCacheTrigger({ ...input, usage: undefined }), false)
  assert.equal(evaluateNoCacheTrigger({
    ...input, usage: { ...input.usage, cache_read_input_tokens: 1000 },
  }), false)
  assert.equal(evaluateNoCacheTrigger({
    ...input, usage: { ...input.usage, cache_creation_input_tokens: 1000 },
  }), false)
  assert.equal(evaluateNoCacheTrigger({ ...input, billedInputTokens: config.triggerTokens }), true)
  assert.equal(scans, 0)
  assert.equal(evaluateNoCacheTrigger(input), true)
  assert.equal(scans, 1)
  assert.equal(evaluateNoCacheTrigger({ ...input, estimatedTokens: () => 20_000 }), false)
})

test('clearOldToolResultsForNoCache: clears all but last N, idempotent', () => {
  const ids = ['t1', 't2', 't3', 't4', 't5', 't6', 't7']
  const big = 'x'.repeat(40_000)
  const messages = [
    userMessage([{ id: 't1', text: big }]),
    { type: 'assistant', message: { role: 'assistant', content: [] } },
    userMessage([{ id: 't2', text: big }, { id: 't3', text: big }]),
    userMessage([{ id: 't4', text: big }]),
    userMessage([{ id: 't5', text: 'small' }, { id: 't6', text: big }]),
    userMessage([{ id: 't7', text: big }]),
    // All seven results have already reached a later model response.
    { type: 'assistant', message: { id: 'next', content: [{ type: 'text', text: 'done' }] } },
  ]
  const stub = '[Old tool result content cleared]'

  const outcome = clearOldToolResultsForNoCache({
    messages,
    compactableToolIds: ids,
    keepRecent: 2,
    stubMarker: stub,
    calculateTokens,
  })
  assert.ok(outcome)
  // t1..t4 big + t5 small all cleared (everything not kept, matching
  // time-based MC semantics — the stub is inline, no reference cost);
  // t6, t7 kept as working context.
  assert.equal(outcome.keptCount, 2)
  const getContent = (msgs: unknown[], id: string): unknown => {
    for (const m of msgs as Array<Record<string, any>>) {
      for (const b of m.message?.content ?? []) {
        if (b.type === 'tool_result' && b.tool_use_id === id) return b.content
      }
    }
    return undefined
  }
  assert.equal(getContent(outcome.messages, 't1'), stub)
  assert.equal(getContent(outcome.messages, 't2'), stub)
  assert.equal(getContent(outcome.messages, 't3'), stub)
  assert.equal(getContent(outcome.messages, 't4'), stub)
  assert.equal(getContent(outcome.messages, 't5'), stub)
  assert.notEqual(getContent(outcome.messages, 't6'), stub)
  assert.notEqual(getContent(outcome.messages, 't7'), stub)
  // 4 big blocks (10K tok each) + the small one (2 tok) saved.
  assert.equal(outcome.tokensSaved, 4 * 10_000 + 2)
  assert.equal(outcome.clearedCount, 5)

  // Idempotent: second run with stubs in place saves nothing → null.
  const second = clearOldToolResultsForNoCache({
    messages: outcome.messages,
    compactableToolIds: ids,
    keepRecent: 2,
    stubMarker: stub,
    calculateTokens,
  })
  assert.equal(second, null)
})

test('clearOldToolResultsForNoCache: no-op when within keepRecent', () => {
  const messages = [userMessage([{ id: 't1', text: 'x'.repeat(1000) }])]
  assert.equal(
    clearOldToolResultsForNoCache({
      messages,
      compactableToolIds: ['t1', 't2'],
      keepRecent: 5,
      stubMarker: '[Old tool result content cleared]',
      calculateTokens,
    }),
    null,
  )
  assert.equal(
    clearOldToolResultsForNoCache({
      messages,
      compactableToolIds: ['t1'],
      keepRecent: 1,
      stubMarker: '[Old tool result content cleared]',
      calculateTokens,
    }),
    null,
  )
})

test('distillToolUseInput: preview keeps small inputs, labels large ones', () => {
  const small = { command: 'ls -la' }
  assert.equal(distillToolUseInput(small, 200), small)
  const big = { file_path: '/x', content: 'y'.repeat(5_000) }
  const distilled = distillToolUseInput(big, 200) as Record<string, unknown>
  assert.notEqual(distilled, big)
  assert.equal(typeof distilled[TOOL_USE_DISTILLED_KEY], 'string')
  assert.ok(
    (distilled[TOOL_USE_DISTILLED_KEY] as string).endsWith(
      `${JSON.stringify(big).length} chars removed)`,
    ),
  )
})

test('clearOldToolResultsForNoCache: distills paired old tool_use inputs', () => {
  const ids = ['t1', 't2', 't3', 't4']
  const bigInput = { command: 'cat', args: 'z'.repeat(4_000) }
  const messages: unknown[] = [
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 't1', name: 'Bash', input: bigInput },
          { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'ls' } },
        ],
      },
    },
    userMessage([
      { id: 't1', text: 'out1' },
      { id: 't2', text: 'out2' },
    ]),
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't3', name: 'Read', input: { path: '/a' } }],
      },
    },
    userMessage([{ id: 't3', text: 'out3' }]),
    userMessage([{ id: 't4', text: 'out4' }]),
    // Exercise historical eviction after the model has seen these results.
    { type: 'assistant', message: { id: 'next', content: [{ type: 'text', text: 'done' }] } },
  ]
  const calcInput = (raw: unknown) =>
    Math.ceil((typeof raw === 'string' ? raw : JSON.stringify(raw) ?? '').length / 4)

  const outcome = clearOldToolResultsForNoCache({
    messages,
    compactableToolIds: ids,
    keepRecent: 1,
    stubMarker: '[Old tool result content cleared]',
    calculateTokens,
    toolUsePreviewChars: 200,
    calculateInputTokens: calcInput,
  })
  assert.ok(outcome)
  // t1 big input distilled; t2 small input untouched; t3 kept id kept.
  const asst = (outcome.messages[0] as any).message.content
  const t1Block = asst.find((b: any) => b.type === 'tool_use' && b.id === 't1')
  const t2Block = asst.find((b: any) => b.type === 'tool_use' && b.id === 't2')
  assert.ok(t1Block.input[TOOL_USE_DISTILLED_KEY])
  assert.deepEqual(t2Block.input, { command: 'ls' })
  // Result blocks cleared for t1..t3; t4 (kept id) lives in messages[4].
  assert.equal(
    (outcome.messages[1] as any).message.content[0].content,
    '[Old tool result content cleared]',
  )
  assert.equal(
    (outcome.messages[4] as any).message.content[0].content,
    'out4',
  )
  assert.equal(outcome.clearedCount, 4) // 3 results + 1 distilled input

  // Idempotent: second run saves nothing → null.
  const second = clearOldToolResultsForNoCache({
    messages: outcome.messages,
    compactableToolIds: ids,
    keepRecent: 1,
    stubMarker: '[Old tool result content cleared]',
    calculateTokens,
    toolUsePreviewChars: 200,
    calculateInputTokens: calcInput,
  })
  assert.equal(second, null)
})

const cleared = '[Old tool result content cleared]'

function readBatch(responseId: string | undefined, ids: string[]) {
  return {
    type: 'assistant',
    message: {
      id: responseId,
      usage: { input_tokens: 105_000, output_tokens: 300 },
      content: ids.map(id => ({
        type: 'tool_use', name: 'Read', id,
        input: { file_path: id + 'x'.repeat(300) },
      })),
    },
  }
}

function compactBatch(messages: unknown[], ids: string[], keepRecent = 1) {
  return clearOldToolResultsForNoCache({
    messages,
    compactableToolIds: ids,
    keepRecent,
    stubMarker: cleared,
    calculateTokens,
    calculateInputTokens: raw => Math.ceil(String(raw).length / 4),
  })
}

test('a fresh parallel batch larger than the configured tail reaches the model intact', () => {
  const ids = Array.from({ length: 7 }, (_, i) => 'parallel' + i)
  const batch = readBatch('current', ids)
  const messages = [
    batch,
    userMessage(ids.map(id => ({ id, text: 'first observation ' + id }))),
    { type: 'attachment' },
    { type: 'user', message: { content: 'Follow-up question' } },
  ]
  const before = structuredClone(messages)
  assert.equal(compactBatch(messages, ids, NO_CACHE_MC_DEFAULTS.keepRecent), null)
  assert.deepEqual(messages, before)

  // Once a different response has seen the results, normal eviction resumes.
  const next = { type: 'assistant', message: { id: 'next', content: [{ type: 'text', text: 'done' }] } }
  const outcome = compactBatch([...messages, next], ids, NO_CACHE_MC_DEFAULTS.keepRecent)
  assert.ok(outcome)
  assert.equal(outcome.keptCount, 5)
  assert.equal(outcome.clearedCount, 4) // two paired inputs and results
  assert.deepEqual(messages, before)
})

test('interleaved siblings keep fresh results and inputs while older calls are cleared', () => {
  const messages = [
    readBatch('old', ['a']),
    userMessage([{ id: 'a', text: 'old result' }]),
    readBatch('current', ['b']),
    userMessage([{ id: 'b', text: 'fresh B' }]),
    { type: 'system' },
    readBatch('current', ['c']),
    userMessage([{ id: 'c', text: 'fresh C' }]),
    { type: 'assistant', message: { id: 'error', model: '<synthetic>', content: [] } },
  ]
  const before = structuredClone(messages)
  const outcome = compactBatch(messages, ['a', 'b', 'c'])
  assert.ok(outcome)
  assert.equal(outcome.keptCount, 2)
  assert.equal(outcome.clearedCount, 2)
  assert.deepEqual(outcome.messages[1], userMessage([{ id: 'a', text: cleared }]))
  assert.deepEqual(outcome.messages.slice(2), before.slice(2))
  assert.deepEqual(messages, before)
  assert.equal(compactBatch(outcome.messages, ['a', 'b', 'c']), null)
})

test('missing response IDs protect pending results without merging unrelated older turns', () => {
  const messages = [
    readBatch(undefined, ['a']),
    userMessage([{ id: 'a', text: 'old result' }]),
    readBatch(undefined, ['b']),
    readBatch(undefined, ['c']),
    userMessage([{ id: 'c', text: 'fresh C' }, { id: 'b', text: 'fresh B' }]),
  ]
  const outcome = compactBatch(messages, ['a', 'b', 'c'])
  assert.ok(outcome)
  assert.equal(outcome.keptCount, 2)
  assert.equal(outcome.clearedCount, 2)
  assert.deepEqual(outcome.messages.slice(2), messages.slice(2))
})
