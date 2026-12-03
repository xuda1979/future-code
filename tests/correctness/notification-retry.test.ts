import test from 'node:test'
import assert from 'node:assert/strict'
import {
  extractTaskIdFromNotification,
  shouldRetryNotificationDelivery,
} from '../../src/utils/messageQueueManager.ts'

test('extractTaskIdFromNotification parses the task-id from notification XML', () => {
  assert.equal(
    extractTaskIdFromNotification(
      '<task-id>botr7y90g</task-id><task>Find call sites</task>context',
    ),
    'botr7y90g',
  )
  assert.equal(
    extractTaskIdFromNotification('no task id here'),
    undefined,
    'no <task-id> tag yields undefined',
  )
  assert.equal(
    extractTaskIdFromNotification('<task-id></task-id>'),
    undefined,
    'empty task-id matches nothing usable',
  )
  assert.equal(
    extractTaskIdFromNotification(['not', 'a', 'string']),
    undefined,
    'non-string values yield undefined',
  )
  assert.equal(
    extractTaskIdFromNotification(undefined),
    undefined,
    'missing value yields undefined',
  )
})

test('shouldRetryNotificationDelivery is bounded by the per-task-id budget', () => {
  const retries = new Map<string, number>([['task-a', 0]])
  assert.equal(shouldRetryNotificationDelivery('task-a', retries, 2), true)
  assert.equal(shouldRetryNotificationDelivery('task-b', retries, 2), true)
  assert.equal(shouldRetryNotificationDelivery(undefined, retries, 2), false)
})

test('an exhausted task-id stops retrying; others are independent', () => {
  const retries = new Map<string, number>([
    ['task-a', 2],
    ['task-b', 1],
  ])
  assert.equal(shouldRetryNotificationDelivery('task-a', retries, 2), false)
  assert.equal(shouldRetryNotificationDelivery('task-b', retries, 2), true)
  assert.equal(
    shouldRetryNotificationDelivery('task-c', retries, 2),
    true,
    'untracked task-ids start inside the budget',
  )
})
