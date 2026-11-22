# Verdict: WIN — K3 budget controller + I/O circuit breaker shipped

## A/B table (30-turn runaway side branch, 1M total cap, healthy control n=50)

| Metric | Baseline (no controller) | Treatment (kernel-v3 BudgetController) |
| --- | --- | --- |
| Runaway side-branch consumption | 420k tokens = **42%** of total cap, mainline starved | **42k tokens = 4.2%**, hard-capped by 8%-single-branch / 4-turn / 6-tool-call rules (3 admitted, 27 REJECT_SIDE_CAP) |
| Mainline pool preserved | 58% left | **~96% left** |
| Healthy mainline-only sessions (n=50) | n/a | **0 false trips** (50/50 ADMIT) |
| Tier-1 throttle (35:1–48:1 band) | none | injection halved to 2,000 B + merged queries required |
| Circuit break past 48:1 + redline breach | none | **CIRCUIT_BREAK_IO: pointer-only mode, 0 B injection** |
| Config starvation guard | n/a | constructor rejects mainline < 80% / side pool > 20% |

## Why it ships

- Clears every pre-declared clause: runaway branch capped at ≤20% (measured
  4.2%), healthy sessions trip 0/50, mainline never starved.
- The side-branch cap rules (8% total share / 4 consecutive turns / 6 tool
  calls) are the plan's R9 guardrail as host arithmetic — no scheduler
  authority, callers retain admission.
- Deterministic: pure arithmetic, <1 ms per allocation.

## What it does NOT claim

- No live-agent claim; the runaway is a synthetic 12k-token-per-turn probe.
- Not wired into the swarm executor; follow-up arc.
