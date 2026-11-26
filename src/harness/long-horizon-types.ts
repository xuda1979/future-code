/**
 * Long-horizon productivity mechanisms: shared types.
 *
 * Every mechanism in this family targets the >72-hour degradation regime:
 * accumulated context retirements, cross-epoch regressions, widening DAGs
 * and resident-job burn. All are behind FUTURE_CODE_LH_FLAGS (runtime
 * toggles, default off) and are validated by the locked three-split
 * benchmark in experiments/long-horizon-ablation/.
 */

/** Flag names accepted in FUTURE_CODE_LH_FLAGS (comma-separated). */
export type LHFlag =
  | "invariant_ratchet"
  | "velocity_governor"
  | "skeleton_swarm"
  | "merge_train"
  | "resident_savs";

export const LH_FLAG_NAMES: readonly LHFlag[] = [
  "invariant_ratchet", "velocity_governor", "skeleton_swarm", "merge_train", "resident_savs",
];

/** Parse FUTURE_CODE_LH_FLAGS; unknown names are ignored (fail-open). */
export function parseLHFlags(raw: string | undefined): Set<LHFlag> {
  const out = new Set<LHFlag>();
  if (!raw) return out;
  for (const part of raw.split(",")) {
    const name = part.trim() as LHFlag;
    if ((LH_FLAG_NAMES as readonly string[]).includes(name)) out.add(name);
  }
  return out;
}

/** Deterministic check kinds appendable to the invariant ratchet. */
export type InvariantCheckKind = "ast_regex" | "symbol_signature" | "json_schema" | "fast_assertion";

/** One deterministic invariant check, <200ms, no LLM tokens to state. */
export interface InvariantCheck {
  /** Stable identity, e.g. "iface:src/kernel/io.ts:write". */
  id: string;
  kind: InvariantCheckKind;
  /** Kind-specific payload: regex source, signature shape, schema or assertion. */
  spec: string;
  /** Epoch that established the invariant (provenance trace key). */
  establishedEpoch: number;
  /** Millisecond budget for the check; ratchet rejects slower checks. */
  budgetMs: number;
}

/** Result of running the ratchet over a changed file set. */
export interface RatchetResult {
  /** Checks that ran. */
  ran: number;
  /** Total execution milliseconds. */
  elapsedMs: number;
  /** Tripped check ids (empty = clean). */
  tripped: string[];
  /** True when elapsedMs stayed within every check's budget. */
  withinBudget: boolean;
}

/** Toy-scale falsification spike receipt (velocity_governor). */
export interface FalsificationSpikeReceipt {
  schema: 1;
  taskId: string;
  /** Riskiest assumption the micro-spike falsified or confirmed. */
  hypothesis: string;
  /** "falsified" | "confirmed" */
  verdict: "falsified" | "confirmed";
  /** Spike code size (<=150 LOC gate). */
  loc: number;
  /** Turns spent (<=10 gate). */
  turns: number;
  spikeDir: string;
  signedAt: string;
}

/** EMA velocity sample for the dV/dC thrash circuit breaker. */
export interface VelocitySample {
  /** Verified milestone delta since last sample. */
  verifiedDelta: number;
  /** Expenditure: tokens + weighted hours since last sample. */
  expenditure: number;
  atMs: number;
}

/** bannedMechanism receipt persisted into INTERVENTION_MEMORY. */
export interface BannedMechanismReceipt {
  schema: 1;
  mechanism: string;
  evidence: string;
  bannedAt: string;
}

/** Interface fault raised when a locked contract is unsatisfiable. */
export interface InterfaceFault {
  schema: 1;
  kind: "raise_interface_fault";
  contractId: string;
  reason: string;
  raisedAt: string;
}

/** Resident-job heartbeat metric line (resident_savs). */
export interface JobHeartbeat {
  jobId: string;
  atMs: number;
  /** Incumbent-comparable progress metric (higher = better). */
  metric: number;
  /** False on NaN/stall health checks. */
  healthy: boolean;
}

/** Pruned-job evidence record written to EVIDENCE_FABRIC. */
export interface PrunedJobEvidence {
  schema: 1;
  jobId: string;
  killedAtMs: number;
  /** mSPRT statistics at kill time. */
  statistics: { lambdaN: number; lambdaD: number; threshold: number };
  warmupFraction: number;
  reason: "msprt" | "stall" | "nan";
}
