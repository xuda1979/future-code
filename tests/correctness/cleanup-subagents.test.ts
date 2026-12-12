import test from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, utimesSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

register('./cleanup-subagents-loader.mjs', import.meta.url)
const {
  cleanupOldSessionFiles,
  cleanupOldShellSnapshots,
  cleanupOldMessageFiles,
  cleanupOldMessageFilesThrottled,
  cleanupOldTaskDirs,
} = await import('../../src/utils/cleanup.ts')

const DAY = 24 * 60 * 60 * 1000

function oldFile(path: string, ageDays: number) {
  writeFileSync(path, 'x')
  const t = (Date.now() - ageDays * DAY) / 1000
  utimesSync(path, t, t)
}

function freshFile(path: string) {
  writeFileSync(path, 'x')
}

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'fc-cleanup-'))
  process.env.FUTURE_CONFIG_DIR = base
  return {
    base,
    cleanup() {
      delete process.env.FUTURE_CONFIG_DIR
      rmSync(base, { recursive: true, force: true })
    },
  }
}

test('cleanupOldSessionFiles prunes old subagent transcripts and sidecars', async (t) => {
  const { base, cleanup } = setup()
  t.after(cleanup)
  const sub = join(base, 'projects', 'proj', 'sess1', 'subagents')

  // Old: past the 30-day cutoff — must be removed.
  const oldJsonl = join(sub, 'agent-old.jsonl')
  const oldMeta = join(sub, 'agent-old.meta.json')
  // Fresh: within retention — must be kept.
  const freshJsonl = join(sub, 'agent-new.jsonl')
  const freshMeta = join(sub, 'agent-new.meta.json')
  mkdirSync(sub, { recursive: true })
  oldFile(oldJsonl, 40)
  oldFile(oldMeta, 40)
  freshFile(freshJsonl)
  freshFile(freshMeta)

  await cleanupOldSessionFiles()

  assert.equal(existsSync(oldJsonl), false, 'old subagent transcript must be pruned')
  assert.equal(existsSync(oldMeta), false, 'old subagent sidecar must be pruned')
  assert.equal(existsSync(freshJsonl), true, 'fresh subagent transcript must survive')
  assert.equal(existsSync(freshMeta), true, 'fresh subagent sidecar must survive')
})

test('cleanupOldSessionFiles prunes subagents even when the session has no tool-results dir', async (t) => {
  // Regression: the session-dir branch used to `continue` when tool-results/
  // was absent, skipping subagent cleanup for the common case of a session
  // with subagent transcripts but no tool-results. Old subagent files leaked
  // forever (observed: ~600 files 8-11 days past cutoff).
  const { base, cleanup } = setup()
  t.after(cleanup)
  const sub = join(base, 'projects', 'proj', 'sess2', 'subagents')
  const oldJsonl = join(sub, 'agent-leak.jsonl')
  mkdirSync(sub, { recursive: true })
  oldFile(oldJsonl, 40)
  assert.equal(existsSync(join(base, 'projects', 'proj', 'sess2', 'tool-results')), false)

  await cleanupOldSessionFiles()

  assert.equal(existsSync(oldJsonl), false, 'subagent transcript pruned without tool-results present')
})

test('cleanupOldSessionFiles prunes subagent transcripts nested under a grouping subdir', async (t) => {
  const { base, cleanup } = setup()
  t.after(cleanup)
  const group = join(base, 'projects', 'proj', 'sess3', 'subagents', 'group-a')
  const oldJsonl = join(group, 'agent-g.jsonl')
  mkdirSync(group, { recursive: true })
  oldFile(oldJsonl, 60)

  await cleanupOldSessionFiles()

  assert.equal(existsSync(oldJsonl), false, 'grouped subagent transcript pruned')
})

test('cleanupOldShellSnapshots prunes old snapshots and keeps fresh ones', async (t) => {
  // Regression: shell-snapshots/*.sh are only unlinked on graceful shutdown.
  // Sessions that are killed, crash, or are reaped externally leak their
  // snapshot forever (observed: 29 files >30 days past the default cutoff).
  const { base, cleanup } = setup()
  t.after(cleanup)
  const snapDir = join(base, 'shell-snapshots')
  const oldSh = join(snapDir, 'snapshot-bash-1000000000000-abc123.sh')
  const freshSh = join(snapDir, 'snapshot-bash-9999999999999-xyz789.sh')
  mkdirSync(snapDir, { recursive: true })
  oldFile(oldSh, 40)
  freshFile(freshSh)

  await cleanupOldShellSnapshots()

  assert.equal(existsSync(oldSh), false, 'old shell snapshot must be pruned')
  assert.equal(existsSync(freshSh), true, 'fresh shell snapshot must survive')
})

