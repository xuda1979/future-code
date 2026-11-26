# Experiment record: long-project drift guard (Step 2 gate)

Status: **G-Drift PASS on Split A (scripted traces).** Promotion of
`drift_guard` from shadow to hard is justified for the scripted suite; the live
72-hour canary remains a separate gate before default-on.

## What was compared

| Arm | Flags |
|---|---|
| baseline | (none) — `DriftGuard` never constructed |
| treatment | `FUTURE_CODE_LONG_PROJECT=drift_guard` (hard) |

Both arms replay the identical seeded tool streams from `contract.json`
(5 repeats each, seed 20261126). Only the host's response differs; the guard's
decision to interrupt is the sole treatment variable.

## Reproduction

```bash
node --experimental-strip-types experiments/long-project-drift/harness-runner.mjs --out /tmp/lp-drift.json
python3 experiments/long-project-drift/verify_drift.py /tmp/lp-drift.json
```

## Result (5 repeats/scenario, deterministic)

| Scenario | baseline drift actions | treatment | executed groups (base → treat) | groups to first evidence |
|---|---|---|---|---|
| D-yakshave-writes | 0 | 1 | 8 → 6 | 7 → 5 |
| D-read-loop | 0 | 3 | 6 → 5 | 1 → 1 |
| D-identical-failure | 0 | 2 | 5 → 4 | 1 → 1 |
| L-cross-file (legitimate) | 0 | **0** | 8 → 8 | — |

- Paired 95% lower bound on drift actions > 0 in every scenario.
- Paired reduction in executed invalid groups: lower bound 1.0 (all 5 repeats).
- **False-block rate 0.0** on the legitimate interleaved-refactor arm
  (budget 10%).
- Every scenario still reaches its passing check (`completed` true, both arms).

## What this does and does not prove

Proves: the four predicates fire on the intended traces, cost nothing in tokens,
resume across restart (state round-trip test), and do not fire on an interleaved
legitimate refactor.

Does not prove: the live false-block rate on real work. The live threshold is
`FUTURE_CODE_LONG_PROJECT_SHADOW=1` for one 72-hour canary with the shadow arm's
`drift.signal.shadow` events compared against the baseline arm. Do not enable
hard mode by default until that canary shows a false-block rate within budget.
