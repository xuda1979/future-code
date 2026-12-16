import test from 'node:test'
import assert from 'node:assert/strict'
import { isProviderTransportError, isQuotaExhaustionError, isTransientProviderStatus, parseProviderRetryAfter } from '../../src/utils/providerRetryPolicy.ts'

test('provider outages include gateway disconnects but exclude credential and configuration failures', () => {
  for (const status of [408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529, 599])
    assert.equal(isTransientProviderStatus(status), true, String(status))
  for (const status of [undefined, 200, 400, 401, 403, 404, 501, 505])
    assert.equal(isTransientProviderStatus(status), false, String(status))
})

test('transport classification covers direct errno, nested causes, undici body timeouts and cycles', () => {
  for (const code of ['ENETUNREACH', 'ECONNRESET', 'EHOSTUNREACH', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']) {
    const cause = Object.assign(new Error('transport'), { code })
    assert.equal(isProviderTransportError(cause), true)
    assert.equal(isProviderTransportError(new Error('wrapped', { cause: new Error('again', { cause }) })), true)
  }
  assert.equal(isProviderTransportError(new TypeError('fetch failed')), true)
  const cycle: any = new Error('cycle'); cycle.cause = cycle
  for (const error of [cycle, null, 'fetch failed', new SyntaxError('JSON'), new Error('network design'),
    new DOMException('cancel', 'AbortError'), new TypeError('invalid input')])
    assert.equal(isProviderTransportError(error), false)
})

test('Retry-After parsing preserves fractional seconds and dates without accepting partial numeric text', () => {
  const now = Date.UTC(2026, 0, 1)
  assert.equal(parseProviderRetryAfter('0.125', now), 125)
  assert.equal(parseProviderRetryAfter(' 1.5 ', now), 1500)
  assert.equal(parseProviderRetryAfter(new Date(now + 60000).toUTCString(), now), 60000)
  assert.equal(parseProviderRetryAfter('999999999999', now, 21600000), 21600000)
  for (const value of [null, '', '-1', '1second', '10junk', '1e6', 'Infinity', 'NaN', 'garbage'])
    assert.equal(parseProviderRetryAfter(value, now), null, String(value))
})

test('quota exhaustion is recognised as recoverable from 400/402 provider diagnostics', () => {
  // Chinese provider diagnostic observed in real transcripts (额度耗尽 = quota exhausted).
  assert.equal(isQuotaExhaustionError(400, 'API Error: 400 {"error":{"message":"请求参数错误/额度耗尽，请联系管理员","type":"invalid_request_error","code":"invalid_request"}}'), true)
  assert.equal(isQuotaExhaustionError(402, '{"error":{"message":"balance insufficient","code":"insufficient_quota"}}'), true)
  assert.equal(isQuotaExhaustionError(400, 'insufficient_quota: your quota has been exhausted'), true)
  assert.equal(isQuotaExhaustionError(400, 'Credit balance is too low'), true)
  assert.equal(isQuotaExhaustionError(400, 'usage_limit_reached'), true)
  assert.equal(isQuotaExhaustionError(undefined, '额度耗尽'), true)
  // A generic invalid_request 400, auth failure or non-quota 400 stays terminal.
  assert.equal(isQuotaExhaustionError(400, 'invalid JSON'), false)
  assert.equal(isQuotaExhaustionError(400, 'prompt is too long'), false)
  assert.equal(isQuotaExhaustionError(401, '额度耗尽'), false)
  assert.equal(isQuotaExhaustionError(403, 'quota'), false)
  assert.equal(isQuotaExhaustionError(500, 'quota'), false)
  assert.equal(isQuotaExhaustionError(400, ''), false)
  assert.equal(isQuotaExhaustionError(400, undefined), false)
})
