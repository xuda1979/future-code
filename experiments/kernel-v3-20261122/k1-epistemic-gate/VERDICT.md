# Verdict: WIN — K1 epistemic tier gate + CASCADE_STALE shipped

## A/B table

| Metric | Baseline (claims.ts status machine) | Treatment (kernel-v3 epistemicGraph) |
| --- | --- | --- |
| Conjecture-as-premise blocking rate (20 model-declared "VERIFIED" premises with zero evidence) | 0% (20/20 admitted; PROPOSED status is admissible as a dependency today) | **100% (0/20 admitted; bare declarations clamp to CONJECTURE and fail admitPremises)** |
| Hard-causal cascade exactness (child+grandchild stale, weak edge untouched) | n/a (no node-level cascade exists) | **exact** (["child-hard","grandchild"] marked; weak edge stayed fresh) |
| Mid-cascade transaction rollback leaves zero partial writes | n/a | **clean rollback** |
| Implementation admission names the offending premise | no (no gate) | **yes** (violations: ["premise-0"]) |

## Why it ships

- Clears the pre-declared bar on every clause: 100% conjecture interception
  (baseline 0%), exact hard-causal-only cascade in one transaction, clean
  rollback under mid-cascade failure.
- Model-declared certainty is structurally clamped (bare → CONJECTURE, with
  evidence → HIGH_CONF_PENDING); VERIFIED is reachable only via
  promoteToVerified with a receipt — the FPR=0% invariant from the plan is
  enforced by data structure, not prompt.
- Unit suite (6 tests) green; standing swarm gate green after registration.

## What it does NOT claim

- No claim of live-LLM productivity gain. This is harness-behavior
  measurement on deterministic benches only.
- Not wired into the QueryEngine/swarm runtime yet; wiring is a follow-up
  arc gated on this primitive shipping.
