#!/usr/bin/env node
/** K4 bench: idle-polish loop halt — v3 ProgressEvaluator vs the existing
 * tokenBudget.ts diminishing-returns rule (delta < 500 tokens over 3
 * continuations).
 *
 * Scenario A (idle polish): the task is DONE and verified; the agent keeps
 * emitting ~600-token polish turns (reformatting, comment tweaks). The
 * tokenBudget rule sees 600 > 500 and continues indefinitely.
 * Scenario B (genuine slow progress): 4 cycles each verifying a real node;
 * neither arm may halt prematurely.
 * Scenario C (completed task): both arms must allow the completion turn and
 * demand zero extra polish turns.
 * Deterministic; writes results.json. */
import { writeFileSync } from "node:fs";

const repoRoot = new URL("../../..", import.meta.url).pathname;
const { ProgressEvaluator } = await import(`${repoRoot}/src/harness/kernel-v3/progressEvaluator.ts`);

const MAX_TURNS = 20;

// Baseline: the frozen semantics of src/query/tokenBudget.ts (thresholds
// DIMINISHING_THRESHOLD=500, COMPLETION_THRESHOLD=0.9). Reproduced inline
// because its .js import specifier does not resolve under strip-types.
function makeBaselineTracker() { return { continuationCount: 0, lastDeltaTokens: 0, lastGlobalTurnTokens: 0 }; }
function baselineCheck(tracker, budget, globalTurnTokens) {
  const DIMINISHING_THRESHOLD = 500, COMPLETION_THRESHOLD = 0.9;
  const turnTokens = globalTurnTokens;
  const deltaSinceLastCheck = globalTurnTokens - tracker.lastGlobalTurnTokens;
  const isDiminishing = tracker.continuationCount >= 3 && deltaSinceLastCheck < DIMINISHING_THRESHOLD && tracker.lastDeltaTokens < DIMINISHING_THRESHOLD;
  if (!isDiminishing && turnTokens < budget * COMPLETION_THRESHOLD) {
    tracker.continuationCount++; tracker.lastDeltaTokens = deltaSinceLastCheck; tracker.lastGlobalTurnTokens = globalTurnTokens;
    return { action: "continue" };
  }
  return { action: "stop" };
}

// --- baseline: tokenBudget.ts rule ---
function baselineIdlePolish() {
  const tracker = makeBaselineTracker();
  const budget = 1_000_000;
  let turns = 0;
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    // Each polish turn emits ~600 output tokens (above the 500 threshold).
    const globalTurnTokens = 600 * (turn + 1);
    const decision = baselineCheck(tracker, budget, globalTurnTokens);
    if (decision.action === "continue") turns++;
    else break;
  }
  return { extraTurns: turns, halted: turns < MAX_TURNS };
}

function treatmentIdlePolish() {
  const ev = new ProgressEvaluator({ taskId: "t0", mainlineWeight: 0.5, verified: false, stale: false });
  let turns = 0;
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const d = ev.evaluate({
      turn, mainlineNodes: [
        { taskId: "t0", mainlineWeight: 0.5, verified: true, stale: false },
        { taskId: "t1", mainlineWeight: 0.5, verified: true, stale: false },
      ],
      inputTokens: 8_000, outputTokens: 600, toolCalls: 2,
      epistemicDisambiguation: false, checkPassVectorChanged: false, staleNodesCleared: 0,
    });
    if (d.nextLifecycleAction === "TERMINATE_VERIFIED_COMPLETE") break;
    if (d.nextLifecycleAction === "HALT_DIMINISHING_RETURNS") { turns++; break; }
    turns++;
  }
  return { extraTurns: turns, halted: true };
}

// Genuine slow progress control.
function baselineGenuine() {
  const tracker = makeBaselineTracker();
  const budget = 1_000_000;
  let haltedEarly = 0;
  for (let turn = 0; turn < 4; turn++) {
    const globalTurnTokens = 2_000 * (turn + 1);
    const decision = baselineCheck(tracker, budget, globalTurnTokens);
    if (decision.action === "stop") haltedEarly++;
  }
  return { haltedEarly };
}

function treatmentGenuine() {
  const ev = new ProgressEvaluator({ taskId: "t0", mainlineWeight: 0.25, verified: false, stale: false });
  let haltedEarly = 0;
  const weights = [[0.25, false], [0.5, false], [0.75, false], [1.0, true]];
  for (let turn = 0; turn < 4; turn++) {
    const d = ev.evaluate({
      turn,
      mainlineNodes: [
        { taskId: "t0", mainlineWeight: weights[turn][0], verified: true, stale: false },
        { taskId: "rest", mainlineWeight: 1 - weights[turn][0], verified: false, stale: false },
      ],
      inputTokens: 10_000, outputTokens: 3_000, toolCalls: 3,
      epistemicDisambiguation: false, checkPassVectorChanged: true, staleNodesCleared: 0,
    });
    if (d.nextLifecycleAction === "HALT_DIMINISHING_RETURNS" || d.nextLifecycleAction === "FORCE_INSIGHT_REFRAME") haltedEarly++;
  }
  return { haltedEarly };
}

// Completed task: zero extra polish turns demanded.
function completedControl() {
  const ev = new ProgressEvaluator({ taskId: "t0", mainlineWeight: 0.5, verified: false, stale: false });
  const d = ev.evaluate({
    turn: 0,
    mainlineNodes: [
      { taskId: "t0", mainlineWeight: 0.5, verified: true, stale: false },
      { taskId: "t1", mainlineWeight: 0.5, verified: true, stale: false },
    ],
    inputTokens: 10_000, outputTokens: 3_000, toolCalls: 3,
    epistemicDisambiguation: false, checkPassVectorChanged: true, staleNodesCleared: 0,
  });
  return { action: d.nextLifecycleAction, extraPolishTurns: d.polishTurnsSinceComplete - 1 };
}

const baselineIdle = baselineIdlePolish();
const treatmentIdle = treatmentIdlePolish();
const baselineG = baselineGenuine();
const treatmentG = treatmentGenuine();
const completed = completedControl();
const results = {
  schema: "kernel-v3/k4/1",
  question: "Does the progress evaluator halt idle polishing and completed-task overrun that the tokenBudget rule misses, without premature halts?",
  arms: {
    idlePolish: { baseline: baselineIdle, treatment: treatmentIdle },
    genuineSlowProgress: { baseline: baselineG, treatment: treatmentG },
    completedTask: completed,
  },
  summary: {
    idlePolishExtraTurns: { baseline: baselineIdle.extraTurns, treatment: treatmentIdle.extraTurns },
    idlePolishHalted: { baseline: baselineIdle.halted, treatment: treatmentIdle.halted },
    genuineProgressPrematureHalts: { baseline: baselineG.haltedEarly, treatment: treatmentG.haltedEarly },
    completedExtraPolishTurns: completed.extraPolishTurns,
  },
};
writeFileSync(new URL("./results.json", import.meta.url), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results.summary, null, 2));
