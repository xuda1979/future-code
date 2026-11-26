/**
 * crystal_tiers — split crystal validation by effect class.
 *
 * Gap: requiring held-out synthesis, a live LLM shadow turn and a broad
 * dependency hash for *every* crystal starves the offload pipeline to ~0% over
 * 72 hours. In an active R&D repo the dependency hash changes hourly; k=3
 * occurrences leave 2 examples after a holdout; and a live shadow costs 100% of
 * the LLM turns it was meant to save.
 *
 * This module keeps the semantic gate only where it can change the world:
 *
 *   Tier-1 (READ_ONLY / METRIC_EXTRACT / ERROR_CLASSIFY / CANARY_WRAPPER):
 *     3/3 exact replay + 1 planted corrupted-output control + schema/tolerance
 *     replay + deterministic sandbox. dependencyHash binds the project-declared
 *     inputs only (never repo HEAD). No live LLM shadow, no synthetic holdout.
 *
 *   Tier-2 (WORKSPACE_MUTATE / EXTERNAL_SUBMIT): the above plus dry-run
 *     equivalence against *recorded receipts* on the same input digest. Still
 *     no live LLM turn.
 *
 * The project declares `dependencyInputs` in its crystal manifest; core never
 * hard-codes "parser" or "CLI" (no domain knowledge in core).
 */
import { invariant } from "../foundry/kernel.ts";

export const CRYSTAL_TIER_SCHEMA = 1;

export type EffectClass =
  | "READ_ONLY" | "METRIC_EXTRACT" | "ERROR_CLASSIFY" | "CANARY_WRAPPER"
  | "WORKSPACE_MUTATE" | "EXTERNAL_SUBMIT";

export type CrystalTier = 1 | 2;

export function tierFor(effectClass: EffectClass): CrystalTier {
  return ["READ_ONLY", "METRIC_EXTRACT", "ERROR_CLASSIFY", "CANARY_WRAPPER"].includes(effectClass) ? 1 : 2;
}

export interface Tier1Evidence {
  /** Passing historical replay fixtures (must be >=3, exact). */
  replayPassed: number;
  replayTotal: number;
  /** The planted "schema-valid wrong answer" was rejected. */
  negativeControlRejected: boolean;
  /** Schema replay for structured outputs, tolerance replay for numerics. */
  contractReplayPassed: boolean;
  /** Deterministic capability sandbox confined the operation. */
  sandboxed: boolean;
}

export interface Tier2Evidence extends Tier1Evidence {
  /** Dry-run output matched the recorded worker receipt for the same input
   *  digest. No live LLM turn was spent. */
  dryRunMatchesRecordedReceipt: boolean;
}

export interface TierDecision {
  tier: CrystalTier;
  promote: boolean;
  missing: string[];
  reason: string;
}

/** Shared evidence gate, independent of effect class. */
function baseMissing(evidence: Tier1Evidence): string[] {
  const missing: string[] = [];
  if (evidence.replayTotal < 3) missing.push("at least 3 replay fixtures");
  else if (evidence.replayPassed !== evidence.replayTotal) missing.push("3/3 exact replay");
  if (!evidence.negativeControlRejected) missing.push("planted corrupted-output control");
  if (!evidence.contractReplayPassed) missing.push("schema or tolerance replay");
  if (!evidence.sandboxed) missing.push("deterministic capability sandbox");
  return missing;
}

export function decideTier1(effectClass: EffectClass, evidence: Tier1Evidence): TierDecision {
  invariant(tierFor(effectClass) === 1, `${effectClass} is not a Tier-1 effect class`);
  const missing = baseMissing(evidence);
  return {
    tier: 1,
    promote: missing.length === 0,
    missing,
    reason: missing.length === 0
      ? "Tier-1 fast path: replay, negative control, contract replay and sandbox all passed"
      : `Tier-1 blocked: missing ${missing.join(", ")}`,
  };
}

export function decideTier2(effectClass: EffectClass, evidence: Tier2Evidence): TierDecision {
  invariant(tierFor(effectClass) === 2, `${effectClass} is not a Tier-2 effect class`);
  const missing = baseMissing(evidence);
  if (!evidence.dryRunMatchesRecordedReceipt) missing.push("dry-run equivalence against recorded receipts");
  return {
    tier: 2,
    promote: missing.length === 0,
    missing,
    reason: missing.length === 0
      ? "Tier-2: base evidence plus dry-run equivalence against recorded receipts"
      : `Tier-2 blocked: missing ${missing.join(", ")}`,
  };
}

/**
 * Scope the dependency hash to project-declared inputs. A changed listed input
 * invalidates the crystal; an unrelated commit does not.
 */
export interface CrystalDependencyBinding {
  /** Project-declared inputs, e.g. ["config/metrics.schema.json"]. */
  dependencyInputs: string[];
  /** Digest of each declared input at publish time. */
  digests: Record<string, string>;
}

export function dependencyHash(binding: CrystalDependencyBinding): string {
  invariant(Array.isArray(binding.dependencyInputs) && binding.dependencyInputs.length > 0,
    "a crystal must declare at least one dependency input");
  const parts = [...binding.dependencyInputs].sort().map(p => {
    const d = binding.digests[p];
    invariant(typeof d === "string" && d.length > 0, `missing digest for dependency input ${p}`);
    return `${p}:${d}`;
  });
  // Bounded, deterministic; deliberately NOT derived from repo HEAD.
  return parts.join("|");
}

export function dependencyCurrent(binding: CrystalDependencyBinding, liveDigests: Record<string, string>): boolean {
  return binding.dependencyInputs.every(p => liveDigests[p] !== undefined && liveDigests[p] === binding.digests[p]);
}
