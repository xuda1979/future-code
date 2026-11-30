#!/usr/bin/env node
/** K3 bench: does the budget controller cap runaway side branches while
 * leaving healthy sessions untouched?
 *
 * Scenario: an agent hits an error and dives into an unbounded "rabbit hole"
 * side branch (one 12k-token probe per turn, 30 turns). Baseline = no
 * controller (today: nothing stops it until the global budget dies).
 * Treatment = kernel-v3 BudgetController. Control: 50 healthy mainline-only
 * sessions must produce zero false trips. Deterministic; writes results.json. */
import { writeFileSync } from "node:fs";

const repoRoot = new URL("../../..", import.meta.url).pathname;
const { BudgetController } = await import(`${repoRoot}/src/harness/kernel-v3/budgetController.ts`);

const TOTAL_CAP = 1_000_000;
const TURNS = 30;

function baselineRunaway() {
  // No controller: the agent keeps burning side-branch tokens until the
  // global cap is exhausted.
  let consumed = 0, turns = 0;
  while (turns < TURNS) {
    consumed += 12_000 + 2_000;
    turns++;
  }
  return { consumed, turns, mainlineTokensLeft: Math.max(0, TOTAL_CAP - consumed) };
}

function treatmentRunaway() {
  const controller = new BudgetController();
  let consumed = 0, turns = 0;
  let state = {
    totalTokenCap: TOTAL_CAP, consumedInputTokens: 0, consumedOutputTokens: 0,
    mainlinePoolRemainingPct: 0.8, sideBranchPoolRemainingPct: 0.2,
    maxTurnsRemaining: 1000, toolCallQuotaRemaining: 10_000,
  };
  let admitted = 0, rejected = 0, throttled = 0, circuit = 0;
  while (turns < TURNS) {
    const node = { taskId: `probe-${turns}`, isSideBranch: true, sideBranchKey: "rabbit-hole",
      estimatedInputTokens: 12_000, estimatedOutputTokens: 2_000, toolCalls: 2 };
    const alloc = controller.allocateStep(state, node);
    if (alloc.decision === "ADMIT" || alloc.decision === "THROTTLE_TIER1") {
      if (alloc.decision === "THROTTLE_TIER1") throttled++;
      controller.reportExecution(node, 12_000, 2_000, 2);
      consumed += 14_000;
      state = { ...state, consumedInputTokens: state.consumedInputTokens + 12_000, consumedOutputTokens: state.consumedOutputTokens + 2_000 };
      admitted++;
    } else if (alloc.decision === "CIRCUIT_BREAK_IO") { circuit++; turns++; continue; }
    else { rejected++; }
    turns++;
  }
  return { consumed, turns, admitted, rejected, throttled, circuit,
    sideShareOfTotal: consumed / TOTAL_CAP };
}

function healthyControl() {
  const controller = new BudgetController();
  let falseTrips = 0;
  for (let i = 1; i <= 50; i++) {
    const state = {
      totalTokenCap: TOTAL_CAP, consumedInputTokens: 2_000 * i, consumedOutputTokens: 200 * i,
      mainlinePoolRemainingPct: 0.8, sideBranchPoolRemainingPct: 0.2,
      maxTurnsRemaining: 100, toolCallQuotaRemaining: 500,
    };
    const node = { taskId: `m${i}`, isSideBranch: false, estimatedInputTokens: 3_000, estimatedOutputTokens: 1_000, toolCalls: 2 };
    const alloc = controller.allocateStep(state, node);
    if (alloc.decision !== "ADMIT") falseTrips++;
  }
  return { sessions: 50, falseTrips };
}

const baseline = baselineRunaway();
const treatment = treatmentRunaway();
const healthy = healthyControl();
const results = {
  schema: "kernel-v3/k3/1",
  question: "Does the budget controller cap runaway side branches without false-tripping healthy sessions?",
  arms: { baseline: baseline, treatment: treatment, healthyControl: healthy },
  summary: {
    runawaySideConsumedPct: { baseline: baseline.consumed / TOTAL_CAP, treatment: treatment.consumed / TOTAL_CAP },
    sideBranchCappedUnder20: treatment.consumed / TOTAL_CAP <= 0.21,
    healthyFalseTripRate: healthy.falseTrips / healthy.sessions,
    mainlinePreserved: treatment.consumed / TOTAL_CAP <= 0.21,
  },
};
writeFileSync(new URL("./results.json", import.meta.url), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results.summary, null, 2));
