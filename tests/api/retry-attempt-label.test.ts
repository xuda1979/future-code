/**
 * Regression: the api_error heartbeat must not render a misleading retry
 * denominator once the count exceeds the finite `maxRetries` cap.
 *
 * In persistent-retry mode (default for the future-code build) the reported
 * attempt counter (withRetry `persistentAttempt`) grows without bound — e.g. up
 * to ~945 across a multi-hour quota outage — while `maxRetries` stays at 10.
 * `SystemAPIErrorMessage` renders `formatRetryAttemptLabel(retryAttempt,
 * maxRetries)`; before this helper it printed the raw pair straight into
 * "(attempt {retryAttempt}/{maxRetries})", so a long outage displayed the
 * nonsensical "attempt 945/10". The true numerator is deliberate telemetry;
 * only the /maxRetries denominator must be dropped past the cap.
 */
import { test, expect } from 'bun:test'
import { formatRetryAttemptLabel } from '../../src/services/api/errorUtils.ts'

test('within the cap, keeps the attempt/maxRetries fraction', () => {
  expect(formatRetryAttemptLabel(1, 10)).toBe('attempt 1/10')
  expect(formatRetryAttemptLabel(3, 10)).toBe('attempt 3/10')
})

test('at exactly maxRetries, still shows the fraction', () => {
  expect(formatRetryAttemptLabel(10, 10)).toBe('attempt 10/10')
})

test('past the cap (persistent mode), drops the misleading denominator', () => {
  expect(formatRetryAttemptLabel(11, 10)).toBe('attempt 11')
  expect(formatRetryAttemptLabel(945, 10)).toBe('attempt 945')
})
