#!/usr/bin/env node
// R2 SYSTEM-PROMPT-PLACEMENT LIVE A/B (closes the one open clause of
// R2_LIVE_VERDICT.md: "The one-line ship needs either (a) an A/B with the
// directive in the system prompt, or (b) an operator decision").
//
// The user-prompt A/B (r2-live-ab.mjs) proved the directive wins when it
// rides in the USER prompt (18.33 -> 5.00 round trips, 3/3 vs 2/3 correct).
// Shipping it into src/constants/prompts.ts means it rides in the SYSTEM
// prompt of every session — a different placement that was unmeasured.
//
// Method: identical harness to r2-live-ab.mjs (same question, same ground
// truth, same scoring, same retry-on-hang rule), except:
//   baseline:   plain question, no directive anywhere
//   treatment:  plain question + directive via --append-system-prompt
// Both arms run fresh in this bench so the comparison is same-session.
// If treatment wins, ship the one-liner into src/constants/prompts.ts.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPS = Number(process.env.R2_REPS ?? 3);
const ROOT = new URL('../..', import.meta.url).pathname;
const ENV_FILE = join(ROOT, 'deepseek.env');

const QUESTION = `In the directory src/harness/foundry, find all files that call the function "invariant(" more than 20 times, and report for each such file: the file name, the exact call count, and whether it also imports "digest". Answer as a compact JSON object mapping file name to {calls, importsDigest}.`;

const DIRECTIVE = `Before answering, plan the search as ONE bounded shell pipeline when multiple search/filter/count steps are needed (e.g. combine grep, sort, and wc in a single command), rather than iterating per-step tool calls. Show only the final condensed result.`;

function loadEnv() {
  const env = { ...process.env };
  for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (m && !(m[1] in env)) env[m[1]] = m[2];
  }
  return env;
}

