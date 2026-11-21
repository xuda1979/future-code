import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  distillLesson, globToRegExp, interventionLesson, LessonLedger, scopeMatches,
  signatureMatches, GATE_PROMOTION_HITS,
} from '../../src/harness/foundry/swarm/lessons.ts'

function tmpLedger(): { dir: string; ledger: LessonLedger } {
  const dir = mkdtempSync(join(tmpdir(), 'lesson-ledger-'))
  return { dir, ledger: new LessonLedger(join(dir, 'lessons.jsonl')) }
}

function baseDistill(overrides: Record<string, unknown> = {}) {
  return {
    failureSignature: 'labels_all_masked|loss is nan at step 1',
    changedFiles: ['src/sft_dataset.py'],
    passingReceipt: 'pytest tests/test_loss_mask.py -q (exit 0)',
    rootCause: 'Custom chat template omitted generation prompt, masking all assistant tokens.',
    invariantRule: 'Assert (labels != -100).sum() > 0 per sample.',
    verifyCmd: 'pytest tests/test_loss_mask.py -q',
    scopeGlobs: ['**/sft_dataset.py', 'configs/sft_*.yaml'],
    ...overrides,
  } as const
}

test('glob matching: ** crosses separators, * stays in a segment', () => {
  assert.ok(scopeMatches(['**/sft_dataset.py'], 'src/data/sft_dataset.py'))
  assert.ok(scopeMatches(['configs/sft_*.yaml'], 'configs/sft_qwen.yaml'))
  assert.ok(!scopeMatches(['configs/sft_*.yaml'], 'configs/dpo_qwen.yaml'))
  assert.ok(!scopeMatches(['**/sft_dataset.py'], 'src/data/dpo_dataset.py'))
  assert.ok(scopeMatches(['src/*.py'], 'src/train.py'))
  assert.ok(!scopeMatches(['src/*.py'], 'src/deep/train.py'))
  assert.throws(() => globToRegExp('../etc/passwd'))
  assert.throws(() => globToRegExp(''))
})

test('signature matching is regex-based and safe on bad patterns', () => {
  assert.ok(signatureMatches('nan_grad_norm|labels_all_masked', 'error: labels_all_masked detected'))
  assert.ok(!signatureMatches('nan_grad_norm', 'all fine'))
  assert.ok(!signatureMatches(undefined, 'anything'))
  assert.ok(!signatureMatches('([unclosed', 'garbage'))
})

