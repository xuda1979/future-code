# Verdict: WIN — K5 falsification loop + negative control shipped

## A/B table (12 subjects: 6 genuine verifier+code, 6 pseudo-green verifier)

| Metric | Baseline (promote-on-verifier-pass) | Treatment (kernel-v3 falsificationLoop) |
| --- | --- | --- |
| Pseudo-green (tautological) verifier capture | 0/6 — **all 6 pseudo-green subjects promoted as VERIFIED** | **6/6 captured** (UNDETERMINED via negative-control failure or REFUTED via probe) |
| False refutations of genuine subjects | 0/6 | **0/6** |
| Genuine subjects correctly promoted | 6/6 | **6/6** |
| No-op negative control detected | n/a | **yes** (mutation that changes nothing blocks promotion) |

## Why it ships

- Clears the pre-declared bar on every clause: pseudo-green capture ≥90%
  (measured 100%, baseline 0%), zero false refutations of genuinely-passing
  candidates (0/6), negative-control mutation check rejects tautological and
  no-op verifiers alike.
- The promotion rule is structural: VERIFIED ⇔ verifierPass ∧
  negativeControlRejectedBroken ∧ no probe counterexample. Worker
  chain-of-thought never enters the verdict path (zero-CoT-bias).
- REFUTED verdicts write a negative-knowledge digest keyed to the subject
  and probe vector, the cross-cycle dead-end memory the plan requires.

## What it does NOT claim

- Probes and verifiers in the bench are synthetic functions standing in for
  domain checks; live-model adversarial probing is the wiring arc's concern.
- Negative-knowledge index is in-memory in this arc; durable persistence
  lands with wiring.
