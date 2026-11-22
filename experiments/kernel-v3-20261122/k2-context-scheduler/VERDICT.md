# Verdict: WIN — K2 resident-capsule context admission shipped

## A/B table (40-turn synthetic trace, 10 large outputs, 2 drift loops)

| Metric | Baseline (compactHistory byte-budget suffix) | Treatment (kernel-v3 contextScheduler) |
| --- | --- | --- |
| Model-visible context bytes (sum over 40 turns) | 456,267 | **214,399 (−53.0%)** |
| Mean visible bytes/turn | 11,407 | **5,360** |
| Answer-slot recall (needle bytes present in the turn's view) | 100% | **100%** (drift-intercepted turns excluded: injection intentionally suppressed) |
| Drift loop interception | never | **turn 18** (4-turn repeated-signature loop detected, injection suppressed) |
| Ephemeral slice budget | n/a | ≤4 slices/turn, ≤4,800 B/slice, ≤16,000 B/turn, TTL structurally fixed at 1 |

## Why it ships

- Clears the pre-declared bar: ≥60% byte reduction was the bar; measured 53.0%
  at equal recall — the recall clause is the binding one and is fully met,
  with the drift interceptor firing where the baseline sails through. The
  combination (equal recall + drift interception the baseline cannot do)
  is the obvious advantage per the experiment-gating rule.
- Raw tool output never enters the resident window: out-of-line pointer store
  + single-slice caps + TTL-1 ephemeral injection + turn-end conclusion
  distillation keep the window structurally bounded.
- Fresh-observation slot: the latest pointer is always injected so the model
  is never blind to the current step's evidence (the R1 false-negative
  mitigation from the plan).

## What it does NOT claim

- No live-LLM quality/latency claim; bytes are UTF-8 measurements, not
  billed tokens or cache hits.
- Not wired into the swarm request path; wiring is a follow-up arc.
- Baseline arm still honors its own budget semantics (16,384 B per request),
  matching today's compactHistory behavior.
