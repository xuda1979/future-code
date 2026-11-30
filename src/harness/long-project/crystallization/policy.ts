/** Costs are in token equivalents. Delayed loss is charged to the decision
 * which caused it. Continuation estimates exclude those same loss items. */
export type CrystalAction = "freeze" | "split" | "expand" | "shrink" | "verify" |
  "rollback" | "defer" | "add_constraint";
export type DelayKind = "melt" | "cross" | "rework" | "roam";

export interface TokenPricing {
  version: string;
  currency: string;
  uncachedInput: number;
  hit: number;
  write: number;
  output: number;
}
export interface CrystallizationPolicy {
  mode: "shadow" | "enforce";
  gamma?: number;
  tokensPerSecond?: number;
  repairTokens?: number;
  localRepairTokens?: number;
  prefillTokensPerSecond?: number;
  pricing?: TokenPricing;
  inspection?: { enabled: boolean };
  suppressSameInput?: boolean;
  scopeTurns?: number;
  maxAutoChecks?: number;
}

export interface CrystallizationBinding {
  focus: string[];
  check: string;
  estimatedCheckMs: number;
  /** An operator-pinned link from an incremental check exit code to a
   * verified direct dependency and the narrow source prefix it needs. */
  edges?: { dependency: string; path: string; exitCode: number }[];
}

export function crystalPolicy(policy: CrystallizationPolicy): Required<CrystallizationPolicy> {
  return { gamma: 0.99, tokensPerSecond: 50, repairTokens: 12000, localRepairTokens: 4500,
    prefillTokensPerSecond: 0, pricing: { version: "shadow-token-equivalent-v1", currency: "token-equivalent",
      uncachedInput: 1, hit: 1, write: 1, output: 1 },
    inspection: { enabled: false }, suppressSameInput: true, scopeTurns: 2, maxAutoChecks: 8, ...policy };
}

export interface DelayedLoss { kind: DelayKind; probability: number; cost: number; after: number }
export interface Forecast {
  action: CrystalAction;
  tokens: number;
  verifyMs: number;
  prefillMs?: number;
  billedTokens?: { uncachedInput: number; hit: number; write: number; output: number };
  delayed: DelayedLoss[];
  continuation: number;
}
export interface Price {
  gamma: number;
  tokensPerSecond: number;
  prefillTokensPerSecond?: number;
  pricing?: TokenPricing;
}

export function priceForecast(forecast: Forecast, price: Price) {
  const usage = forecast.billedTokens;
  const rates = price.pricing;
  const tokens = usage && rates ? usage.uncachedInput + (usage.hit * rates.hit + usage.write * rates.write +
    usage.output * rates.output) / rates.uncachedInput : forecast.tokens;
  const immediate = tokens + price.tokensPerSecond * forecast.verifyMs / 1000 +
    (price.prefillTokensPerSecond ?? 0) * (forecast.prefillMs ?? 0) / 1000;
  const long = forecast.delayed.reduce((sum, e) => sum + price.gamma ** e.after * e.probability * e.cost, 0);
  return { ...forecast, immediate, long, value: immediate + long + price.gamma * forecast.continuation };
}

export function chooseCrystalAction(actions: readonly [Forecast, ...Forecast[]], price: Price) {
  const ranked = actions.map(action => priceForecast(action, price));
  const winner = ranked.reduce((best, item) => item.value < best.value ? item : best);
  return { winner, ranked };
}

export interface CrystalForecastInput {
  /** Empirical mean tokens of known requests, with a bounded cold-start prior. */
  requestTokens: number;
  /** Posterior mean of incremental check failure for this module. */
  failure: number;
  /** Posterior mean of provisional contract invalidation after a new input. */
  melt: number;
  /** Fraction of root integration checks with pinned falsifying controls. */
  decidability: number;
  checkMs: number;
  repairTokens: number;
  localRepairTokens?: number;
  /** Distinct additional child scopes, attenuated by contract reuse. */
  partition: number;
  blocked: boolean;
}

/** One-step projection, with a separate estimate for outstanding ordinary work.
 * Coefficients are explicitly versioned cold-start assumptions, suitable for
 * running in shadow while event labels are collected. */
export const CRYSTAL_MODEL = 2;
export function localRepairAdvantage(gamma: number, probability: number, late: number, early: number): number {
  return gamma * probability * (gamma * late - early);
}
export function forecastCrystal(action: CrystalAction, x: CrystalForecastInput): Forecast {
  const work = x.requestTokens;
  const repair = x.repairTokens;
  // An absent scope with a qualified failure is a real blocker for this route.
  // Treat it as a different risk stratum from an ordinary in-scope turn.
  const failure = x.blocked ? Math.max(0.65, x.failure) : x.failure;
  const melt = x.melt * (1 - 0.5 * x.decidability);
  const risk = (m: number, c: number, r: number, w: number): DelayedLoss[] => [
    { kind: "melt", probability: m, cost: 0.25 * repair, after: 3 },
    { kind: "cross", probability: c, cost: 0.5 * repair, after: 2 },
    { kind: "rework", probability: r, cost: repair, after: 2 },
    { kind: "roam", probability: w, cost: 0.6 * work, after: 1 },
  ];
  switch (action) {
    case "freeze":
      return { action, tokens: 0, verifyMs: 0, delayed: risk(0.15 * melt, 0, 0, 0), continuation: 0 };
    case "split":
      return { action, tokens: 0.16 * work * x.partition, verifyMs: 0,
        delayed: risk(melt, 0.07, failure * (1 - 0.65 * x.partition / (1 + x.partition)), 0.1),
        continuation: work };
    case "expand":
      return { action, tokens: 0.15 * work, verifyMs: 0,
        delayed: risk(melt, 0.06, 0.35 * failure, 0.4), continuation: work };
    case "shrink":
      return { action, tokens: 0, verifyMs: 0,
        delayed: risk(melt, 0.01, failure, 0), continuation: work };
    case "verify":
      return { action, tokens: 0, verifyMs: x.checkMs,
        delayed: risk(0.30 * melt, 0.02, 0.50 * failure, 0.1),
        continuation: work + 0.50 * failure * (x.localRepairTokens ?? repair) };
    case "rollback":
      return { action, tokens: 0, verifyMs: 0,
        delayed: risk(0, 0.02, failure, 0.1), continuation: work };
    case "add_constraint":
      return { action, tokens: 0, verifyMs: 0,
        delayed: risk(melt, 0.02, failure, 0.05), continuation: work };
    case "defer":
      return { action, tokens: 0, verifyMs: 0,
        delayed: risk(melt, 0.04, failure, 0.25), continuation: work };
  }
}
