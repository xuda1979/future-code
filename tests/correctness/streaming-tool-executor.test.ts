import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register, stripTypeScriptTypes } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
register('./streaming-tool-executor-loader.mjs', import.meta.url);
const { StreamingToolExecutor } = await import('../../src/services/tools/StreamingToolExecutor.ts');

const result = (id: string, content = 'actual evidence') => ({ message: { type: 'user', message: { content: [
  { type: 'tool_result', tool_use_id: id, content },
] } } });
function fixture(run: (...args: any[]) => AsyncGenerator<any>) {
  (globalThis as any).__futureStreamingToolTest = run;
  let inProgress = new Set<string>();
  const tools = ['Read', 'Write', 'Bash'].map(name => ({ name,
    inputSchema: { safeParse: (data: unknown) => ({ success: true, data }) },
    isConcurrencySafe: (input: any) => name === 'Read' || (name === 'Bash' && input.readOnly === true),
    interruptBehavior: () => 'cancel',
  }));
  const context = { abortController: new AbortController(), options: { tools, mcpClients: [] },
    setInProgressToolUseIDs: (update: (value: Set<string>) => Set<string>) => { inProgress = update(inProgress); },
    setHasInterruptibleToolInProgress: () => {}, marker: 'original' };
  const executor = new StreamingToolExecutor(tools as any, (() => {}) as any, context as any);
  const add = (id: string, name = 'Read', input = {}) => executor.addTool({ id, name, input } as any,
    { uuid: `assistant-${id}`, message: { id: `response-${id}` } } as any);
  const drain = async () => {
    const updates = [];
    for await (const update of executor.getRemainingResults()) updates.push(update);
    return updates.flatMap(update => update.message?.type === 'user' && Array.isArray(update.message.message.content)
      ? update.message.message.content.filter((block: any) => block.type === 'tool_result') : []);
  };
  return { executor, add, drain, context, inProgress: () => [...inProgress] };
}

// Run both production drains and the query's stop decision against the real
// executor. Only the surrounding model, telemetry and API formatting are absent.
const query = readFileSync(new URL('../../src/query.ts', import.meta.url), 'utf8');
function between(start: string, end: string) {
  const from = query.indexOf(start);
  const to = query.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `missing query region ${start}`);
  return query.slice(from + start.length, to);
}
const drainTurn = new Function(stripTypeScriptTypes(`
  async function* drain(streamingToolExecutor, toolUseContext) {
    const queryTracking = { depth: 3 }, queryChainIdForAnalytics = 'test';
    toolUseContext.queryTracking = queryTracking;
    const normalizeMessagesForAPI = messages => messages;
    const activity = () => {}, logEvent = () => {}, queryCheckpoint = () => {};
    ${between('    const assistantMessages: AssistantMessage[] = []', "    queryCheckpoint('query_setup_start')")}
    ${between("activity({ kind: 'phase', phase: 'model-tools' })\n              }\n            }",
        "\n          }\n          queryCheckpoint('query_api_streaming_end')")}
    yield { type: 'test_boundary' };
    ${between("      return { reason: 'completed' }\n    }\n\n", "    queryCheckpoint('query_tool_execution_end')")}
    ${between('// If a hook indicated to prevent continuation, stop here', '// Only completed successful tool results')}
    return { reason: 'next_turn', marker: updatedToolUseContext.marker, depth: updatedToolUseContext.queryTracking.depth,
      results: toolResults.length };
  }
`, { mode: 'strip' }) + '\nreturn drain;')();

