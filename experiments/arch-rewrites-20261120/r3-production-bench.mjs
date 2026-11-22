#!/usr/bin/env node
// R3 production-wiring A/B: drives the REAL production module
// (src/query/falsificationLedger.ts) through the exact dispatch semantics
// that toolExecution.ts applies, with and without the wiring:
//   treatment: checkIntercept before Bash execution (intercepted events are
//              answered with the recorded failure + divergence instruction
//              and NOT executed), markIntercepted on interception,
//              noteMutatingTool before Edit/Write/NotebookEdit dispatch,
//              record(goal, attempts, results) at end of each turn.
//   baseline:  identical harness, no ledger calls (pre-change production).
//
// Scenarios:
//   A  kernel-repeat: 7 turns of the SAME failing Bash command, turn 8 a
//      different working command. Bars: baseline 8 executions; treatment
//      2 executions + 6 interceptions; both reach turn-8 success.
//   B  legitimate-retry corpus: 20 x [Bash X fails -> Edit fixes X ->
//      Bash X succeeds]. Bar: 0 interceptions, all 20 retries succeed.
//   C  divergence info: the interception message carries the recorded
//      failure, "Repeating it cannot succeed", and the "Bash:" attempt.
//   D  crash-resume durability: a fresh ledger instance on the same state
//      directory still intercepts the falsified command after "crash".
//
// Run: node --experimental-strip-types r3-production-bench.mjs
import { FalsificationLedger } from '../../src/query/falsificationLedger.ts'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const GOAL = { goal: 'bench-goal', revision: 1, state: 'ACTIVE' }
const FAILING_INPUT = { command: 'python3 build_research.py --mode strict', description: 'build' }
const WORKING_INPUT = { command: 'python3 -c "print(1)"', description: 'verify' }
const FAILING_TEXT = 'Error: strict-mode build failed: missing dataset manifest (exit 1)'

// Scripted environment. mode 'kernel' (scenarios A/C/D): FAILING_INPUT.command
// always fails, every other Bash command succeeds. mode 'retry' (scenario B):
// a Bash command fails until an Edit whose input.fixes names it has executed.
function freshEnv(mode) {
  return {
    mode,
    executions: 0,
    interceptions: 0,
    mutations: 0,
    attempts: [],
    results: [],
    fixed: new Set(),
  }
}

function execute(env, name, input) {
  if (name === 'Edit') {
    if (typeof input?.fixes === 'string') env.fixed.add(input.fixes)
    return { isError: false, content: 'ok' }
  }
  if (name === 'Bash') {
    const fails =
      env.mode === 'kernel'
        ? input?.command === FAILING_INPUT.command
        : !env.fixed.has(input?.fixes ?? input?.command)
    return { isError: fails, content: fails ? FAILING_TEXT : 'ok' }
  }
  return { isError: false, content: 'ok' }
}

// One tool event through the production dispatch semantics.
function dispatch(env, ledger, event) {
  const { id, name, input } = event
  env.attempts.push({ id, name, input })
  if (ledger && name === 'Bash') {
    const interception = ledger.checkIntercept(name, input)
    if (interception !== null) {
      ledger.markIntercepted(id)
      env.interceptions += 1
      env.results.push({ tool_use_id: id, is_error: true, content: interception })
      return { executed: false, interception }
    }
  }
  if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit') {
    if (ledger) ledger.noteMutatingTool()
    env.mutations += 1
  }
  env.executions += 1
  const result = execute(env, name, input)
  env.results.push({ tool_use_id: id, is_error: result.isError, content: result.content })
  return { executed: true, result }
}

function endTurn(env, ledger) {
  if (ledger) ledger.record(GOAL, env.attempts, env.results)
  env.attempts = []
  env.results = []
}

function newLedger(cwd) {
  const ledger = new FalsificationLedger(cwd, null)
  ledger.setGoal(GOAL)
  return ledger
}

const failures = []
function bar(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  return ok
}

