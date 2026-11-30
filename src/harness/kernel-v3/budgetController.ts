/** FC-Kernel v3 Stage 5: global resource budget controller.
 *
 * Hard pool split between mainline and side-branch work, per-side-branch
 * caps, and a two-tier I/O-token-ratio throttle ending in CIRCUIT_BREAK_IO.
 * Pure host arithmetic — no model, no scheduler authority; callers ask for
 * a step allocation and receive an admission decision. */
import { invariant } from "../foundry/kernel.ts";

export interface GlobalBudgetState {
  totalTokenCap: number;
  consumedInputTokens: number;
  consumedOutputTokens: number;
  mainlinePoolRemainingPct: number;
  sideBranchPoolRemainingPct: number;
  maxTurnsRemaining: number;
  toolCallQuotaRemaining: number;
}

export interface PlannedNode {
  taskId: string;
  isSideBranch: boolean;
  sideBranchKey?: string;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  toolCalls: number;
}

export type StepDecision =
  | "ADMIT"
  | "THROTTLE_TIER1"
  | "CIRCUIT_BREAK_IO"
  | "REJECT_SIDE_CAP"
  | "REJECT_MAINLINE_EXHAUSTED";

export interface StepAllocation {
  decision: StepDecision;
  reason: string;
  ephemeralInjectionCapBytes: number;
  mergedToolQueriesRequired: boolean;
  pointerOnlyMode: boolean;
}

export interface BudgetConfig {
  mainlinePoolPct: number;        // >= 0.8 per the plan
  sideBranchPoolPct: number;      // <= 0.2 per the plan
  maxSideBranchSharePct: number;  // single side branch <= 0.08 of total
  maxSideBranchTurns: number;     // 4 consecutive turns
  maxSideBranchToolCalls: number; // 6 tool calls
  tier1IoRatio: number;           // 35
  circuitBreakIoRatio: number;    // 48
  hardIoRedline: number;          // 50
}

export const DEFAULT_BUDGET_CONFIG: BudgetConfig = {
  mainlinePoolPct: 0.8,
  sideBranchPoolPct: 0.2,
  maxSideBranchSharePct: 0.08,
  maxSideBranchTurns: 4,
  maxSideBranchToolCalls: 6,
  tier1IoRatio: 35,
  circuitBreakIoRatio: 48,
  hardIoRedline: 50,
};

export interface SideBranchLedger {
  consumedTokens: number;
  consecutiveTurns: number;
  toolCalls: number;
}

/** Tracks per-side-branch consumption so caps are enforced per branch, not
 * just pooled. Host-owned; callers report usage after each admitted step. */
export class BudgetController {
  private readonly config: BudgetConfig;
  private readonly sideBranches = new Map<string, SideBranchLedger>();

  constructor(config: Partial<BudgetConfig> = {}) {
    this.config = { ...DEFAULT_BUDGET_CONFIG, ...config };
    invariant(this.config.mainlinePoolPct >= 0.79, "mainline pool must hold >= 80% of the budget");
    invariant(this.config.sideBranchPoolPct <= 0.21, "side-branch pool hard cap is 20%");
    invariant(this.config.mainlinePoolPct + this.config.sideBranchPoolPct <= 1.0001, "pool split exceeds 100%");
  }

