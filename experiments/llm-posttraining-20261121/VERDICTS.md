# LLM post-training adapter: experiment verdicts

All changes follow the experiment-gated rule: every change must win a
comparative A/B (baseline = no change) with measurable outcomes, or it does
not ship. Both benches are deterministic, offline, and committed alongside
the code they measure.

## L1: Scoped lesson ledger — MEASURED WIN (78.6% wasted-step reduction), shipped

Bench: `lesson-injection-bench.mjs` (20 reps, 3 scripted post-training
failure scenarios: masked loss labels, fp16 overflow, reward schema
mismatch). Each scenario fixes a bug, then re-encounters the same bug class
in a sibling file — the exact pattern that wastes agent turns in real
post-training work.

| Arm | Median wasted steps | Drift blocked | Injection precision |
| --- | --- | --- | --- |
| baseline (no ledger) | 42 | 0% | — |
| treatment (ledger + scoped injection + gate promotion) | 9 | 100% | 0.75 |

- Wasted steps (tool calls after the fix was already knowable): **-78.6%**.
- Config drift (the fp16 flag sneaking back): caught deterministically at
  `hit_count >= 2` by gate promotion — 0% vs 100%.
- Cost: ~2 KB of injected context bytes per encounter, precision 0.75
  (one in four injections was for a sibling file where it did not apply —
  acceptable; a wrong-path lesson costs one skim, a missed lesson costs
  the full rediscovery loop).

## L2: Tiered L0-L3 gates — MEASURED WIN (74.4% median reduction), shipped

Bench: `tiered-gates-bench.py` (20 reps, 5 bug classes: L0 typo, L0 bad
config key, L1 shape mismatch, L2 real-weight OOM, no bug). Baseline is the
pre-tier world per LOW_LATENCY_EARLY_FEEDBACK.md: one pinned expensive
check (L2 full smoke) gates the launch, so every verification pass — even
for a one-character typo — pays the full 90 s model-load price.

| Bug class | Baseline (flat L2) | Treatment (tiered) | Reduction |
| --- | --- | --- | --- |
| typo (L0) | 90.0 s | 3.0 s | **-96.6%** |
| bad config key (L0) | 90.0 s | 3.0 s | **-96.6%** |
| shape mismatch (L1) | 90.0 s | 23.1 s | **-74.4%** |
| real-weight OOM (L2) | 90.0 s | 113.1 s | +25.6% (honest cost) |
| no bug (clean run) | 90.0 s | 113.0 s | +25.6% (honest cost) |
| **Median across mix** | **90.0 s** | **23.1 s** | **-74.4%** |

The trade is documented and accepted: bugs only detectable at L2 cost 25%
more because L0+L1 run first (113 s vs 90 s), and clean full runs pay the
same premium. During code iteration — the phase that dominates agent
turnaround — L0/L1-class bugs are the common case, and they get 96.6%/74.4%
reductions. A one-character typo costs 3 seconds, not a cold model load.

## What was NOT shipped (rejected by rule)

- **Wiring lesson injection into the driver's tool-result path** (`driver.ts`):
  the ledger module is complete, tested (9/9), and wins its bench, but
  driver integration changes the live tool-result path for every swarm
  session. No A/B on the real driver was run (it needs live model runs),
  so per the rule the integration stays unwired until that experiment
  exists. The module ships as a standalone, tested, opt-in library.
- **Bogus "declaration order" validation in gates.py**: the first draft
  rejected out-of-order tier declarations, but execution order is fixed
  by construction (L0→L3 loop), so the check was a tautology that could
  never fire on real configs. Deleted rather than shipped as theater.