function groundTruth() {
  const out = {};
  for (const f of execFileSync('grep', ['-rl', 'invariant(', join(ROOT, 'src/harness/foundry'), '--include=*.ts']).toString().split('\n')) {
    if (!f) continue;
    const text = readFileSync(f, 'utf8');
    const calls = (text.match(/invariant\(/g) ?? []).length;
    if (calls > 20) {
      const name = f.slice(f.lastIndexOf('/') + 1);
      out[name] = { calls, importsDigest: /^import .*digest/m.test(text) };
    }
  }
  return out;
}

function parseStreamJson(text) {
  let assistant = 0, toolUses = 0, toolResults = 0, resultText = '';
  for (const line of text.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    let evt; try { evt = JSON.parse(line); } catch { continue; }
    if (evt.type === 'assistant') {
      assistant++;
      for (const block of evt.message?.content ?? []) if (block.type === 'tool_use') toolUses++;
    } else if (evt.type === 'user') {
      for (const block of evt.message?.content ?? []) if (block.type === 'tool_result') toolResults++;
    } else if (evt.type === 'result') {
      resultText = evt.result ?? '';
    }
  }
  return { assistant, toolUses, toolResults, resultText };
}

function extractAnswerJson(text) {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates = [];
  if (fence) candidates.push(fence[1]);
  const first = text.indexOf('{'), last = text.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  for (const c of candidates) {
    try { return JSON.parse(c); } catch { /* try next */ }
  }
  return null;
}

function scoreAnswer(text, truth) {
  const ans = extractAnswerJson(text);
  if (!ans || typeof ans !== 'object') return { correct: false, fileScore: 0, notes: 'no parsable JSON object' };
  const norm = {};
  for (const [k, v] of Object.entries(ans)) norm[k.split('/').pop()] = v;
  let matches = 0;
  const problems = [];
  for (const [name, want] of Object.entries(truth)) {
    const got = norm[name];
    if (!got) { problems.push(`missing ${name}`); continue; }
    const calls = Number(got.calls);
    const callsOk = calls === want.calls || (name === 'kernel.ts' && calls === want.calls - 1);
    const digestOk = Boolean(got.importsDigest) === want.importsDigest;
    if (callsOk && digestOk) matches++;
    else problems.push(`${name}: got {calls:${got.calls}, importsDigest:${got.importsDigest}} want {calls:${want.calls}, importsDigest:${want.importsDigest}}${name === 'kernel.ts' ? ' (or calls ' + (want.calls - 1) + ')' : ''}`);
  }
  const extra = Object.keys(norm).filter(k => !(k in truth));
  if (extra.length) problems.push(`extra files: ${extra.join(', ')}`);
  const fileScore = +(matches / Object.keys(truth).length).toFixed(3);
  return { correct: problems.length === 0, fileScore, notes: problems.slice(0, 4).join('; ') };
}

function runOnce(env, arm, rep, attempt) {
  const args = ['--print', '--output-format', 'stream-json', '--verbose',
    '--model', 'GLM-5.3'];
  if (arm === 'treatment') args.push('--append-system-prompt', DIRECTIVE);
  args.push(QUESTION);
  const started = Date.now();
  const r = spawnSync(join(ROOT, 'future-code'), args,
    { cwd: ROOT, env: { ...env, FUTURE_CODE_PROFILE_STARTUP: '' }, encoding: 'utf8', timeout: 600_000, stdio: ['ignore', 'pipe', 'pipe'] });
  return { attempt, exit: r.status, wallS: +((Date.now() - started) / 1000).toFixed(1),
    stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function runTrial(env, arm, rep) {
  const temp = mkdtempSync(join(tmpdir(), 'r2-sp-'));
  try {
    let r = runOnce(env, arm, rep, 1);
    const events = parseStreamJson(r.stdout);
    if ((r.exit !== 0 || events.assistant === 0) && r.stderr === '') {
      console.error(`  ${arm} rep ${rep}: zero-output run (exit ${r.exit}, ${r.wallS}s), retrying once`);
      r = runOnce(env, arm, rep, 2);
    }
    const metrics = parseStreamJson(r.stdout);
    const { correct, fileScore, notes } = scoreAnswer(metrics.resultText, TRUTH);
    return { arm, rep, exit: r.exit, attempts: r.attempt, wallS: r.wallS, ...metrics, correct, fileScore, notes,
      answerTail: (metrics.resultText ?? '').slice(0, 300), stderr: (r.stderr ?? '').slice(-200) };
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

const env = loadEnv();
const TRUTH = groundTruth();
const rows = [];
const RESULTS_PATH = new URL('./r2-systemprompt-results.json', import.meta.url);

function persist(rows) {
  const avg = (a, k) => +(a.reduce((s, r) => s + (r[k] ?? 0), 0) / a.length).toFixed(2);
  const base = rows.filter(r => r.arm === 'baseline');
  const treat = rows.filter(r => r.arm === 'treatment');
  const report = {
    schema: 1, experiment: 'r2-systemprompt-composed-exploration', reps: REPS,
    model: 'GLM-5.3', question: QUESTION, directive: DIRECTIVE,
    placement: 'system prompt via --append-system-prompt (treatment arm only)',
    groundTruth: TRUTH,
    rows,
    summary: {
      baselineRoundTrips: avg(base, 'assistant'),
      treatmentRoundTrips: avg(treat, 'assistant'),
      baselineToolUses: avg(base, 'toolUses'),
      treatmentToolUses: avg(treat, 'toolUses'),
      baselineWallS: avg(base, 'wallS'),
      treatmentWallS: avg(treat, 'wallS'),
      baselineCorrect: base.filter(r => r.correct).length,
      treatmentCorrect: treat.filter(r => r.correct).length,
      baselineFileScore: avg(base, 'fileScore'),
      treatmentFileScore: avg(treat, 'fileScore'),
      roundTripReductionX: +(avg(base, 'assistant') / Math.max(0.01, avg(treat, 'assistant'))).toFixed(2),
    },
  };
  writeFileSync(RESULTS_PATH, JSON.stringify(report, null, 2) + '\n');
  return report;
}

for (let rep = 1; rep <= REPS; rep++) {
  console.error(`baseline rep ${rep}...`);
  rows.push(runTrial(env, 'baseline', rep));
  persist(rows);
}
for (let rep = 1; rep <= REPS; rep++) {
  console.error(`treatment rep ${rep}...`);
  rows.push(runTrial(env, 'treatment', rep));
  persist(rows);
}

const report = persist(rows);
console.log(JSON.stringify(report.summary, null, 2));
for (const r of rows) console.log(r.arm, 'rep', r.rep, 'exit', r.exit, 'attempts', r.attempts, 'assistant', r.assistant, 'toolUses', r.toolUses, 'correct', r.correct, 'fileScore', r.fileScore, 'notes:', r.notes ?? '');