test('distill produces a deduplicated, id-stable lesson', () => {
  const { dir, ledger } = tmpLedger()
  try {
    const first = distillLesson(baseDistill(), [])
    assert.ok(first)
    assert.match(first.id, /^lesson-[a-f0-9]{12}$/)
    assert.equal(first.hitCount, 1)
    assert.equal(first.source, 'distilled')
    ledger.append(first)
    // Identical failure+fix distilled again: no duplicate, strengthen instead.
    const second = distillLesson(baseDistill(), [...ledger.all()])
    assert.equal(second, null)
    assert.equal(ledger.all().length, 1)
    assert.equal(ledger.all()[0]!.hitCount, 1) // hit bump happens via recordHit
    // Different root cause for the same signature: distinct lesson.
    const other = distillLesson(baseDistill({ rootCause: 'Dataloader worker OOM masks batch.' }), [...ledger.all()])
    assert.ok(other)
    assert.notEqual(other.id, first.id)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('ledger persists and reloads with hit promotion to gates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lesson-ledger-'))
  const path = join(dir, 'lessons.jsonl')
  try {
    const ledger = new LessonLedger(path)
    const lesson = distillLesson(baseDistill(), [])!
    assert.equal(lesson.hitCount, 1, 'distillation records the first occurrence')
    ledger.append(lesson)
    // hitCount counts observed occurrences: 1 (the original failure) means the
    // lesson is still a prompt reminder, not a deterministic gate.
    assert.equal(ledger.gateLessons().length, 0, 'one occurrence is still a prompt reminder')
    // The same mistake repeats: recordHit bumps to 2 and the lesson graduates.
    ledger.recordHit(lesson.id)
    assert.equal(ledger.all()[0]!.hitCount, 2)
    assert.equal(ledger.gateLessons().length, 1, 'two occurrences graduate into a hard gate')
    assert.ok(ledger.gateLessons()[0]!.verifyCmd)
    // Reload from disk: ledger is durable and append-only via atomic rename.
    const reloaded = new LessonLedger(path)
    assert.equal(reloaded.all().length, 1)
    assert.equal(reloaded.all()[0]!.hitCount, 2)
    assert.equal(reloaded.gateLessons().length, 1)
    // The persisted file is JSONL.
    const raw = readFileSync(path, 'utf8').trim().split('\n')
    assert.equal(raw.length, 1)
    assert.equal(JSON.parse(raw[0]!).id, lesson.id)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('injection: top-5 by priority then hits, scope or signature matched', () => {
  const { dir, ledger } = tmpLedger()
  try {
    const scopeOnly = distillLesson(baseDistill(), [])!
    const sigOnly = distillLesson(baseDistill({
      failureSignature: 'CUDA out of memory', scopeGlobs: ['**/train.py'], verifyCmd: undefined,
      rootCause: 'Effective batch too large for one GPU.', invariantRule: 'Scale grad_accum with world size.',
    }), [])!
    const human = interventionLesson({
      failureSignature: 'reward hacking', changedFiles: ['reward_server.py'],
      passingReceipt: 'manual edit verified', rootCause: 'Reward counted format tokens.',
      invariantRule: 'Exclude format spans from reward.', scopeGlobs: ['**/reward_server.py'],
    }, [])!
    const unrelated = distillLesson(baseDistill({
      failureSignature: 'nccl hang', scopeGlobs: ['**/fsdp_wrap.py'],
      rootCause: 'Topology mismatch.', invariantRule: 'Pin NCCL_P2P_LEVEL.',
    }), [])!
    for (const l of [scopeOnly, sigOnly, human, unrelated]) ledger.append(l)
    // File-scope injection only returns matching lessons.
    const forDataset = ledger.inject('src/data/sft_dataset.py')
    assert.equal(forDataset.length, 1)
    assert.equal(forDataset[0]!.id, scopeOnly.id)
    // Error-signature injection matches regex.
    const forOom = ledger.inject(undefined, 'RuntimeError: CUDA out of memory')
    assert.equal(forOom.length, 1)
    assert.equal(forOom[0]!.id, sigOnly.id)
    // Priority-0 human intervention outranks distilled lessons.
    const forReward = ledger.inject('pkg/reward_server.py')
    assert.equal(forReward.length, 1)
    assert.equal(forReward[0]!.priority, 0)
    assert.equal(forReward[0]!.source, 'intervention')
    // Unmatched path returns nothing.
    assert.equal(ledger.inject('docs/readme.md').length, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('dead-end registry: negative verdicts are queryable pre-launch', () => {
  const { dir, ledger } = tmpLedger()
  try {
    const deadEnd = distillLesson({
      failureSignature: 'response length explosion after 120 steps',
      changedFiles: ['configs/grpo_math_v2.yaml'],
      passingReceipt: 'reverted beta; length penalty added (exit 0)',
      rootCause: 'GRPO beta < 0.005 causes response-length explosion on math-v2.',
      invariantRule: 'Do not retry GRPO beta < 0.005 without a length penalty.',
      category: 'dead_end' as const,
      scopeGlobs: ['configs/grpo_*.yaml'],
    }, [])!
    ledger.append(deadEnd)
    assert.equal(ledger.deadEnds().length, 1)
    assert.equal(ledger.deadEnds()[0]!.category, 'dead_end')
    assert.equal(ledger.inject('configs/grpo_math_v3.yaml').length, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('validation rejects malformed lessons and unsafe commands', () => {
  const { dir, ledger } = tmpLedger()
  try {
    const good = distillLesson(baseDistill(), [])!
    assert.throws(() => ledger.append({ ...good, id: 'not-a-lesson-id' }))
    assert.throws(() => ledger.append({ ...good, category: 'surprise' }))
    assert.throws(() => ledger.append({ ...good, priority: 7 }))
    assert.throws(() => ledger.append({ ...good, verifyCmd: 'rm -rf / # ' + 'x'.repeat(600) }))
    assert.throws(() => ledger.append({ ...good, errorSignature: '([unclosed' }))
    assert.throws(() => ledger.append({ ...good, hitCount: 1.5 }))
    assert.throws(() => ledger.append({ ...good, scopeGlobs: [] }))
    assert.equal(ledger.all().length, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('empty or missing ledger is a clean slate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lesson-ledger-'))
  try {
    const ledger = new LessonLedger(join(dir, 'does-not-exist.jsonl'))
    assert.equal(ledger.all().length, 0)
    assert.equal(ledger.inject('any/file.py', 'any error').length, 0)
    assert.equal(ledger.gateLessons().length, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('GATE_PROMOTION_HITS is 2: one repeat graduates a prompt into a gate', () => {
  assert.equal(GATE_PROMOTION_HITS, 2)
})
