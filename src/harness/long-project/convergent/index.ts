/**
 * FC-Convergent family — Layer 1–4 zero-LLM kernel primitives.
 *
 * Every export here is a pure function or a persisted-state record: no judge
 * model, no token spend, no wall-clock read inside. Call sites own I/O and the
 * host timer. Feature-gated behind `FUTURE_CODE_CONVERGENT` (default OFF) so the
 * runtime is byte-identical until a paired A/B promotes a mechanism.
 *
 * See docs/design/fc-convergent.md for the architecture.
 */
export * from "./contractClosure.ts";
export * from "./factLease.ts";
export * from "./backlog.ts";
export * from "./steward.ts";
export * from "./annealing.ts";
export * from "./opportunityCost.ts";
export * from "./telemetry.ts";
export * from "./highRisk.ts";
export * from "./lookahead.ts";

export const CONVERGENT_ENV = "FUTURE_CODE_CONVERGENT";

export type ConvergentFeature =
  | "contract_closure"
  | "fact_lease"
  | "steward"
  | "annealing"
  | "opportunity_cost"
  | "telemetry"
  | "high_risk"
  | "lookahead";

export const CONVERGENT_FEATURES: readonly ConvergentFeature[] = [
  "contract_closure", "fact_lease", "steward", "annealing",
  "opportunity_cost", "telemetry", "high_risk", "lookahead",
];

/** Parse the convergent feature list; unknown names ignored (fail-open). */
export function parseConvergentFeatures(raw: string | undefined): Set<ConvergentFeature> {
  const out = new Set<ConvergentFeature>();
  if (!raw) return out;
  for (const part of raw.split(",")) {
    const name = part.trim() as ConvergentFeature;
    if ((CONVERGENT_FEATURES as readonly string[]).includes(name)) out.add(name);
  }
  return out;
}
