import test from 'node:test'
import assert from 'node:assert/strict'
import {
  extractTaskIdFromNotification,
  shouldRetryNotificationDelivery,
  clearNotificationRetryBudget,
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

test('a successful delivery resets the budget so a later notification with the same task-id retries again', () => {
  const retries = new Map<string, number>([['task-a', 2]])
  assert.equal(
    shouldRetryNotificationDelivery('task-a', retries, 2),
    false,
    'task-a is exhausted after 2 failed deliveries',
  )

  clearNotificationRetryBudget('task-a', retries)
  assert.equal(
    shouldRetryNotificationDelivery('task-a', retries, 2),
    true,
    'after a successful delivery the budget starts fresh',
  )

  const untracked = new Map<string, number>()
  clearNotificationRetryBudget('untracked-id', untracked)
  assert.equal(
    untracked.has('untracked-id'),
    false,
    'clearing an untracked id is a no-op',
  )

  clearNotificationRetryBudget(undefined, retries)
  assert.equal(
    retries.size,
    0,
    'clearing with no task-id is a no-op that leaves the map intact',
  )
})
