import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FalsificationLedger } from '../../src/query/falsificationLedger.ts'

const ACTIVE_GOAL = {
  goal: 'g1',
  revision: 1,
  activeSteering: [] as string[],
  state: 'ACTIVE',
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'fl-'))
}

function recordFailure(
  ledger: FalsificationLedger,
  id: string,
  input: unknown,
  content: unknown = 'Error: ENOENT: no such file',
): void {
  ledger.record(
    ACTIVE_GOAL,
    [{ id, name: 'Bash', input }],
    [{ tool_use_id: id, is_error: true, content }],
  )
}

test('intercepts identical failed Bash re-emission with failure and divergence instruction', () => {
  const dir = tempDir()
  try {
    const ledger = new FalsificationLedger(dir, 's1')
    ledger.setGoal(ACTIVE_GOAL)
    const args = { command: 'cargo build --release' }
    recordFailure(ledger, 't1', args)
    const msg = ledger.checkIntercept('Bash', args)
    assert.ok(msg !== null)
    assert.ok(msg.includes('Error: ENOENT: no such file'))
    assert.ok(msg.includes('Repeating it cannot succeed'))
    assert.ok(msg.includes('Recorded attempt: Bash:'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('does not intercept different args, non-Bash tools, or unrecorded failures', () => {
  const dir = tempDir()
  try {
    const ledger = new FalsificationLedger(dir, 's1')
    ledger.setGoal(ACTIVE_GOAL)
    const args = { command: 'make build' }
    recordFailure(ledger, 't1', args)
    assert.equal(ledger.checkIntercept('Bash', { command: 'make test' }), null)
    assert.equal(ledger.checkIntercept('Edit', args), null)
    assert.equal(ledger.checkIntercept('Bash', { command: 'never-recorded' }), null)
    // A failed Edit attempt never enters the ledger (Bash-only v1).
    ledger.record(
      ACTIVE_GOAL,
      [{ id: 't2', name: 'Edit', input: { file_path: '/x' } }],
      [{ tool_use_id: 't2', is_error: true, content: 'Error: no file' }],
    )
    assert.equal(ledger.checkIntercept('Edit', { file_path: '/x' }), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('legitimate retry after a mutating tool passes the epoch gate', () => {
  const dir = tempDir()
  try {
    const ledger = new FalsificationLedger(dir, 's1')
    ledger.setGoal(ACTIVE_GOAL)
    const args = { command: 'npm test' }
    recordFailure(ledger, 't1', args)
    assert.ok(ledger.checkIntercept('Bash', args) !== null)
    ledger.noteMutatingTool()
    assert.equal(ledger.checkIntercept('Bash', args), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('revision bump, non-ACTIVE goal, and different goal string void the ledger', () => {
  const dir = tempDir()
  try {
    const ledger = new FalsificationLedger(dir, 's1')
    ledger.setGoal(ACTIVE_GOAL)
    const args = { command: 'git status' }
    recordFailure(ledger, 't1', args)
    assert.ok(ledger.checkIntercept('Bash', args) !== null)
    ledger.setGoal({ ...ACTIVE_GOAL, revision: 2 })
    assert.equal(ledger.checkIntercept('Bash', args), null)
    ledger.setGoal(ACTIVE_GOAL)
    assert.ok(ledger.checkIntercept('Bash', args) !== null)
    ledger.setGoal({ ...ACTIVE_GOAL, state: 'COMPLETED' })
    assert.equal(ledger.checkIntercept('Bash', args), null)
    ledger.setGoal(ACTIVE_GOAL)
    assert.ok(ledger.checkIntercept('Bash', args) !== null)
    ledger.setGoal({ ...ACTIVE_GOAL, goal: 'g2' })
    assert.equal(ledger.checkIntercept('Bash', args), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('successes are never recorded and intercepted ids are never re-recorded', () => {
  const dir = tempDir()
  try {
    const ledger = new FalsificationLedger(dir, 's1')
    ledger.setGoal(ACTIVE_GOAL)
    const args = { command: 'ls -la' }
    ledger.record(
      ACTIVE_GOAL,
      [{ id: 't1', name: 'Bash', input: args }],
      [{ tool_use_id: 't1', is_error: false, content: 'ok' }],
    )
    assert.equal(ledger.checkIntercept('Bash', args), null)
    const argsX = { command: 'rm -rf /tmp/x' }
    ledger.markIntercepted('t2')
    ledger.record(
      ACTIVE_GOAL,
      [{ id: 't2', name: 'Bash', input: argsX }],
      [{ tool_use_id: 't2', is_error: true, content: 'Error: intercepted' }],
    )
    assert.equal(ledger.checkIntercept('Bash', argsX), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('synthetic cancellations and rejections never enter the ledger', () => {
  const dir = tempDir()
  try {
    const ledger = new FalsificationLedger(dir, 's1')
    ledger.setGoal(ACTIVE_GOAL)
    const args = { command: 'git status --short && git rev-parse --show-toplevel' }
    // Sibling-cancel receipt emitted by StreamingToolExecutor for a tool that
    // never ran: recording it would block a legitimate retry forever.
    recordFailure(
      ledger,
      't1',
      args,
      '<tool_use_error>Cancelled: parallel tool call Bash(git status…) errored</tool_use_error>',
    )
    assert.equal(ledger.checkIntercept('Bash', args), null)
    recordFailure(
      ledger,
      't2',
      args,
      '<tool_use_error>Error: Streaming fallback - tool execution discarded</tool_use_error>',
    )
    assert.equal(ledger.checkIntercept('Bash', args), null)
    recordFailure(
      ledger,
      't3',
      args,
      "The user doesn't want to proceed with this tool use. The tool use was rejected",
    )
    assert.equal(ledger.checkIntercept('Bash', args), null)
    // A genuine failure of the same command still records.
    recordFailure(ledger, 't4', args, 'fatal: not a git repository')
    assert.ok(ledger.checkIntercept('Bash', args) !== null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('enforces bounds: 16-entry cap, 200-byte failure truncation, 120-char argsSummary', () => {
  const dir = tempDir()
  try {
    const ledger = new FalsificationLedger(dir, 's1')
    ledger.setGoal(ACTIVE_GOAL)
    for (let i = 0; i < 20; i++) {
      recordFailure(ledger, `t${i}`, { command: `cmd-${i}` })
    }
    assert.equal(ledger.checkIntercept('Bash', { command: 'cmd-0' }), null)
    assert.equal(ledger.checkIntercept('Bash', { command: 'cmd-3' }), null)
    assert.ok(ledger.checkIntercept('Bash', { command: 'cmd-4' }) !== null)
    assert.ok(ledger.checkIntercept('Bash', { command: 'cmd-19' }) !== null)

    const longFailure = 'x'.repeat(500)
    recordFailure(ledger, 'tf', { command: 'long-fail' }, longFailure)
    const msg = ledger.checkIntercept('Bash', { command: 'long-fail' })
    assert.ok(msg !== null)
    assert.ok(msg.includes('x'.repeat(200)))
    assert.ok(!msg.includes('x'.repeat(201)))

    const bigArgs = { command: 'y'.repeat(300) }
    recordFailure(ledger, 'tg', bigArgs)
    const msg2 = ledger.checkIntercept('Bash', bigArgs)
    assert.ok(msg2 !== null)
    const recorded = msg2.slice(msg2.lastIndexOf('Recorded attempt: '))
    assert.ok(recorded.length <= 120 + 'Recorded attempt: '.length + 1)
    assert.ok(recorded.includes('Bash:{"command":"yyy'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('durable across instances (crash + resume); epoch-1 entries fail open after restart', () => {
  const dir = tempDir()
  try {
    const argsA = { command: 'docker build .' }
    const a = new FalsificationLedger(dir, 's1')
    a.record(
      ACTIVE_GOAL,
      [{ id: 't1', name: 'Bash', input: argsA }],
      [{ tool_use_id: 't1', is_error: true, content: 'Error: no docker' }],
    )
    const b = new FalsificationLedger(dir, 's1')
    b.setGoal(ACTIVE_GOAL)
    assert.ok(b.checkIntercept('Bash', argsA) !== null)

    const argsB = { command: 'kubectl apply' }
    const c = new FalsificationLedger(dir, 's2')
    c.setGoal(ACTIVE_GOAL)
    c.noteMutatingTool()
    c.record(
      ACTIVE_GOAL,
      [{ id: 't1', name: 'Bash', input: argsB }],
      [{ tool_use_id: 't1', is_error: true, content: 'Error: no cluster' }],
    )
    const d = new FalsificationLedger(dir, 's2')
    d.setGoal(ACTIVE_GOAL)
    assert.equal(d.checkIntercept('Bash', argsB), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('durable file location, mode 0o600, and schema 1', () => {
  const dir = tempDir()
  try {
    const withId = new FalsificationLedger(dir, 's9')
    withId.setGoal(ACTIVE_GOAL)
    recordFailure(withId, 't1', { command: 'echo hi' })
    const file = join(dir, '.future-code', 'goals', 's9', 'falsified-attempts.json')
    const stat = statSync(file)
    assert.ok(stat.isFile())
    assert.equal(stat.mode & 0o777, 0o600)
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(parsed.schema, 1)
    assert.ok(typeof parsed.scopes === 'object' && parsed.scopes !== null)

    const nullId = new FalsificationLedger(dir, null)
    nullId.setGoal(ACTIVE_GOAL)
    recordFailure(nullId, 't1', { command: 'echo bye' })
    const file2 = join(dir, '.future-code', 'falsified-attempts.json')
    assert.ok(statSync(file2).isFile())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fails open on corrupt ledger files and nonexistent directories', () => {
  const dir = tempDir()
  try {
    const file = join(dir, '.future-code', 'goals', 'sC', 'falsified-attempts.json')
    mkdirSync(join(dir, '.future-code', 'goals', 'sC'), { recursive: true })
    writeFileSync(file, 'not-json{{', 'utf8')
    const ledger = new FalsificationLedger(dir, 'sC')
    ledger.setGoal(ACTIVE_GOAL)
    const args = { command: 'echo corrupt' }
    assert.equal(ledger.checkIntercept('Bash', args), null)
    recordFailure(ledger, 't1', args)
    assert.ok(ledger.checkIntercept('Bash', args) !== null)

    const missing = new FalsificationLedger(join(dir, 'no-such-dir'), null)
    missing.setGoal(ACTIVE_GOAL)
    assert.equal(missing.checkIntercept('Bash', args), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