for (const early of [false, true]) {
  for (const stop of [true, false]) {
    test(`${early ? 'early' : 'late'} tool drain ${stop ? 'honors hook stop' : 'retains the updated context'} exactly once`, async () => {
      const f = fixture(async function* (call) {
        yield { ...result(call.id), contextModifier: {
          modifyContext: (ctx: any) => ({ ...ctx, marker: 'modified' }),
        } };
        if (stop) yield { message: { type: 'attachment', attachment: { type: 'hook_stopped_continuation' } } };
      });
      f.add('effect', 'Write');
      if (early) await new Promise(resolve => setImmediate(resolve));
      const turn = drainTurn(f.executor, f.context);
      const emitted = [];
      let item = await turn.next();
      while (!item.done) {
        emitted.push(item.value.type);
        item = await turn.next();
      }
      const messages = stop ? ['user', 'attachment'] : ['user'];
      assert.deepEqual(emitted, early ? [...messages, 'test_boundary'] : ['test_boundary', ...messages]);
      assert.deepEqual(item.value, stop ? { reason: 'hook_stopped' } :
        { reason: 'next_turn', marker: 'modified', depth: 3, results: 1 });
      assert.deepEqual(f.inProgress(), []);
    });
  }
}

test('a throwing tool stream becomes one paired error and later work completes', { timeout: 2000 }, async () => {
  const f = fixture(async function* (call) {
    if (call.id === 'broken') throw new Error('plugin stream exploded');
    yield result(call.id);
  });
  f.add('broken'); f.add('next');
  const blocks = await f.drain();
  assert.deepEqual(blocks.map((block: any) => block.tool_use_id), ['broken', 'next']);
  assert.equal(blocks[0]!.is_error, true);
  assert.match(String(blocks[0]!.content), /plugin stream exploded.*effects may already exist/s);
  assert.deepEqual(f.inProgress(), []);
  assert.equal(f.context.abortController.signal.aborted, false);
});

test('post-result context failure preserves actual evidence and never fabricates success', { timeout: 2000 }, async () => {
  const f = fixture(async function* (call) {
    yield { ...result(call.id, 'measured output that must survive'), contextModifier: {
      modifyContext: () => { throw new Error('context update failed'); },
    } };
  });
  f.add('change', 'Write');
  const blocks = await f.drain();
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]!.is_error, true);
  assert.match(String(blocks[0]!.content), /measured output that must survive/);
  assert.match(String(blocks[0]!.content), /context update failed/);
  assert.deepEqual(f.inProgress(), []);
});

test('an empty stream cannot silently lose an admitted call result', { timeout: 2000 }, async () => {
  const f = fixture(async function* () {});
  f.add('empty');
  const blocks = await f.drain();
  assert.equal(blocks.length, 1); assert.equal(blocks[0]!.is_error, true);
  assert.match(String(blocks[0]!.content), /ended without a result/);
});

test('an exception in failure reporting wakes the collector and remains a failure', { timeout: 2000 }, async () => {
  const f = fixture(async function* () {
    throw { [Symbol.toPrimitive]() { throw new Error('diagnostic conversion failed'); } };
  });
  f.add('broken-report');
  await assert.rejects(f.drain(), /diagnostic conversion failed/);
});

test('parallel reads overlap and a write remains an ordering barrier', { timeout: 2000 }, async () => {
  const started: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = fixture(async function* (call) {
    started.push(call.id);
    if (call.id === 'read-a' || call.id === 'read-b') await gate;
    yield result(call.id);
  });
  f.add('read-a'); f.add('read-b'); f.add('write', 'Write'); f.add('read-c');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['read-a', 'read-b']);
  release(); await f.drain();
  assert.deepEqual(started, ['read-a', 'read-b', 'write', 'read-c']);
});

test('context modifiers finish before the next exclusive tool starts', { timeout: 2000 }, async () => {
  const observed: string[] = [];
  const f = fixture(async function* (call, _message, _permission, context) {
    observed.push(context.marker);
    yield { ...result(call.id), ...(call.id === 'first' ? { contextModifier: {
      modifyContext: (previous: any) => ({ ...previous, marker: 'updated' }),
    } } : {}) };
  });
  f.add('first', 'Write'); f.add('second', 'Write');
  await f.drain(); assert.deepEqual(observed, ['original', 'updated']);
});

test('discard rejects admitted effects while collection executes them exactly once', { timeout: 2000 }, async () => {
  let executions = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = fixture(async function* (call) { executions++; await gate; yield result(call.id); });
  f.add('effect', 'Write');
  assert.throws(() => f.executor.discard(), /collect their actual results/);
  release(); const blocks = await f.drain();
  assert.equal(executions, 1); assert.equal(blocks.length, 1);
});

