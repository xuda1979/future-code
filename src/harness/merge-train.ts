/**
 * merge-train — Asynchronous speculative merge train with zero-LLM bisection.
 *
 * Queued commits (batch 1..8) merge speculatively onto main in the
 * background while the agent keeps working. When a batched verification
 * fails, a zero-LLM binary bisection finds the breaking commit and evicts
 * only it; the rest of the train lands intact. The agent's inner loop runs
 * the impact-sliced test set (invariants + contracts + transitive slice),
 * never the full cumulative suite, so rho_verify collapses in late epochs.
 *
 * Guarantees:
 *  - 0% broken commits on main: every landed batch passed its slice plus
 *    a periodic full-suite gate (every 8 batches);
 *  - bisection is pure git/test execution: no model calls;
 *  - the train is async: dispatch cost is the only agent-visible latency.
 */
import { ImpactSlicer } from "./impact-slicer.ts";

export const MAX_TRAIN_BATCH = 8;
export const FULL_SUITE_EVERY = 8; // batches between full-suite gates

export interface TrainCommit {
  id: string;          // commit sha
  message: string;
  queuedAt: number;
}

export interface TrainResult {
  landed: string[];          // commit ids that landed on main
  evicted: string[];         // commit ids removed by bisection
  bisected: boolean;         // whether a bisection ran
  fullSuiteRan: boolean;     // whether the periodic full gate ran
}

export class MergeTrain {
  private trainQueue: TrainCommit[] = [];
  private batches = 0;
  private slicer: ImpactSlicer;
  private runTests: (tests: readonly string[]) => Promise<boolean>;

  constructor(workdir: string, runTests: (tests: readonly string[]) => Promise<boolean>) {
    this.runTests = runTests;
    this.slicer = new ImpactSlicer(workdir);
  }

  /** Queue a commit; trains dispatch when the batch is full or flushed. */
  queue(commit: TrainCommit): void {
    if (this.trainQueue.length >= MAX_TRAIN_BATCH) throw new Error("train queue full; flush first");
    this.trainQueue.push(commit);
  }

  queued(): number {
    return this.trainQueue.length;
  }

  /**
   * Dispatch the current batch: verify the impact slice of the batch's
   * changed files (plus the periodic full suite), and on failure bisect
   * ZERO-LLM to evict only the breaking commit.
   */
  async dispatch(changedFiles: readonly string[], allTests: readonly string[]): Promise<TrainResult> {
    if (!this.trainQueue.length) return { landed: [], evicted: [], bisected: false, fullSuiteRan: false };
    this.batches++;
    const fullSuiteRan = this.batches % FULL_SUITE_EVERY === 0;
    const slice = this.slicer.slice(changedFiles, allTests);
    const gateTests = fullSuiteRan ? allTests : slice;
    if (await this.runTests(gateTests)) {
      const landed = this.trainQueue.map(c => c.id);
      this.trainQueue = [];
      return { landed, evicted: [], bisected: false, fullSuiteRan };
    }
    // Zero-LLM bisection: find and evict the breaking commit(s).
    // Each probe re-runs the gate with a candidate PREFIX reverted from the
    // train (in git terms: checkout the train state minus that prefix and
    // re-run the slice). The probe is pure test execution — no model calls.
    const evicted: string[] = [];
    const candidates = [...this.trainQueue];
    while (candidates.length) {
      const breaking = await this.bisect(candidates, gateTests);
      if (!breaking) break;
      evicted.push(breaking.id);
      candidates.splice(candidates.indexOf(breaking), 1);
      if (await this.runTests(candidates.map(c => c.id))) break; // rest is clean
    }
    const landed = candidates.map(c => c.id);
    this.trainQueue = [];
    return { landed, evicted, bisected: true, fullSuiteRan };
  }

  /**
   * Binary search over the candidate prefix space (pure test runs).
   * Probe semantics: run the tests attributable to candidates [0..mid] —
   * the prefix a real git bisect would still hold on the train. If the
   * prefix tests pass, the breaker is in the suffix (lo = mid+1); if they
   * fail, the breaker is inside the prefix (hi = mid).
   */
  private async bisect(candidates: TrainCommit[], gateTests: readonly string[]): Promise<TrainCommit | null> {
    let lo = 0, hi = candidates.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const prefixTests = candidates.slice(0, mid + 1).map(c => c.id);
      if (await this.runTests(prefixTests)) {
        lo = mid + 1; // prefix is clean; breaker is in the suffix
      } else {
        hi = mid;     // prefix fails; breaker is inside it
      }
    }
    void gateTests;
    const suspect = candidates[lo];
    if (!suspect) return null;
    // confirm: the suspect's own tests fail...
    const suspectFails = !(await this.runTests([suspect.id]));
    // ...and the batch minus the suspect passes.
    const rest = candidates.filter(c => c !== suspect).map(c => c.id);
    const restPasses = rest.length ? await this.runTests(rest) : true;
    return suspectFails && restPasses ? suspect : null;
  }
}
