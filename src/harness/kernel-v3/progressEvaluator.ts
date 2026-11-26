/** FC-Kernel v3 Stage 8: progress and marginal-return evaluation.
 *
 * P_t = Σ w_k·I(tier(k)=VERIFIED) − 0.5·Σ w_k·I(stale(k)) over the frozen
 * mainline node set; MRC_t = (ΔP_t + η·ΔE_t) / ((ΔT_in + ΔT_out)/10^4 +
 * 0.2·ΔN_tools). A double-level diminishing-returns breaker halts idle
 * polishing: one reframe allowance, then a hard stop. Pure host arithmetic. */
import { invariant } from "../foundry/kernel.ts";

export interface MainlineNodeState {
  taskId: string;
  mainlineWeight: number;   // frozen at plan time; Σw = 1 over the mainline set
  verified: boolean;
  stale: boolean;
}

export interface CycleMetrics {
  turn: number;
  mainlineNodes: MainlineNodeState[];
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  epistemicDisambiguation: boolean; // ΔE_t: refuted an active hypothesis or adjudicated an OPEN conflict
  checkPassVectorChanged: boolean;  // any independent check's pass/fail vector changed
  staleNodesCleared: number;
  /** Optional three-clock liveness status (long-project). When it reports a
   *  healthy job awaiting its first score, or an overdue/unknown transport, the
   *  diminishing-returns breaker is suppressed: a flat score is not evidence of
   *  idle polish. Undefined preserves the pre-existing behaviour exactly. */
  measurementStatus?: "idle_runnable" | "running_not_due" | "measurement_overdue"
    | "result_improved_or_regressed" | "result_flat" | "transport_unknown" | "complete";
}

export type LifecycleAction =
  | "TERMINATE_VERIFIED_COMPLETE"
  | "CONTINUE_NEXT_CYCLE"
  | "FORCE_INSIGHT_REFRAME"
  | "HALT_DIMINISHING_RETURNS";

export interface ProgressDecision {
  mainlineProgress: number;   // P_t ∈ [-0.5, 1.0]
  deltaProgress: number;      // ΔP_t
  marginalReturn: number;     // MRC_t
  rolling3CycleMrc: number;
  nextLifecycleAction: LifecycleAction;
  polishTurnsSinceComplete: number;
}

export interface EvaluatorConfig {
  eta: number;                    // 0.05
  maxDisambiguationCredit: number; // 0.10 lifetime cap
  mrcFloor: number;               // 0.02 rolling-3 floor
  reframeAllowance: number;       // 1 per mainline goal
}

export const DEFAULT_EVALUATOR_CONFIG: EvaluatorConfig = {
  eta: 0.05,
  maxDisambiguationCredit: 0.10,
  mrcFloor: 0.02,
  reframeAllowance: 1,
};

export class ProgressEvaluator {
  private readonly config: EvaluatorConfig;
  private readonly mrcHistory: number[] = [];
  private previousP: number;
  private disambiguationCredit = 0;
  private reframesUsed = 0;
  private lowMrcStreak = 0;
  private polishTurns = 0;

  constructor(initialNodes: MainlineNodeState, config: Partial<EvaluatorConfig> = {}) {
    this.config = { ...DEFAULT_EVALUATOR_CONFIG, ...config };
    invariant(initialNodes.mainlineWeight > 0 && initialNodes.mainlineWeight <= 1, "invalid mainline weight");
    this.previousP = computeP([initialNodes]);
  }

  evaluate(cycle: CycleMetrics): ProgressDecision {
    const p = computeP(cycle.mainlineNodes);
    // Idle-polish rule: no check-vector change and no stale cleared ⇒ ΔP = 0
    // even if some node flipped verified (e.g. re-verified duplicates).
    let deltaP = p - this.previousP;
    if (!cycle.checkPassVectorChanged && cycle.staleNodesCleared === 0 && deltaP > 0) deltaP = 0;
    let deltaE = 0;
    if (cycle.epistemicDisambiguation && this.disambiguationCredit < this.config.maxDisambiguationCredit) {
      deltaE = this.config.eta;
      this.disambiguationCredit = Math.min(this.config.maxDisambiguationCredit, this.disambiguationCredit + this.config.eta);
    }
    const cost = (cycle.inputTokens + cycle.outputTokens) / 10_000 + 0.2 * cycle.toolCalls;
    const mrc = cost > 0 ? (deltaP + deltaE) / cost : 0;
    this.mrcHistory.push(mrc);
    if (this.mrcHistory.length > 3) this.mrcHistory.shift();
    const rolling3 = this.mrcHistory.reduce((s, x) => s + x, 0) / this.mrcHistory.length;

    // Completion: P = 1.0, nothing stale, no polish allowance.
    const allVerified = cycle.mainlineNodes.every(n => n.verified);
    const anyStale = cycle.mainlineNodes.some(n => n.stale);
    if (allVerified && !anyStale && Math.abs(p - 1) < 1e-9) {
      this.polishTurns++;
      if (this.polishTurns === 1) {
        // First evaluation at complete state: allow the completion turn itself.
        this.previousP = p;
        return this.decision(p, deltaP, mrc, rolling3, "TERMINATE_VERIFIED_COMPLETE");
      }
      return this.decision(p, 0, mrc, rolling3, "TERMINATE_VERIFIED_COMPLETE");
    }

    // Three-clock liveness: a healthy job awaiting its score, an overdue
    // measurement or an unknown transport is not idle polish. Release the slot
    // and let the scheduler drive; the breaker stays armed for real flat cycles.
    const waiting = cycle.measurementStatus === "running_not_due" ||
      cycle.measurementStatus === "measurement_overdue" ||
      cycle.measurementStatus === "transport_unknown";
    if (waiting) {
      this.lowMrcStreak = 0;
      this.previousP = p;
      return this.decision(p, deltaP, mrc, rolling3, "CONTINUE_NEXT_CYCLE");
    }

    // Diminishing-returns double breaker.
    if (rolling3 < this.config.mrcFloor && this.mrcHistory.length === 3) {
      this.lowMrcStreak++;
      if (this.reframesUsed < this.config.reframeAllowance) {
        this.reframesUsed++;
        this.mrcHistory.length = 0;
        this.previousP = p;
        return this.decision(p, deltaP, mrc, rolling3, "FORCE_INSIGHT_REFRAME");
      }
      this.previousP = p;
      return this.decision(p, deltaP, mrc, rolling3, "HALT_DIMINISHING_RETURNS");
    }
    this.lowMrcStreak = 0;
    this.previousP = p;
    return this.decision(p, deltaP, mrc, rolling3, "CONTINUE_NEXT_CYCLE");
  }

  private decision(p: number, deltaP: number, mrc: number, rolling3: number, action: LifecycleAction): ProgressDecision {
    return { mainlineProgress: Number(p.toFixed(4)), deltaProgress: Number(deltaP.toFixed(4)),
      marginalReturn: Number(mrc.toFixed(4)), rolling3CycleMrc: Number(rolling3.toFixed(4)),
      nextLifecycleAction: action, polishTurnsSinceComplete: this.polishTurns };
  }
}

export function computeP(nodes: MainlineNodeState[]): number {
  invariant(nodes.length > 0, "empty mainline set");
  let p = 0;
  for (const node of nodes) {
    if (node.verified) p += node.mainlineWeight;
    if (node.stale) p -= 0.5 * node.mainlineWeight;
  }
  return Math.max(-0.5, Math.min(1, p));
}
