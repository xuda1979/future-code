import test from 'node:test';
import assert from 'node:assert/strict';
import { GoalFailureEvidence } from '../../src/query/goalFailureEvidence.ts';
const goal = { state: 'ACTIVE', goal: 'Continue the requested experiment', revision: 1, activeSteering: [] as string[] };
const call = (id: string, name = 'Bash') => ({ id, name });
const receipt = (id: string, error = true, extra = {}, content = 'connect ECONNREFUSED 127.0.0.1:8080') => ({ type: 'user', ...extra, message: { content: [
  { type: 'tool_result', tool_use_id: id, is_error: error, content },
] } });

test('only uniquely paired current failed tool receipts can authenticate a model blocker', () => {
  const evidence = new GoalFailureEvidence();
  evidence.record(goal, [call('failed'), call('success')], [receipt('failed'), receipt('success', false), receipt('unpaired')]);
  assert.deepEqual(evidence.forGoal(goal), [{ id: 'failed', kind: 'network' }]);
  const view = evidence.forGoal(goal); view[0]!.id = 'forged';
  assert.deepEqual(evidence.forGoal(goal), [{ id: 'failed', kind: 'network' }]);
});

test('an ordinary failed test, permission check or work slot is not a failed infrastructure probe', () => {
  const evidence = new GoalFailureEvidence();
  evidence.record(goal, [call('test'), call('denied'), call('disk'), call('api')], [
    receipt('test', true, {}, 'AssertionError: expected output to match\nExit code 1'),
    receipt('denied', true, {}, 'Unattended execution cannot obtain interactive approval for Bash.'),
    receipt('disk', true, {}, 'write: No space left on device'),
    receipt('api', true, {}, 'Inference API returned HTTP 503'),
  ]);
  assert.deepEqual(evidence.forGoal(goal), [{ id: 'disk', kind: 'hardware' }, { id: 'api', kind: 'provider' }]);
});

test('questions, child messages, duplicate ids/results and prose are not external failure evidence', () => {
  const evidence = new GoalFailureEvidence();
  evidence.record(goal, [call('q', 'AskUserQuestion'), call('p', 'EnterPlanMode'), call('child'),
    call('duplicate-call'), call('duplicate-call'), call('duplicate-result')],
  [receipt('q'), receipt('p'), receipt('child', true, { origin: 'worker' }), receipt('duplicate-call'),
    receipt('duplicate-result'), receipt('duplicate-result'), { type: 'assistant', message: { content: 'credentials denied' } }]);
  assert.deepEqual(evidence.forGoal(goal), []);
});

test('objective/revision/steering changes and explicit stops retire old failure provenance', () => {
  for (const changed of [{ ...goal, goal: 'Another goal' }, { ...goal, revision: 2 },
    { ...goal, activeSteering: ['Changed instruction'] }, { ...goal, state: 'PAUSED' }, null]) {
    const evidence = new GoalFailureEvidence();
    evidence.record(goal, [call('old')], [receipt('old')]);
    assert.deepEqual(evidence.forGoal(changed), []);
    assert.deepEqual(evidence.forGoal(goal), []);
  }
});

test('receipt history is bounded and a new runtime cannot inherit unverifiable failures', () => {
  const evidence = new GoalFailureEvidence();
  for (let i = 0; i < 40; i++) evidence.record(goal, [call(`failure-${i}`)], [receipt(`failure-${i}`)]);
  assert.equal(evidence.forGoal(goal).length, 32);
  assert.equal(evidence.forGoal(goal)[0]?.id, 'failure-8');
  assert.deepEqual(new GoalFailureEvidence().forGoal(goal), []);
});

test('verification receipts require a current finished tool result outside goal bookkeeping', () => {
  const evidence = new GoalFailureEvidence();
  const bash = (id: string, command: string) => ({ id, name: 'Bash', input: { command } });
  const success = (id: string) => receipt(id, false, {}, '(Bash completed with no output)');
  evidence.record(goal, [bash('absent', 'test -f missing.txt'), bash('report', 'printf completed > .future-code/goals/session/goal.md'),
    bash('echo', 'echo "Verified"'), bash('background', 'node --test suite.js'), bash('verified', 'test -f artifact.txt')], [
    receipt('absent', true, {}, 'Exit code 1'), success('report'), success('echo'),
    receipt('background', false, { toolUseResult: { backgroundTaskId: 'active-job' } }, 'Task started'),
    receipt('verified', false, { toolUseResult: { backgroundTaskId: undefined, interrupted: false } }, ''),
  ]);
  assert.deepEqual(evidence.verificationForGoal(goal), ['verified']);
  evidence.record(goal, [{ id: 'edit', name: 'Edit', input: { file_path: 'artifact.txt' } }], [success('edit')]);
  assert.deepEqual(evidence.verificationForGoal(goal), [], 'editing the outcome needs a fresh check');
  evidence.record(goal, [bash('rechecked', 'test -f artifact.txt')], [success('rechecked')]);
  assert.deepEqual(evidence.verificationForGoal({ ...goal, revision: 2 }), []);
});

test('a successful retry retires an old infrastructure failure for the same operation', () => {
  const evidence = new GoalFailureEvidence();
  const probe = (id: string, command = 'curl https://fixture.invalid/status') => ({ id, name: 'Bash', input: { command } });
  evidence.record(goal, [probe('failed')], [receipt('failed')]);
  evidence.record(goal, [probe('other', 'git status')], [receipt('other', false)]);
  assert.deepEqual(evidence.forGoal(goal), [{ id: 'failed', kind: 'network' }]);
  evidence.record(goal, [probe('restored')], [receipt('restored', false)]);
  assert.deepEqual(evidence.forGoal(goal), []);
});