  allocateStep(state: GlobalBudgetState, node: PlannedNode): StepAllocation {
    const totalConsumed = state.consumedInputTokens + state.consumedOutputTokens;
    const ioRatio = state.consumedOutputTokens === 0 ? (state.consumedInputTokens > 0 ? Infinity : 0)
      : state.consumedInputTokens / state.consumedOutputTokens;
    // Tiered I/O throttle applies to every branch.
    const projectedIn = state.consumedInputTokens + node.estimatedInputTokens;
    const projectedOut = state.consumedOutputTokens + node.estimatedOutputTokens;
    const projectedRatio = projectedOut === 0 ? Infinity : projectedIn / projectedOut;
    if (ioRatio > this.config.circuitBreakIoRatio && projectedRatio > this.config.hardIoRedline) {
      return { decision: "CIRCUIT_BREAK_IO", reason: `session I/O ratio ${formatRatio(ioRatio)} exceeds circuit threshold ${this.config.circuitBreakIoRatio}:1 and would breach the ${this.config.hardIoRedline}:1 hard redline`,
        ephemeralInjectionCapBytes: 0, mergedToolQueriesRequired: true, pointerOnlyMode: true };
    }
    if (node.isSideBranch) {
      const key = node.sideBranchKey ?? node.taskId;
      const ledger = this.sideBranches.get(key) ?? { consumedTokens: 0, consecutiveTurns: 0, toolCalls: 0 };
      const sidePoolTokens = state.totalTokenCap * this.config.sideBranchPoolPct * (state.sideBranchPoolRemainingPct / Math.max(this.config.sideBranchPoolPct, 1e-9));
      if (ledger.consumedTokens + node.estimatedInputTokens + node.estimatedOutputTokens > sidePoolTokens ||
          ledger.consumedTokens + node.estimatedInputTokens + node.estimatedOutputTokens > state.totalTokenCap * this.config.maxSideBranchSharePct) {
        return { decision: "REJECT_SIDE_CAP", reason: `side branch ${key} exhausted its ${Math.round(this.config.maxSideBranchSharePct * 100)}% total-budget share or the 20% side pool`,
          ephemeralInjectionCapBytes: 0, mergedToolQueriesRequired: true, pointerOnlyMode: false };
      }
      if (ledger.consecutiveTurns >= this.config.maxSideBranchTurns || ledger.toolCalls >= this.config.maxSideBranchToolCalls) {
        return { decision: "REJECT_SIDE_CAP", reason: `side branch ${key} hit its consecutive-turn (${this.config.maxSideBranchTurns}) or tool-call (${this.config.maxSideBranchToolCalls}) cap`,
          ephemeralInjectionCapBytes: 0, mergedToolQueriesRequired: true, pointerOnlyMode: false };
      }
      if (ioRatio > this.config.tier1IoRatio) {
        return { decision: "THROTTLE_TIER1", reason: `session I/O ratio ${formatRatio(ioRatio)} in tier-1 band; side branch throttled to 2,000 B injection and merged queries`,
          ephemeralInjectionCapBytes: 2_000, mergedToolQueriesRequired: true, pointerOnlyMode: false };
      }
      return { decision: "ADMIT", reason: "side branch within pool and caps", ephemeralInjectionCapBytes: 4_000, mergedToolQueriesRequired: false, pointerOnlyMode: false };
    }
    // Mainline path.
    const mainlineRemaining = state.totalTokenCap * this.config.mainlinePoolPct * state.mainlinePoolRemainingPct;
    if (node.estimatedInputTokens + node.estimatedOutputTokens > mainlineRemaining || state.maxTurnsRemaining <= 0 || state.toolCallQuotaRemaining < node.toolCalls) {
      return { decision: "REJECT_MAINLINE_EXHAUSTED", reason: "mainline pool, turn budget or tool quota exhausted",
        ephemeralInjectionCapBytes: 0, mergedToolQueriesRequired: true, pointerOnlyMode: false };
    }
    if (ioRatio > this.config.tier1IoRatio) {
      return { decision: "THROTTLE_TIER1", reason: `session I/O ratio ${formatRatio(ioRatio)} in tier-1 band; injection halved and merged queries required`,
        ephemeralInjectionCapBytes: 2_000, mergedToolQueriesRequired: true, pointerOnlyMode: false };
    }
    return { decision: "ADMIT", reason: "mainline step within budget", ephemeralInjectionCapBytes: 4_000, mergedToolQueriesRequired: false, pointerOnlyMode: false };
  }

  /** Caller reports an executed step so per-branch ledgers stay accurate. */
  reportExecution(node: PlannedNode, inputTokens: number, outputTokens: number, toolCalls: number): void {
    if (!node.isSideBranch) return;
    const key = node.sideBranchKey ?? node.taskId;
    const ledger = this.sideBranches.get(key) ?? { consumedTokens: 0, consecutiveTurns: 0, toolCalls: 0 };
    ledger.consumedTokens += inputTokens + outputTokens;
    ledger.consecutiveTurns += 1;
    ledger.toolCalls += toolCalls;
    this.sideBranches.set(key, ledger);
  }

  /** A different step type resets the consecutive-turn counter for a branch. */
  resetConsecutiveTurns(sideBranchKey: string): void {
    const ledger = this.sideBranches.get(sideBranchKey);
    if (ledger) { ledger.consecutiveTurns = 0; this.sideBranches.set(sideBranchKey, ledger); }
  }

  sideBranchLedger(key: string): SideBranchLedger | undefined {
    return this.sideBranches.get(key);
  }
}

function formatRatio(ratio: number): string {
  return ratio === Infinity ? "∞" : ratio.toFixed(1);
}