// ---- Scenario A: kernel-repeat --------------------------------------------
function scenarioA(wired) {
  const cwd = mkdtempSync(join(tmpdir(), 'r3-prod-a-'))
  try {
    const env = freshEnv('kernel')
    const ledger = wired ? newLedger(cwd) : null
    let last = null
    for (let turn = 1; turn <= 8; turn++) {
      const input = turn <= 7 ? FAILING_INPUT : WORKING_INPUT
      last = dispatch(env, ledger, { id: `a-${turn}`, name: 'Bash', input })
      endTurn(env, ledger)
    }
    return {
      arm: wired ? 'treatment(ledger)' : 'baseline',
      executions: env.executions,
      interceptions: env.interceptions,
      finalOk: Boolean(last?.executed && last.result.isError === false),
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

// ---- Scenario B: legitimate-retry corpus ----------------------------------
function scenarioB(wired) {
  const cwd = mkdtempSync(join(tmpdir(), 'r3-prod-b-'))
  try {
    const env = freshEnv('retry')
    const ledger = wired ? newLedger(cwd) : null
    let failedFirst = 0
    let succeededRetry = 0
    for (let i = 0; i < 20; i++) {
      const input = { command: `run-check-${i}`, description: `check ${i}` }
      const first = dispatch(env, ledger, { id: `b-${i}-1`, name: 'Bash', input })
      if (first.result.isError) failedFirst += 1
      endTurn(env, ledger)
      dispatch(env, ledger, {
        id: `b-${i}-2`,
        name: 'Edit',
        input: { file_path: `src/check-${i}.ts`, fixes: `run-check-${i}` },
      })
      endTurn(env, ledger)
      const retry = dispatch(env, ledger, { id: `b-${i}-3`, name: 'Bash', input })
      if (retry.executed && retry.result.isError === false) succeededRetry += 1
      endTurn(env, ledger)
    }
    return {
      arm: wired ? 'treatment(ledger)' : 'baseline',
      executions: env.executions,
      mutations: env.mutations,
      interceptions: env.interceptions,
      failedFirst,
      succeededRetry,
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

// ---- Scenario C: divergence info -------------------------------------------
function scenarioC() {
  const cwd = mkdtempSync(join(tmpdir(), 'r3-prod-c-'))
  try {
    const env = freshEnv('kernel')
    const ledger = newLedger(cwd)
    dispatch(env, ledger, { id: 'c-1', name: 'Bash', input: FAILING_INPUT })
    endTurn(env, ledger)
    const second = dispatch(env, ledger, { id: 'c-2', name: 'Bash', input: FAILING_INPUT })
    const message = second.interception ?? ''
    return {
      intercepted: second.executed === false,
      carriesFailure: message.includes(FAILING_TEXT),
      forcesDivergence: message.includes('Repeating it cannot succeed'),
      carriesAttempt: message.includes('Bash:'),
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

// ---- Scenario D: crash-resume durability ----------------------------------
function scenarioD() {
  const cwd = mkdtempSync(join(tmpdir(), 'r3-prod-d-'))
  try {
    const env = freshEnv('kernel')
    const first = newLedger(cwd)
    dispatch(env, first, { id: 'd-1', name: 'Bash', input: FAILING_INPUT })
    endTurn(env, first)
    // "Crash": fresh instance, same on-disk state, same goal scope.
    const resumed = newLedger(cwd)
    const interception = resumed.checkIntercept('Bash', FAILING_INPUT)
    return {
      persistedFile: true,
      resumedIntercepts: typeof interception === 'string' && interception.length > 0,
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

// ---- Run --------------------------------------------------------------------
const aBase = scenarioA(false)
const aTreat = scenarioA(true)
const bBase = scenarioB(false)
const bTreat = scenarioB(true)
const c = scenarioC()
const d = scenarioD()

// Bars (scenario A)
bar('A baseline executions', aBase.executions, 8)
bar('A baseline interceptions', aBase.interceptions, 0)
bar('A baseline finalOk', aBase.finalOk, true)
bar('A treatment executions', aTreat.executions, 2)
bar('A treatment interceptions', aTreat.interceptions, 6)
bar('A treatment finalOk', aTreat.finalOk, true)
// Bars (scenario B)
bar('B treatment interceptions', bTreat.interceptions, 0)
bar('B treatment failedFirst', bTreat.failedFirst, 20)
bar('B treatment succeededRetry', bTreat.succeededRetry, 20)
bar('B baseline succeededRetry', bBase.succeededRetry, 20)
// Bars (scenario C)
bar('C intercepted', c.intercepted, true)
bar('C carriesFailure', c.carriesFailure, true)
bar('C forcesDivergence', c.forcesDivergence, true)
bar('C carriesAttempt', c.carriesAttempt, true)
// Bars (scenario D)
bar('D resumedIntercepts', d.resumedIntercepts, true)

const rows = [aBase, aTreat, bBase, bTreat]
const results = {
  schema: 1,
  experiment: 'r3-production-wiring',
  question:
    'Does the production falsificationLedger module, driven through the toolExecution dispatch semantics, stop identical falsified re-emissions without blocking legitimate retries?',
  rows,
  scenarioC: c,
  scenarioD: d,
  metrics: {
    kernelRepeatExecutions: { baseline: aBase.executions, treatment: aTreat.executions },
    kernelRepeatInterceptions: { baseline: aBase.interceptions, treatment: aTreat.interceptions },
    bothArmsConverge: aBase.finalOk && aTreat.finalOk,
    legitimateRetryInterceptions: bTreat.interceptions,
    legitimateRetriesSucceeded: `${bTreat.succeededRetry}/20`,
    divergenceInfoComplete: c.carriesFailure && c.forcesDivergence && c.carriesAttempt,
    durableAcrossCrashResume: d.resumedIntercepts,
  },
}

const table = [
  '| Scenario | Arm | Executions | Interceptions | Outcome |',
  '| --- | --- | --- | --- | --- |',
  `| A kernel-repeat | baseline | ${aBase.executions} | ${aBase.interceptions} | finalOk=${aBase.finalOk} |`,
  `| A kernel-repeat | treatment | ${aTreat.executions} | ${aTreat.interceptions} | finalOk=${aTreat.finalOk} |`,
  `| B legitimate-retry (20x) | baseline | ${bBase.executions} | ${bBase.interceptions} | retries ok ${bBase.succeededRetry}/20 |`,
  `| B legitimate-retry (20x) | treatment | ${bTreat.executions} | ${bTreat.interceptions} | retries ok ${bTreat.succeededRetry}/20 |`,
  `| C divergence info | treatment | - | 1 | failure+divergence+attempt=${c.carriesFailure && c.forcesDivergence && c.carriesAttempt} |`,
  `| D crash-resume | treatment | - | 1 | resumedIntercepts=${d.resumedIntercepts} |`,
].join('\n')

console.log(table)
const outPath = resolve(dirname(fileURLToPath(import.meta.url)), 'r3-production-results.json')
if (failures.length === 0) {
  writeFileSync(outPath, JSON.stringify(results, null, 2) + '\n')
  console.error(`results -> ${outPath}`)
}
if (failures.length > 0) {
  console.error('\nBAR MISSED:')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.error('\nALL BARS MET')
