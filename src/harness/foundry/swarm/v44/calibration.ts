/**
 * v4.4 §3.2 / §9.1 / §11.1 companion model (Erratum F).
 *
 * Pure scoring helpers mirroring `future_code_v4_4_model.py`. They are the only
 * place redirect-benefit and route-pruning math lives, so the TypeScript host
 * and the Python model agree on definitions:
 *
 *  - Redirect benefit B = net critical-path minutes saved MINUS expected
 *    post-redirect recovery time. Redirect only when the expected saving is
 *    positive.
 *  - A learned policy becomes eligible for conservative lower-bound pruning
 *    only after a minimum pilot sample (n >= 15 paired runs).
 *  - Section 11.1 deadline-band yield gates (G_B >= 1, lower bound >= 1/1.05)
 *    are paired with a per-band milestone-acceptance non-inferiority check so a
 *    near-deadline regression cannot hide behind S_y censoring.
 */
import { invariant } from "../../kernel.ts";

/** Probability a runnable continuation is a detour given the benefit B, the
 * interruption cost F and overhead g. (spec §3: p*B > (1-p)*F + g, so
 * p > (F+g)/(B+F); with B=20,F=6,g=1 that is 7/26 = 26.9%.) */
export function redirectThreshold(F: number, g: number, B: number): number {
  invariant(F >= 0 && g >= 0 && B > 0, "invalid redirect inputs");
  return (F + g) / (B + F);
}
/** Expected net saving from redirecting a runnable decision: p*B if it is a
 * true detour, minus (1-p)*F interruption cost when it was legitimate, minus
 * overhead g. Positive (and above the threshold) means redirect. */
export function redirectNet(p: number, B: number, F: number, g: number): number {
  invariant(p >= 0 && p <= 1 && B > 0 && F >= 0 && g >= 0, "invalid redirect inputs");
  return p * B - (1 - p) * F - g;
}

export const MIN_PILOT_PAIRS = 15;

export interface PairedRun { baselineMinutes: number; candidateMinutes: number }
export interface BenefitEstimate { meanSaving: number; lowerBound: number; n: number; eligible: boolean }

/** Paired net-minutes saved. Returns a conservative lower bound; route pruning
 * is allowed only when n >= MIN_PILOT_PAIRS. Unresolved/undefined draws are
 * counted as zero saving (conservative). */
export function pairedBenefit(runs: PairedRun[], z = 1.645): BenefitEstimate {
  const n = runs.length;
  const savings = runs.map(r => r.baselineMinutes - r.candidateMinutes);
  const mean = n === 0 ? 0 : savings.reduce((a, b) => a + b, 0) / n;
  const variance = n < 2 ? 0 : savings.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1);
  const se = n === 0 ? Number.POSITIVE_INFINITY : Math.sqrt(variance / n);
  const lowerBound = n === 0 ? Number.NEGATIVE_INFINITY : mean - z * se;
  return { meanSaving: mean, lowerBound, n, eligible: n >= MIN_PILOT_PAIRS && lowerBound > 0 };
}

/** §3.2 yield ceiling: a slower route is excluded when the baseline verified
 * yield (p0/T0) meets or exceeds 1/T1_lower. `slower` means T1 > T0. */
export function routeExcluded(p0: number, t0: number, t1Lower: number): boolean {
  invariant(p0 >= 0 && p0 <= 1 && t0 > 0 && t1Lower > 0, "invalid yield inputs");
  return p0 / t0 >= 1 / t1Lower;
}

export interface DeadlineBandCell {
  band: string;
  /** Per-pair log speed ratios (equal weight within the band). */
  logSpeedRatios: number[];
  /** Paired milestone-acceptance counts (candidate, baseline). */
  milestoneAccept: { candidate: number; baseline: number };
}

export interface BandGate {
  band: string;
  n: number;
  geometricSpeedup: number;
  lowerBound: number;
  /** Candidate must not be materially worse than baseline on milestone count. */
  milestoneNonInferior: boolean;
  /** Lower bound meets the 1/1.05 non-inferiority bar. */
  compare: boolean;
  pass: boolean;
}

/** §11.1 per-band gate with the paired milestone-acceptance non-inferiority
 * check (Erratum F). Lower bound uses a simple bootstrap over the log ratios. */
export function deadlineBandGate(cell: DeadlineBandCell, draws = 20_000, alpha = 0.05, seed = 42): BandGate {
  const n = cell.logSpeedRatios.length;
  const geo = n === 0 ? 0 : Math.exp(cell.logSpeedRatios.reduce((a, b) => a + b, 0) / n);
  // Deterministic resampling (mulberry32) so gates are reproducible.
  const rnd = mulberry32(seed);
  const boots: number[] = [];
  if (n > 0) {
    for (let d = 0; d < draws; d++) {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += cell.logSpeedRatios[Math.floor(rnd() * n)]!;
      boots.push(Math.exp(sum / n));
    }
    boots.sort((a, b) => a - b);
  }
  const lowerBound = n === 0 ? 0 : boots[Math.floor(alpha * boots.length)] ?? boots[0]!;
  const milestoneNonInferior = cell.milestoneAccept.candidate >= cell.milestoneAccept.baseline;
  const compare = lowerBound >= 1 / 1.05;
  return {
    band: cell.band, n, geometricSpeedup: geo, lowerBound, milestoneNonInferior, compare,
    pass: n >= 0 && geo >= 1 && compare && milestoneNonInferior,
  };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
