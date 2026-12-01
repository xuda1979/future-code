import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getCompactUserSummaryMessage } from '../../src/services/compact/prompt.ts'
import {
  enableAutoGoal,
  parkActiveAutoGoal,
  pauseAutoGoal,
  recordGoalSteering,
} from '../../src/commands/goal/auto.ts'

const env = process.env.FUTURE_CODE_LONG_PROJECT
let cwd: string
let previous: string

beforeEach(() => {
  previous = process.cwd()
  cwd = mkdtempSync(join(tmpdir(), 'compact-anchor-'))
  process.chdir(cwd)
  delete process.env.FUTURE_CODE_LONG_PROJECT
})

afterEach(() => {
  process.chdir(previous)
  rmSync(cwd, { recursive: true, force: true })
  if (env === undefined) delete process.env.FUTURE_CODE_LONG_PROJECT
  else process.env.FUTURE_CODE_LONG_PROJECT = env
})

const summary = 'OBJECTIVE: ship 1A.\nNEXT: write tests.'

describe('compaction summary goal anchoring', () => {
  test('active goal anchors the summary as before', () => {
    enableAutoGoal('Ship v2.11 Step 1A', cwd)
    recordGoalSteering('no permission asks', cwd)
    const text = getCompactUserSummaryMessage(summary, true)
    expect(text).toContain('Host Active Objective Anchor')
    expect(text).toContain('ACTIVE OBJECTIVE: Ship v2.11 Step 1A')
    expect(text).toContain('no permission asks')
  })

  test('interrupted paused goal is dropped by default (regression guard)', () => {
    enableAutoGoal('Ship v2.11 Step 1A', cwd)
    parkActiveAutoGoal('User or caller interrupted the active goal.', cwd)
    const text = getCompactUserSummaryMessage(summary, true)
    expect(text).not.toContain('Ship v2.11 Step 1A')
    expect(text).not.toContain('Host Unfinished Objective Anchor')
  })

  test('gated: interrupted paused goal survives compaction with steering', () => {
    process.env.FUTURE_CODE_LONG_PROJECT = 'objective_handoff'
    enableAutoGoal('Ship v2.11 Step 1A', cwd)
    recordGoalSteering('fix compaction goal forgetting', cwd)
    parkActiveAutoGoal('User or caller interrupted the active goal.', cwd)
    const text = getCompactUserSummaryMessage(summary, true)
    expect(text).toContain('Host Unfinished Objective Anchor')
    expect(text).toContain('UNFINISHED ROOT OBJECTIVE (automatic work is paused, NOT completed): Ship v2.11 Step 1A')
    expect(text).toContain('fix compaction goal forgetting')
    expect(text).toContain('do not resume without user authorization')
  })

  test('gated path also covers the non-suppressed summary variant', () => {
    process.env.FUTURE_CODE_LONG_PROJECT = 'objective_handoff'
    enableAutoGoal('Ship v2.11 Step 1A', cwd)
    parkActiveAutoGoal('External blocker (provider): upstream 503', cwd)
    const text = getCompactUserSummaryMessage(summary, false)
    expect(text).toContain('Host Unfinished Objective Anchor')
    expect(text).toContain('Ship v2.11 Step 1A')
  })

  test('operator pause stays silent even with the gate enabled', () => {
    process.env.FUTURE_CODE_LONG_PROJECT = 'objective_handoff'
    enableAutoGoal('Quiet goal', cwd)
    pauseAutoGoal(cwd)
    const text = getCompactUserSummaryMessage(summary, true)
    expect(text).toContain(summary)
    expect(text).not.toContain('Host Unfinished Objective Anchor')
    expect(text).not.toContain('Quiet goal')
  })

  test('unrelated long-project features do not enable the anchor', () => {
    process.env.FUTURE_CODE_LONG_PROJECT = 'drift_guard,flat_cap'
    enableAutoGoal('Ship v2.11 Step 1A', cwd)
    parkActiveAutoGoal('User or caller interrupted the active goal.', cwd)
    const text = getCompactUserSummaryMessage(summary, true)
    expect(text).not.toContain('Host Unfinished Objective Anchor')
  })
})
