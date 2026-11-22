# FC-Kernel v3 — High-Decision-Density Agent Kernel (2026-11-22)

Branch: `kernel-v3-20261122` (from `experimental`)

## Origin

The FC-Kernel v3 plan targets "single-step effective decision density" as the
core kernel metric and prescribes a fixed 8-stage deterministic pipeline:
insight-first → hypothesis/dependency audit → context admission scheduling →
mainline planning → global budget allocation → atomic execution → continuous
falsification → progress evaluation. The full plan document (goals, success
metrics, nine root-cause defects, 8-stage architecture, 16-week milestones,
benchmark protocol vs Claude Code/Codex, risks R1–R6, follow-up roadmap) is
reproduced verbatim in [KERNEL_V3_PLAN.md](KERNEL_V3_PLAN.md).

## Disposition rules (governing this arc)

Inherited from memory + AGENTS.md + the durable-substrate arc:

1. Every change must win a pre-declared A/B experiment vs no-change. No
   obvious advantage = no ship.
2. Core stays domain-generic. Domain semantics live in project config.
3. Synthetic benches measure harness behavior only — never evidence of
   live-LLM productivity.
4. Gates: `node scripts/test-correctness.mjs`, `test-resilience.mjs`,
   `test-foundry.mjs`, `test-swarm.mjs` with
   `~/.nvm/versions/node/v22.16.0/bin` prepended (bare `node` is a bun shim).
5. Stage-1 (InsightEngine) and Stage-4 (MainlinePlanner) require a live model
   in the loop by design; they are NOT implemented as host heuristics on
   speculation. Host-side, model-free pieces of the remaining stages are.

## Plan → experiment mapping

| Plan stage | Host-testable, model-free primitive | Experiment | Ship bar (pre-declared) |
|---|---|---|---|
| Stage 2 epistemicGraph.ts | 4-tier epistemic layering + conjecture-dependency hard rejection + transactional CASCADE_STALE over SQLite | K1 | Conjecture-as-premise interception 100% (baseline 0%); cascade marks all and only hard-causal downstream in O(V+E) inside one transaction (baseline manual re-audit misses >0); no correctness regression on claims tests |
| Stage 3 contextScheduler.ts | Resident capsule + pointer index + sufficiency-gated recall with TTL-1 ephemeral slices + drift intercept | K2 | ≥60% lower model-visible context bytes at 100% answer-slot recall on a 40-turn synthetic trace vs compactHistory byte-budget suffix retention (baseline recall <100% or higher bytes); drift loop intercepted ≥3 turns earlier |
| Stage 5 budgetController.ts | Mainline/side-branch hard pool split + two-tier R_IO throttle + CIRCUIT_BREAK_IO | K3 | Runaway side-branch capped at ≤20% budget (baseline unbounded); healthy sessions trip 0/50 false breaks; mainline work never starved |
| Stage 8 progressEvaluator.ts | P_t mainline progress + MRC marginal return + double diminishing-returns breaker with reframe allowance | K4 | Idle-polish loop halted within 2 evaluations (baseline tokenBudget delta<500 rule runs ≥6 extra turns); completed-task zero-polish: 0 extra turns both arms on success path; no premature halt on genuine slow-progress trace |
| Stage 7 falsificationLoop.ts | Tier-promotion rule requiring negative-control rejection + REFUTED negative-knowledge records | K5 | Pseudo-green (tautological) verifier captured ≥90% via negative control (baseline 0%); zero false refutations of genuinely-passing candidates (20/20) |

## Non-goals for this arc

- No Stage-1 InsightEngine / Stage-4 MainlinePlanner host heuristics (need a
  live model; any host-only approximation would be domain guessing).
- No rewiring of the interactive QueryEngine `/goal` path or swarm runtime to
  the new modules — primitives + benches + tests first; wiring is a follow-up
  arc gated on these shipping.
- No CLI changes, no settings changes, no scheduler changes.
- No claims about live-LLM decision density, EDD ≥4×, or beating Claude
  Code/Codex — those require the M4 benchmark protocol with live models,
  which this arc does not run.

## Per-experiment template

`experiments/kernel-v3-20261122/k{n}-{topic}/` with `bench.mjs`
(deterministic runner writing `results.json`), `results.json`,
`VERDICT.md` (WIN shipped / NO-SHIP / NOT TAKEN).