test('cleanupOldMessageFilesThrottled prunes once per day and is idempotent', async (t) => {
  // Regression: the full cleanup chain used to run exactly once per session
  // (needsCleanup guard in backgroundHousekeeping), so a session kept alive for
  // days froze cleanup after its first ten minutes and re-accumulated stale
  // transcripts/snapshots/cache logs. The throttled wrapper re-runs the chain
  // at most once per day (marker + lock) so long-lived sessions keep pruning.
  const { base, cleanup } = setup()
  t.after(cleanup)
  const snapDir = join(base, 'shell-snapshots')
  mkdirSync(snapDir, { recursive: true })
  const firstOld = join(snapDir, 'snapshot-bash-1000000000000-aaa.sh')
  oldFile(firstOld, 40)

  await cleanupOldMessageFilesThrottled()
  assert.equal(existsSync(firstOld), false, 'first throttled run prunes stale files')
  assert.equal(existsSync(join(base, '.session-cleanup')), true, 'marker written after a successful run')

  // Second run within 24h must be skipped by the marker even if new stale files
  // appeared — proves the once-per-day throttle instead of a per-call sweep.
  const secondOld = join(snapDir, 'snapshot-bash-1000000000001-bbb.sh')
  mkdirSync(snapDir, { recursive: true })
  oldFile(secondOld, 40)
  await cleanupOldMessageFilesThrottled()
  assert.equal(existsSync(secondOld), true, 'second run within 24h is skipped by the marker')

  // Age the marker past a day (and release any stale lock) so the next run goes.
  const marker = join(base, '.session-cleanup')
  const stale = (Date.now() - 2 * DAY) / 1000
  utimesSync(marker, stale, stale)
  rmSync(marker + '.lock', { recursive: true, force: true })
  await cleanupOldMessageFilesThrottled()
  assert.equal(existsSync(secondOld), false, 'next day re-runs the chain and prunes newly stale files')
})

test('cleanupOldMessageFiles prunes mcp-logs and error logs across ABANDONED project cache dirs', async (t) => {
  // Regression: the sweep used to visit only CACHE_PATHS.baseLogs() (the
  // current project's cache dir). One cache subdir is created per distinct cwd
  // ever used, so logs in abandoned project dirs were never pruned and grew
  // without bound (observed: 429 stale mcp-log files across several dirs).
  const { base, cleanup } = setup()
  t.after(cleanup)
  const cacheRoot = join(base, 'cache')
  // Abandoned project the sweep must still reach.
  const abandoned = join(cacheRoot, '-home-david-oldproject')
  const mcpDir = join(abandoned, 'mcp-logs-fetch')
  const errDir = join(abandoned, 'errors')
  mkdirSync(mcpDir, { recursive: true })
  mkdirSync(errDir, { recursive: true })
  // Filenames carry the log timestamp in the sanitized ISO form the parser
  // expects: T-HH-MM-SS-mmmZ. A 2020 timestamp is well past the 30-day cutoff.
  const oldLog = join(mcpDir, '2020-01-01T00-00-00-000Z.jsonl')
  const oldErr = join(errDir, '2020-01-01T00-00-00-000Z.log')
  writeFileSync(oldLog, 'x')
  writeFileSync(oldErr, 'x')
  // Fresh files must survive.
  const freshTs = new Date().toISOString().replace(/:/g, '-').replace(/\./g, '-')
  const freshLog = join(mcpDir, `${freshTs}.jsonl`)
  writeFileSync(freshLog, 'x')

  await cleanupOldMessageFiles()

  assert.equal(existsSync(oldLog), false, 'stale mcp-log in abandoned project pruned')
  assert.equal(existsSync(oldErr), false, 'stale error log in abandoned project pruned')
  assert.equal(existsSync(freshLog), true, 'fresh mcp-log survives')
})

test('cleanupOldTaskDirs prunes old task-list dirs and keeps fresh ones', async (t) => {
  // Regression: ~/.future/tasks/<sessionId>/ task lists were never cleaned up,
  // so a dir per session accumulated without bound (observed: 81 orphaned task
  // dirs, all >30 days old, with no matching transcript). Transcripts are pruned
  // at the same cutoff, so an untouched task dir is dead weight. Prune by mtime.
  const { base, cleanup } = setup()
  t.after(cleanup)
  const tasksRoot = join(base, 'tasks')
  const oldDir = join(tasksRoot, 'old-session')
  const freshDir = join(tasksRoot, 'fresh-session')
  mkdirSync(oldDir, { recursive: true })
  mkdirSync(freshDir, { recursive: true })
  oldFile(join(oldDir, '1.json'), 40)
  const stay = join(freshDir, '1.json')
  freshFile(stay)

  await cleanupOldTaskDirs()

  assert.equal(existsSync(oldDir), false, 'old task-list dir pruned')
  assert.equal(existsSync(freshDir), true, 'fresh task-list dir survives')
  assert.equal(existsSync(stay), true, 'fresh task file survives')
})
