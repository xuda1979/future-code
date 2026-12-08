/**
 * Regression: persisted `api_error` records must retain their diagnostic.
 *
 * SDK `APIError.message` is inherited from `Error` and therefore
 * own-but-non-enumerable, so a naive `JSON.stringify` of the error drops the
 * message and the session JSONL records only `{"type":null}`. On resume,
 * `formatAPIError` then can only fall back to a status-less "API error",
 * losing *why* a retry happened — the signal needed to diagnose multi-hour /
 * multi-day provider outages. `createSystemAPIErrorMessage` must surface the
 * message through JSON round-tripping without losing `status`/`instanceof`.
 *
 * Bun resolver required: `src/utils/messages.ts` uses the `src/*` alias.
 */
import { test, expect } from 'bun:test'
import { createSystemAPIErrorMessage } from '../../src/utils/messages.ts'
import { APIConnectionError, APIError } from '@future/sdk'

function roundTripsMessage(error: APIError): Record<string, unknown> {
  const message = createSystemAPIErrorMessage(error, 30_000, 3, 10)
  // Exactly what the session JSONL writer does.
  return JSON.parse(JSON.stringify(message.error)) as Record<string, unknown>
}

test('connection-error api_error keeps its diagnostic message through JSON', () => {
  const reason = 'Model/API produced no progress for 180s'
  const persisted = roundTripsMessage(new APIConnectionError({ message: reason }))
  expect(persisted.message).toBe(reason)
})

test('status-error api_error keeps message and status through JSON', () => {
  const persisted = roundTripsMessage(new APIError(429, { message: 'rate limited' }))
  expect(persisted.status).toBe(429)
  expect(typeof persisted.message).toBe('string')
  expect(persisted.message).toContain('429')
})

test('fixing serialization does not mutate error identity', () => {
  const error = new APIConnectionError({ message: 'x' })
  const message = createSystemAPIErrorMessage(error, 1_000, 1, 10)
  expect(message.error).toBe(error)
  expect(message.error instanceof APIConnectionError).toBe(true)
  expect(message.error.status).toBeUndefined()
})