test('discard before admission is safe and never starts later stale work', { timeout: 2000 }, async () => {
  let executions = 0;
  const f = fixture(async function* (call) { executions++; yield result(call.id); });
  f.executor.discard(); f.add('stale'); await f.drain();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(executions, 0);
});

test('a Bash framework failure cancels dependent siblings without cancelling the user goal', { timeout: 2000 }, async () => {
  const executed: string[] = [];
  const f = fixture(async function* (call) {
    executed.push(call.id);
    if (call.id === 'bash') throw new Error('shell result transport failed');
    yield result(call.id);
  });
  f.add('bash', 'Bash'); f.add('dependent', 'Write');
  const blocks = await f.drain();
  assert.deepEqual(executed, ['bash']); assert.equal(blocks.length, 2);
  assert.ok(blocks.every((block: any) => block.is_error));
  assert.equal(f.context.abortController.signal.aborted, false); assert.deepEqual(f.inProgress(), []);
});

test('a returned read-only Bash error preserves useful independent read receipts', { timeout: 2000 }, async () => {
  const executed: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = fixture(async function* (call) {
    executed.push(call.id);
    if (call.id === 'optional-config') {
      const update = result(call.id, 'cat: optional.json: No such file or directory');
      (update.message.message.content[0] as any).is_error = true;
      yield update;
    } else {
      await gate;
      yield result(call.id, `actual-${call.id}`);
    }
  });
  f.add('optional-config', 'Bash', { readOnly: true });
  f.add('implementation', 'Bash', { readOnly: true });
  await new Promise(resolve => setImmediate(resolve));
  // Calls that arrive later in the same consecutive safe batch stay useful too.
  f.add('tests');
  release();
  const blocks = await f.drain();
  assert.deepEqual(executed, ['optional-config', 'implementation', 'tests']);
  const byId = new Map(blocks.map((block: any) => [block.tool_use_id, block]));
  assert.equal(byId.get('optional-config')!.is_error, true);
  assert.match(String(byId.get('optional-config')!.content), /No such file or directory/);
  for (const id of ['implementation', 'tests']) {
    assert.equal(byId.get(id)!.is_error, undefined);
    assert.equal(byId.get(id)!.content, `actual-${id}`);
  }
  assert.equal(blocks.length, 3);
  assert.equal(f.context.abortController.signal.aborted, false);
  assert.deepEqual(f.inProgress(), []);
});

test('a failed read-only Bash batch drains reads then suppresses the dependent mutation and suffix', { timeout: 2000 }, async () => {
  const executed: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = fixture(async function* (call) {
    executed.push(call.id);
    if (call.id === 'missing') {
      const update = result(call.id, 'required input is missing');
      (update.message.message.content[0] as any).is_error = true;
      yield update;
    } else {
      if (call.id === 'independent') await gate;
      yield result(call.id, `actual-${call.id}`);
    }
  });
  f.add('missing', 'Bash', { readOnly: true });
  f.add('independent');
  f.add('dependent-mutation', 'Write');
  f.add('after-mutation');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(executed, ['missing', 'independent']);
  release();
  const blocks = await f.drain();
  assert.deepEqual(executed, ['missing', 'independent']);
  const byId = new Map(blocks.map((block: any) => [block.tool_use_id, block]));
  assert.equal(byId.get('independent')!.content, 'actual-independent');
  assert.equal(byId.get('independent')!.is_error, undefined);
  assert.equal(byId.get('missing')!.content, 'required input is missing');
  assert.equal(byId.get('missing')!.is_error, true);
  for (const id of ['dependent-mutation', 'after-mutation']) {
    assert.equal(byId.get(id)!.is_error, true);
    assert.match(String(byId.get(id)!.content), /Cancelled: parallel tool call Bash/);
  }
  assert.equal(blocks.length, 4);
  assert.equal(f.context.abortController.signal.aborted, false);
  assert.deepEqual(f.inProgress(), []);
});

