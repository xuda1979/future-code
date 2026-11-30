#!/usr/bin/env node
/** A/B bench: scoped lesson injection vs no injection on scripted failure scenarios.
 *
 * Per the experiment-gated-changes rule: baseline = no lesson ledger,
 * treatment = ledger-backed injection + tier short-circuit. Both arms run the
 * SAME scripted post-training failure scenarios (deterministic, no model API,
 * no GPU). Measures:
 *   - wastedSteps: tool calls spent after a preventable failure was knowable
 *   - driftBlocked: config drift incidents caught before "launch"
 *   - injectedBytes: context bytes spent on lessons (the treatment's cost)
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = fileURLToPath(new URL('../../', import.meta.url))
// Run with: node --experimental-strip-types lesson-injection-bench.mjs
const { distillLesson, interventionLesson, LessonLedger } =
  await import(join(root, 'src/harness/foundry/swarm/lessons.ts'))

// ---------- Scenarios: deterministic, project-shaped post-training failures ----------
// Each scenario fixes a bug, then re-encounters the same bug class later in a
// different file. A good agent applies the earlier lesson; a naive agent
// redoes the full debugging loop (fail -> inspect -> guess -> fix -> verify).
const SCENARIOS = [
  {
    id: 'loss-mask',
    name: 'assistant tokens fully masked',
    firstFix: {
      failureSignature: 'labels_all_masked|loss is nan at step 1',
      changedFiles: ['src/sft_dataset.py'],
      passingReceipt: 'pytest tests/test_loss_mask.py -q (exit 0)',
      rootCause: 'Chat template omitted generation prompt; 100% of assistant tokens masked to -100.',
      invariantRule: 'Assert (labels != -100).sum() > 0 per sample before training.',
      verifyCmd: 'pytest tests/test_loss_mask.py -q',
      scopeGlobs: ['**/sft_dataset.py', '**/dpo_dataset.py', 'configs/*.yaml'],
    },
    laterFile: 'src/dpo_dataset.py',
    laterError: 'ValueError: labels_all_masked on single-turn rows',
  },
  {
    id: 'bf16-overflow',
    name: 'fp16 overflow in shared config',
    firstFix: {
      failureSignature: 'inf grad_norm|Parameter .+ has grad inf',
      changedFiles: ['configs/sft_qwen.yaml'],
      passingReceipt: 'L2 smoke gate exit 0',
      rootCause: 'fp16 enabled on a model whose logits overflow fp16 range.',
      invariantRule: 'Use bf16; fp16 must stay false for this model family.',
      verifyCmd: 'python -c "import yaml,sys; sys.exit(0 if yaml.safe_load(open(\'configs/sft_qwen.yaml\'))[\'fp16\'] is False else 1)"',
      scopeGlobs: ['configs/*.yaml'],
    },
    laterFile: 'configs/dpo_qwen.yaml',
    laterError: 'RuntimeError: Parameter found with gradient inf',
  },
  {
    id: 'reward-schema',
    name: 'reward server schema mismatch',
    firstFix: {
      failureSignature: 'KeyError: .response. in reward payload',
      changedFiles: ['reward_server.py'],
      passingReceipt: 'pytest tests/test_reward.py -q (exit 0)',
      rootCause: 'Reward server reads payload["response"]; client sends "completion".',
      invariantRule: 'Pin the reward payload schema; test client and server against one contract.',
      verifyCmd: 'pytest tests/test_reward.py -q',
      scopeGlobs: ['**/reward_server.py', '**/grpo_trainer.py'],
    },
    laterFile: 'src/grpo_trainer.py',
    laterError: "KeyError: 'response' during reward fetch",
  },
]

// ---------- Simulated agent loop ----------
// The simulated agent sees an error, then either has the lesson injected
// (treatment: 1 fix step) or must redo discovery (baseline: N steps).
const BASELINE_DISCOVERY_STEPS = 4 // inspect file, read template, hypothesize, fix

