/**
 * Regression: transcript JSONL must never be corrupted by concurrent tombstones
 * and appended queue-operations.
 *
 * `removeMessageByUuid` is the only positional writer: it opens the transcript
 * `r+`, truncates at the target line, and rewrites any trailing bytes in place.
 * The async append queue drains via an O_APPEND `appendFile`. Without mutual
 * exclusion these two interleave: an append can land inside a region the
 * tombstone just truncated, leaving NUL-byte holes and torn records (observed
 * in the wild across many sessions — e.g. a 15-byte NUL run preceding a
 * complete record). `parseJSONL` silently drops malformed lines, so the
 * corruption degrades transcript fidelity without any error.
 *
 * The fix serializes both writers through a per-file mutex. This test drives
 * the same interleaving the reproducer used and asserts a pristine file.
 *
 * Bun resolver required: `src/utils/sessionStorage.ts` uses the `src/*` alias
 * and `bun:bundle` feature flags.
 */
import { test, expect, beforeEach } from 'bun:test'
import { writeFileSync, readFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Point the module at a throwaway config dir before importing it.
const tmp = mkdtempSync(join(tmpdir(), 'fc-tombstone-'))
process.env.FUTURE_CONFIG_DIR = tmp

const {
  setSessionFileForTesting,
  resetProjectForTesting,
  resetProjectFlushStateForTesting,
  removeTranscriptMessage,
  recordQueueOperation,
} = await import('../../src/utils/sessionStorage.ts')

function inspect(path: string): { nul: number; malformed: number; size: number } {
  const bytes = readFileSync(path)
  let nul = 0
  for (const b of bytes) if (b === 0) nul++
  let malformed = 0
  for (const line of bytes.toString('utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      JSON.parse(line)
    } catch {
      malformed++
    }
  }
  return { nul, malformed, size: bytes.length }
}

beforeEach(() => {
  resetProjectForTesting()
  resetProjectFlushStateForTesting()
})

test('concurrent tombstones + appends leave zero NUL bytes and zero malformed lines', async () => {
  const file = join(tmp, 'interleaved.jsonl')
  const N = 400
  const recs: string[] = []
  for (let i = 0; i < N; i++) {
    recs.push(JSON.stringify({ type: 'user', uuid: `u${i}`, n: i, pad: 'y'.repeat(300) }))
  }
  writeFileSync(file, recs.join('\n') + '\n')
  setSessionFileForTesting(file)

  // Many spread-out descending tombstones interleaved with queued appends.
  const ops: Array<Promise<unknown>> = []
  for (let i = 1; i < N; i += 7) ops.push(removeTranscriptMessage(`u${i}` as never))
  for (let i = 0; i < 50; i++) {
    ops.push(
      recordQueueOperation({
        type: 'queue-operation',
        operation: 'add',
        timestamp: new Date().toISOString(),
        sessionId: 's',
      } as never),
    )
  }
  await Promise.allSettled(ops)
  // Let the debounced drain flush.
  await new Promise(r => setTimeout(r, 300))

  const { nul, malformed, size } = inspect(file)
  expect(size).toBeGreaterThan(0)
  expect(nul).toBe(0)
  expect(malformed).toBe(0)
})

test('tombstones alone (no appends) stay clean', async () => {
  const file = join(tmp, 'tombstones-only.jsonl')
  const N = 200
  const recs: string[] = []
  for (let i = 0; i < N; i++) {
    recs.push(JSON.stringify({ type: 'user', uuid: `t${i}`, n: i, pad: 'z'.repeat(120) }))
  }
  writeFileSync(file, recs.join('\n') + '\n')
  setSessionFileForTesting(file)

  const ops: Array<Promise<unknown>> = []
  for (let i = 1; i < N; i += 3) ops.push(removeTranscriptMessage(`t${i}` as never))
  await Promise.allSettled(ops)
  await new Promise(r => setTimeout(r, 300))

  const { nul, malformed } = inspect(file)
  expect(nul).toBe(0)
  expect(malformed).toBe(0)
})