test('a read-only Bash framework failure still cancels immediately and retains uncertainty', { timeout: 2000 }, async () => {
  const executed: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = fixture(async function* (call) {
    executed.push(call.id);
    if (call.id === 'broken-transport') throw new Error('shell result transport failed');
    await gate;
    yield result(call.id);
  });
  f.add('broken-transport', 'Bash', { readOnly: true });
  f.add('independent');
  await new Promise(resolve => setImmediate(resolve));
  release();
  const blocks = await f.drain();
  assert.deepEqual(executed, ['broken-transport', 'independent']);
  assert.equal(blocks.length, 2);
  assert.ok(blocks.every((block: any) => block.is_error === true));
  assert.match(String(blocks[0]!.content), /effects may already exist/);
  assert.equal(f.context.abortController.signal.aborted, false);
  assert.deepEqual(f.inProgress(), []);
});

test('a throwing concurrency preflight cannot lose a call before normal tool validation', { timeout: 2000 }, async () => {
  const f = fixture(async function* (call) {
    const update = result(call.id, 'schema validation failed');
    (update.message.message.content[0] as any).is_error = true;
    yield update;
  });
  f.context.options.tools[0]!.inputSchema.safeParse = () => { throw new Error('schema predicate failed'); };
  assert.doesNotThrow(() => f.add('invalid'));
  const blocks = await f.drain();
  assert.equal(blocks.length, 1); assert.equal(blocks[0]!.tool_use_id, 'invalid');
  assert.equal(blocks[0]!.is_error, true); assert.deepEqual(f.inProgress(), []);
});

function probe(scenario: string) {
  const child = spawnSync(process.execPath, ['--experimental-strip-types',
    fileURLToPath(new URL('./fixtures/tool-collection-probe.mjs', import.meta.url)),
    fileURLToPath(new URL('../../', import.meta.url)), scenario], { encoding: 'utf8', timeout: 3000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

test('a completed unknown call behind an exclusive tool cannot starve completion or cancellation', () => {
  const p = probe('blocked');
  assert.deepEqual(p.started, ['write', 'after']);
  assert.deepEqual(p.receipts.map((r: any) => r.tool_use_id), ['write', 'missing', 'after']);
  assert.equal(p.receipts[1].is_error, true);
  assert.equal(p.effects, 1);
  assert.deepEqual(p.inProgress, []);
  assert.ok(p.heartbeat > 0, 'the event loop must run while an exclusive tool is pending');
});

test('operator cancellation still fires behind an exclusive result barrier without replaying effects', () => {
  const p = probe('cancel');
  assert.deepEqual(p.started, ['write']);
  assert.equal(p.aborted, true);
  assert.equal(p.effects, 1);
  assert.equal(p.receipts.length, 3);
  assert.ok(p.receipts.every((r: any) => r.is_error === true));
  assert.deepEqual(p.inProgress, []);
});

test('progress does not repeatedly subscribe to a long-running sibling completion promise', () => {
  const p = probe('progress');
  assert.equal(p.progressCount, 500);
  assert.equal(p.receipts.length, 2);
  assert.deepEqual(p.inProgress, []);
  assert.ok(p.subscriptions <= 1, `long-lived promise acquired ${p.subscriptions} observers`);
});

test('a large parallel safe batch admits and yields every call exactly once', { timeout: 3000 }, async () => {
  // Regression guard for the O(N²)→O(N) admission change: a big batch of
  // concurrency-safe calls (the run_job/cross-product pattern) must all
  // start and complete, with every admission decision matching the original
  // filter semantics.
  const started: string[] = [];
  const f = fixture(async function* (call) {
    started.push(call.id);
    yield result(call.id);
  });
  const N = 150;
  for (let i = 0; i < N; i++) f.add(`safe-${i}`, 'Read');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started.length, N, 'all parallel-safe calls admitted regardless of order');
  const blocks = await f.drain();
  assert.equal(blocks.length, N);
  assert.deepEqual(blocks.map((block: any) => block.tool_use_id),
    Array.from({ length: N }, (_, i) => `safe-${i}`));
  assert.ok(blocks.every((block: any) => block.is_error === undefined || block.is_error === false));
  assert.deepEqual(f.inProgress(), []);
});