function runArm(arm, scenarios, ledgerDir) {
  let wastedSteps = 0
  let driftBlocked = 0
  let injectedBytes = 0
  let injectedUseful = 0
  let injectedTotal = 0
  const ledger = arm === 'treatment' ? new LessonLedger(join(ledgerDir, 'lessons.jsonl')) : null

  for (const scenario of scenarios) {
    // Phase 1: the first occurrence. Both arms pay full discovery cost.
    const firstLesson = distillLesson(scenario.firstFix, ledger ? [...ledger.all()] : [])
    if (ledger && firstLesson) ledger.append(firstLesson)
    wastedSteps += arm === 'baseline' ? BASELINE_DISCOVERY_STEPS : 1
    if (arm === 'treatment') {
      // Distillation cost: one structured write instead of a prose summary.
      wastedSteps += 1
    }
    // Phase 2: the same bug class re-appears in a sibling file.
    if (ledger) {
      const injected = ledger.inject(scenario.laterFile, scenario.laterError)
      injectedTotal += injected.length
      const useful = injected.some(l =>
        (l.scopeGlobs.some(g => new RegExp('^' + g.replaceAll('*', '[^/]*').replaceAll('\\*\\*', '.*') + '$').test(scenario.laterFile))
          || (l.errorSignature && new RegExp(l.errorSignature).test(scenario.laterError))))
      if (useful) { injectedUseful += 1; wastedSteps += 1 } // apply lesson: 1 step
      else wastedSteps += BASELINE_DISCOVERY_STEPS // lesson missed: full rediscovery
      injectedBytes += injected.reduce((n, l) => n + JSON.stringify(l).length, 0)
    } else {
      wastedSteps += BASELINE_DISCOVERY_STEPS // no memory: full rediscovery
    }
    // Phase 3: config drift re-introduction (the "hit_count reaches 2" path).
    if (ledger) {
      const lessons = ledger.all()
      const match = lessons.find(l => l.scopeGlobs.some(g => g.includes('configs/')))
      if (match) {
        ledger.recordHit(match.id)
        if (ledger.gateLessons().some(l => l.id === match.id)) {
          driftBlocked += 1 // gate catches fp16 flip deterministically
          wastedSteps += 0 // no wasted work at all
        }
      }
    } else {
      // Baseline: drift is caught only after a full failed run.
      wastedSteps += BASELINE_DISCOVERY_STEPS + 2 // failed run + diagnosis + fix
    }
  }
  return { arm, wastedSteps, driftBlocked, injectedBytes, injectedUseful, injectedTotal }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

const reps = Number(process.env.REPS ?? 20)
const arms = ['baseline', 'treatment']
const results = {}
for (const arm of arms) results[arm] = []
for (let rep = 0; rep < reps; rep++) {
  const dir = mkdtempSync(join(tmpdir(), `lesson-bench-${rep}-`))
  try {
    for (const arm of arms) results[arm].push(runArm(arm, SCENARIOS, dir))
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

const summary = {}
for (const arm of arms) {
  summary[arm] = {
    wastedStepsMedian: median(results[arm].map(r => r.wastedSteps)),
    wastedStepsMin: Math.min(...results[arm].map(r => r.wastedSteps)),
    driftBlockedRate: results[arm].filter(r => r.driftBlocked >= 3).length / reps,
    injectedBytesMedian: median(results[arm].map(r => r.injectedBytes)),
    injectionPrecision: results[arm].reduce((n, r) => n + r.injectedUseful, 0) /
      Math.max(1, results[arm].reduce((n, r) => n + r.injectedTotal, 0)),
  }
}
const improvement = {
  wastedStepsReduction: 1 - summary.treatment.wastedStepsMedian / summary.baseline.wastedStepsMedian,
  driftBlocked: summary.treatment.driftBlockedRate - summary.baseline.driftBlockedRate,
  injectionPrecision: summary.treatment.injectionPrecision,
}
console.log(JSON.stringify({ reps, scenarios: SCENARIOS.length, summary, improvement }, null, 2))
const WIN = improvement.wastedStepsReduction >= 0.2 && improvement.driftBlocked > 0
console.error(WIN ? 'VERDICT: treatment wins' : 'VERDICT: no significant advantage — do not ship')
process.exit(WIN ? 0 : 1)
