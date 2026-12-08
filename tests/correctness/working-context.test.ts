import test from 'node:test'
import assert from 'node:assert/strict'
import {
  workingContextThreshold,
  DEFAULT_WORKING_CONTEXT_TOKENS,
  DEFAULT_GOAL_WINDOW_FRACTION,
} from '../../src/services/compact/workingContextPolicy.ts'

// The active-goal target scales with the provider working window instead of a
// flat absolute cap. A flat 64K target made proactive compaction fire at ~38%
// utilization on large-window models (167K -> 64K); scaling keeps the lean
// long-run behavior but triggers near real headroom.
test('long goals compact at a window-scaled target, never below the floor', () => {
  const hard = 167_000
  const scaled = Math.max(
    DEFAULT_WORKING_CONTEXT_TOKENS,
    Math.floor(hard * DEFAULT_GOAL_WINDOW_FRACTION),
  )
  assert.equal(workingContextThreshold(hard, true, undefined), scaled)
  // Scaled target must be strictly larger than the old flat 64K cap here and
  // still leave headroom below the provider working window.
  assert.ok(scaled > DEFAULT_WORKING_CONTEXT_TOKENS)
  assert.ok(scaled < hard)
  // Inactive goals are untouched.
  assert.equal(workingContextThreshold(167_000, false, undefined), 167_000)
  // A window smaller than the floor is never enlarged past the hard threshold.
  assert.equal(workingContextThreshold(24_000, true, '64000'), 24_000)
})

test('operator targets never enlarge a provider limit, invalid values use the default', () => {
  assert.equal(workingContextThreshold(167_000, true, '32000'), 32_000)
  assert.equal(workingContextThreshold(167_000, true, '1000000'), 167_000)
  const scaled = Math.max(
    DEFAULT_WORKING_CONTEXT_TOKENS,
    Math.floor(167_000 * DEFAULT_GOAL_WINDOW_FRACTION),
  )
  for (const value of ['0', '-1', 'NaN', 'Infinity', '5000'])
    assert.equal(workingContextThreshold(167_000, true, value), scaled)
})
