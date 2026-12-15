import test from 'node:test'
import assert from 'node:assert/strict'
import { detectBlockedSleepPattern, MAX_FOREGROUND_SLEEP_SECONDS } from '../../src/tools/PowerShellTool/sleepGuard.ts'

// The PowerShell guard must mirror BashTool's contract: block only LONG
// foreground waits (the multi-minute idle-wait class), never short pacing
// sleeps. It is PS-flavored: Start-Sleep and its `sleep` alias, -Seconds/-s
// abbreviation, and PS separators (;, |, &, newline).
test('long foreground PowerShell sleep is blocked', () => {
  for (const command of [
    'Start-Sleep 900',
    'Start-Sleep -Seconds 900',
    'Start-Sleep -s 900',
    'sleep 900',
    'Start-Sleep 60',
    'Start-Sleep 30',
    'Start-Sleep -Seconds 600; Write-Host done',
    'sleep 540 && check',
    'Start-Sleep 900 | Out-Null',
  ]) {
    const pattern = detectBlockedSleepPattern(command)
    assert.ok(pattern !== null, `expected block: ${command}`)
  }
})

test('short pacing PowerShell sleep is allowed', () => {
  for (const command of [
    'Start-Sleep 1',
    'Start-Sleep 5',
    'Start-Sleep 29',
    'Start-Sleep -Seconds 2; Write-Host done',
    'sleep 3',
    'Get-ChildItem',
  ]) {
    assert.equal(detectBlockedSleepPattern(command), null, command)
  }
})

test('millisecond and float sleeps are never blocked (sub-second pacing)', () => {
  for (const command of [
    'Start-Sleep -Milliseconds 500',
    'Start-Sleep -Milliseconds 900000',
    'Start-Sleep 0.5',
  ]) {
    assert.equal(detectBlockedSleepPattern(command), null, command)
  }
})

test('threshold is the documented ceiling (30s), matching BashTool', () => {
  assert.equal(MAX_FOREGROUND_SLEEP_SECONDS, 30)
  assert.equal(detectBlockedSleepPattern(`Start-Sleep ${MAX_FOREGROUND_SLEEP_SECONDS - 1}`), null)
  assert.ok(detectBlockedSleepPattern(`Start-Sleep ${MAX_FOREGROUND_SLEEP_SECONDS}`) !== null)
})

test('sleep nested after another statement is not a leading foreground block', () => {
  for (const command of ['Write-Host hi; Start-Sleep 900', 'Get-Process | Start-Sleep 900']) {
    // First statement is not the sleep, so the guard doesn't fire.
    assert.equal(detectBlockedSleepPattern(command), null, command)
  }
})
