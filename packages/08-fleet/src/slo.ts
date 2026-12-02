/**
 * Skeptical Playwright/SLO Evaluator (spec §4.4 M5, design line 308).
 *
 * Independent evaluator grading runtime SLOs (Playwright/CDP latency budgets)
 * and architectural cleanliness. Skeptical by construction: it never trusts
 * reported aggregate statistics — p50/p99 are recomputed host-side from raw
 * per-event samples, so a self-reported "all SLOs met" claim is structurally
 * unrepresentable. QUALITY_SCORE.md adherence is graded from fresh probe data
 * supplied by the caller, never from an agent's own test stdout.
 *
 * Layer 8: imports nothing (pure computation over caller-supplied probes).
 */

/** One latency budget for a runtime SLO (e.g. a Playwright/CDP action). */
export interface SloBudget {
  readonly name: string;
  /** Maximum acceptable p50 in ms (0 disables the p50 bound). */
  readonly p50MaxMs: number;
  /** Maximum acceptable p99 in ms (0 disables the p99 bound). */
  readonly p99MaxMs: number;
  /** Minimum raw sample count before the budget is considered binding. */
  readonly minSamples: number;
}

/** One raw latency observation (host-side, untrusted-free). */
export interface SloSample {
  readonly event: string;
  readonly latencyMs: number;
}

/** Independently computed SLO report. Nothing is echoed from self-report. */
export interface SloReport {
  readonly budgetName: string;
  readonly count: number;
  readonly p50Ms: number;
  readonly p99Ms: number;
  readonly p50Ok: boolean;
  readonly p99Ok: boolean;
  readonly pass: boolean;
  readonly detail: string;
}

/** Nearest-rank percentile over a sorted, non-empty series. */
export function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1));
  return sorted[idx];
}

/**
 * Evaluate a latency budget skeptically: sort the raw samples, compute p50/p99
 * host-side, and compare against the budget. Insufficient samples make the run
 * fail closed (skeptical default: an unmeasured SLO is unmet).
 */
export function evaluateSlos(
  samples: readonly SloSample[],
  budget: SloBudget,
): SloReport {
  const sorted = samples
    .map((s) => s.latencyMs)
    .sort((a, b) => a - b);
  const p50 = percentile(sorted, 0.5);
  const p99 = percentile(sorted, 0.99);
  const insufficient = samples.length < budget.minSamples;
  const p50Ok = !insufficient && (budget.p50MaxMs <= 0 || p50 <= budget.p50MaxMs);
  const p99Ok = !insufficient && (budget.p99MaxMs <= 0 || p99 <= budget.p99MaxMs);
  const pass = p50Ok && p99Ok;
  const detail = insufficient
    ? `insufficient raw samples (${samples.length} < ${budget.minSamples}); unmeasured SLO fails closed`
    : pass
      ? `p50=${p50}ms p99=${p99}ms within ${budget.name} over ${samples.length} raw samples`
      : `p50=${p50}ms p99=${p99}ms violates ${budget.name} (p50<=${budget.p50MaxMs}ms, p99<=${budget.p99MaxMs}ms) over ${samples.length} raw samples`;
  return { budgetName: budget.name, count: samples.length, p50Ms: p50, p99Ms: p99, p50Ok, p99Ok, pass, detail };
}

/** Fresh per-package probe used by the Skeptical Evaluator for grading. */
export interface CleanlinessProbe {
  readonly packageId: string;
  readonly layersOk: boolean;
  readonly testsOk: boolean;
  readonly evidencesOk: boolean;
  readonly docsOk: boolean;
}

/** Architectural cleanliness grade, computed here from fresh probes. */
export interface CleanlinessGrade {
  readonly packageId: string;
  /** 0..100 mean of the four graded components. */
  readonly score: number;
  readonly failed: readonly string[];
  /** Healthy threshold used by QUALITY_SCORE.md (>= 90). */
  readonly pass: boolean;
}

/**
 * Grade architectural cleanliness (design line 308: "grading architectural
 * cleanliness, QUALITY_SCORE.md adherence, and Playwright/CDP runtime SLOs").
 * The score is a host-side mean of freshly probed booleans; no self-reported
 * score can enter the computation.
 */
export function gradeCleanliness(probe: CleanlinessProbe): CleanlinessGrade {
  const components = [
    ["layers_ok", probe.layersOk],
    ["tests_ok", probe.testsOk],
    ["evidences_ok", probe.evidencesOk],
    ["doc_ok", probe.docsOk],
  ] as const;
  const failed = components.filter(([, ok]) => !ok).map(([name]) => name);
  const score = Math.round((components.filter(([, ok]) => ok).length / components.length) * 100);
  return { packageId: probe.packageId, score, failed, pass: score >= 90 };
}
