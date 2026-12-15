import test from 'node:test'
import assert from 'node:assert/strict'
import { detectBlockedSleepPattern, MAX_FOREGROUND_SLEEP_SECONDS } from '../../src/tools/BashTool/sleepGuard.ts'

// The guard must block only LONG foreground waits (the multi-minute idle-wait
// class that wasted ~10h across ~40 `sleep 900` calls), never short pacing
// sleeps the prompt explicitly allows (rate limiting, 1-5s).
test('long foreground sleep is blocked', () => {
  for (const command of ['sleep 900', 'sleep 900 && check', 'sleep 900; check', 'sleep 60', 'sleep 30']) {
    const pattern = detectBlockedSleepPattern(command)
    assert.ok(pattern !== null, `expected block: ${command}`)
    assert.match(pattern!, /sleep \d+/)
  }
})

test('short pacing sleep is allowed', () => {
  for (const command of ['sleep 1', 'sleep 5', 'sleep 29', 'sleep 0.5', 'sleep 2 && echo done', 'ls -la']) {
    assert.equal(detectBlockedSleepPattern(command), null, command)
  }
})

test('threshold is the documented ceiling, not the old sub-2s floor', () => {
  assert.equal(MAX_FOREGROUND_SLEEP_SECONDS, 30)
  assert.equal(detectBlockedSleepPattern(`sleep ${MAX_FOREGROUND_SLEEP_SECONDS - 1}`), null)
  assert.ok(detectBlockedSleepPattern(`sleep ${MAX_FOREGROUND_SLEEP_SECONDS}`) !== null)
})

test('sleep nested in a pipeline or script is not a foreground blocking wait', () => {
  for (const command of ['echo hi && sleep 900', 'bash -c "sleep 900"', 'run.sh sleep 900']) {
    assert.equal(detectBlockedSleepPattern(command), null, command)
  }
})
