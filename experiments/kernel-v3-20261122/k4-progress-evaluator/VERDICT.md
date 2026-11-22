# Verdict: WIN — K4 progress evaluator + diminishing-returns breaker shipped

## A/B table (idle polish vs tokenBudget delta<500 rule; genuine-progress and completed controls)

| Scenario | Baseline (tokenBudget 500-token delta rule) | Treatment (kernel-v3 ProgressEvaluator) |
| --- | --- | --- |
| Idle polish loop (600-token turns after task verified) | **20/20 extra turns, never halted** (600 > 500 threshold ⇒ continues) | **0 extra turns, halted at first evaluation** (TERMINATE_VERIFIED_COMPLETE) |
| Genuine slow progress (4 real node verifications) | 0 premature halts | **0 premature halts** |
| Completed task polish allowance | n/a | **0 extra polish turns demanded** |
| Disambiguation credit gaming cap | n/a | η=0.05, lifetime cap 0.10 enforced structurally |

## Why it ships

- Clears every pre-declared clause: idle loop halted within the first
  evaluation (bar: ≤2), completed-task polish = 0, no premature halt on the
  genuine-progress control (0/4 both arms).
- The ΔP=0 idle-polish rule (no check-vector change and no stale cleared ⇒
  zero credit) is the objective-progress invariant the plan demands;
  model-reported polish cannot score.
- Pure host arithmetic; deterministic.

## What it does NOT claim

- Baseline arm reproduces the frozen tokenBudget.ts semantics inline (its
  .js import specifier does not resolve under strip-types); thresholds
  500/0.9 are copied verbatim from src/query/tokenBudget.ts.
- Not wired into the /goal loop; follow-up arc.
