import { test } from "node:test";
import assert from "node:assert/strict";
import { BudgetController, DEFAULT_BUDGET_CONFIG } from "../../src/harness/kernel-v3/budgetController.ts";
import type { GlobalBudgetState, PlannedNode } from "../../src/harness/kernel-v3/budgetController.ts";

function state(overrides: Partial<GlobalBudgetState> = {}): GlobalBudgetState {
  return {
    totalTokenCap: 1_000_000,
    consumedInputTokens: 0,
    consumedOutputTokens: 0,
    mainlinePoolRemainingPct: 0.8,
    sideBranchPoolRemainingPct: 0.2,
    maxTurnsRemaining: 100,
    toolCallQuotaRemaining: 500,
    ...overrides,
  };
}

test("mainline step within budget is admitted with full injection cap", () => {
  const controller = new BudgetController();
  const node: PlannedNode = { taskId: "main-1", isSideBranch: false, estimatedInputTokens: 5_000, estimatedOutputTokens: 2_000, toolCalls: 3 };
  const alloc = controller.allocateStep(state(), node);
  assert.equal(alloc.decision, "ADMIT");
  assert.equal(alloc.ephemeralInjectionCapBytes, 4_000);
});

test("runaway side branch is capped at its 8% total-budget share", () => {
  const controller = new BudgetController();
  // Burn the single-branch share across successive admissions.
  for (let i = 0; i < 6; i++) {
    const node: PlannedNode = { taskId: `side-${i}`, isSideBranch: true, sideBranchKey: "rabbit-hole", estimatedInputTokens: 10_000, estimatedOutputTokens: 2_000, toolCalls: 1 };
    const alloc = controller.allocateStep(state(), node);
    if (alloc.decision === "REJECT_SIDE_CAP") break;
    controller.reportExecution(node, 10_000, 2_000, 1);
  }
  const ledger = controller.sideBranchLedger("rabbit-hole")!;
  assert.ok(ledger.consumedTokens <= DEFAULT_BUDGET_CONFIG.maxSideBranchSharePct * 1_000_000 + 12_000);
  const next: PlannedNode = { taskId: "side-overflow", isSideBranch: true, sideBranchKey: "rabbit-hole", estimatedInputTokens: 10_000, estimatedOutputTokens: 2_000, toolCalls: 1 };
  assert.equal(controller.allocateStep(state(), next).decision, "REJECT_SIDE_CAP");
});

test("side branch consecutive-turn and tool-call caps fire", () => {
  const controller = new BudgetController();
  for (let i = 0; i < 4; i++) {
    const node: PlannedNode = { taskId: "s", isSideBranch: true, sideBranchKey: "probe", estimatedInputTokens: 1_000, estimatedOutputTokens: 1_000, toolCalls: 1 };
    const alloc = controller.allocateStep(state(), node);
    if (alloc.decision === "REJECT_SIDE_CAP") break;
    controller.reportExecution(node, 1_000, 1_000, 2);
  }
  const node: PlannedNode = { taskId: "s", isSideBranch: true, sideBranchKey: "probe", estimatedInputTokens: 1_000, estimatedOutputTokens: 1_000, toolCalls: 1 };
  assert.equal(controller.allocateStep(state(), node).decision, "REJECT_SIDE_CAP");
});

test("tier-1 throttle halves injection in the 35:1..48:1 band", () => {
  const controller = new BudgetController();
  const s = state({ consumedInputTokens: 36_000, consumedOutputTokens: 1_000 }); // 36:1
  const main: PlannedNode = { taskId: "m", isSideBranch: false, estimatedInputTokens: 1_000, estimatedOutputTokens: 100, toolCalls: 1 };
  const alloc = controller.allocateStep(s, main);
  assert.equal(alloc.decision, "THROTTLE_TIER1");
  assert.equal(alloc.ephemeralInjectionCapBytes, 2_000);
  assert.equal(alloc.mergedToolQueriesRequired, true);
});

test("circuit break fires past 48:1 when the redline would be breached", () => {
  const controller = new BudgetController();
  const s = state({ consumedInputTokens: 49_000, consumedOutputTokens: 1_000 }); // 49:1
  const heavy: PlannedNode = { taskId: "m", isSideBranch: false, estimatedInputTokens: 2_000, estimatedOutputTokens: 10, toolCalls: 1 };
  const alloc = controller.allocateStep(s, heavy);
  assert.equal(alloc.decision, "CIRCUIT_BREAK_IO");
  assert.equal(alloc.pointerOnlyMode, true);
  assert.equal(alloc.ephemeralInjectionCapBytes, 0);
});

test("healthy sessions never trip: 50 random-ish healthy states all admit", () => {
  const controller = new BudgetController();
  let falseTrips = 0;
  for (let i = 1; i <= 50; i++) {
    // Healthy: I/O ratio between 3:1 and 20:1, well inside the budget.
    const s = state({ consumedInputTokens: 2_000 * i, consumedOutputTokens: 200 * i });
    const node: PlannedNode = { taskId: `m${i}`, isSideBranch: false, estimatedInputTokens: 3_000, estimatedOutputTokens: 1_000, toolCalls: 2 };
    const alloc = controller.allocateStep(s, node);
    if (alloc.decision === "CIRCUIT_BREAK_IO" || alloc.decision === "REJECT_MAINLINE_EXHAUSTED" || alloc.decision === "THROTTLE_TIER1") falseTrips++;
  }
  assert.equal(falseTrips, 0);
});

test("mainline pool cannot be starved by side-branch configuration", () => {
  assert.throws(() => new BudgetController({ mainlinePoolPct: 0.5 }), /mainline pool/);
  assert.throws(() => new BudgetController({ sideBranchPoolPct: 0.4 }), /side-branch pool/);
});

test("mainline exhaustion is rejected, not silently truncated", () => {
  const controller = new BudgetController();
  const s = state({ mainlinePoolRemainingPct: 0.0001, maxTurnsRemaining: 1 });
  const node: PlannedNode = { taskId: "m", isSideBranch: false, estimatedInputTokens: 100_000, estimatedOutputTokens: 50_000, toolCalls: 1 };
  assert.equal(controller.allocateStep(s, node).decision, "REJECT_MAINLINE_EXHAUSTED");
});
