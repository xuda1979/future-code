# Feedback analysis: review of `Future_Code_Long_Project_Design.docx`

Date: 2026-11-26. Target: `experimental` @ `e4615e0`. The review references
`eddbba5`, which is an ancestor of this branch; its quotes about
`query.ts`, `Foundry`, `ResearchJobs`, `SwarmDriver`, `safePath` and
`kernel-v3/progressEvaluator.ts` were verified against the current tree.

Verdicts: **ADOPT** (correct as stated), **ADOPT*MOD** (real problem, wrong
literal fix), **DEFER** (right idea, wrong layer or not yet justified),
**REJECT** (incorrect for this repo).

---

## Part 1 — "High-value decisions to keep"

| Claim | Verdict | Note |
|---|---|---|
| Three-clock liveness over K4 cycles | ADOPT | Confirmed: `progressEvaluator.ts:102-111` has one reframe then hard halt regardless of job state. |
| Post-hoc evidence-consumption accounting | ADOPT | Required companion to F1; without it drift attribution is unfalsifiable. |
| Idempotent broker before dispatch | ADOPT | `ResearchJobs` already persists intent; the key must include the objective, which today it does not. |
| Sequencing rollout before synthesis | ADOPT | |
| Amdahl accounting (1.54× vs 2×) | ADOPT | Arithmetic checks out: 0.6·100 + 0.4·(10/0.8)=65 h ⇒ 1.54×. |

---

## Part 2 — Six "critical flaws"

### F1 Intra-turn drift detection relies on an undefined oracle — ADOPT*MOD

Real gap: "unproductive tool group" and "actionable drift" have no predicate, and
shadow-only Step 2 records drift without stopping it.

Corrections:
- Ship shadow before hard because the project forbids unmeasured behaviour
  changes; hard mode is a promotion, not the starting state.
- `(exitCode, topStackFrameHash)` is unstable. Use a normalised failure
  signature (exit code + error class + stabilised message).
- "10 active minutes without `checkRef`" blocks legitimate long reads. Count
  time without an *evidence-relevant* action instead.

### F2 "Renew on fresh evidence" re-opens yak-shaving — ADOPT*MOD

Correct that a renew-on-evidence rule is self-defeating. But forbidding any
successor lets a real discovery die at turn 20. Fix: no renewal of the mission
(budget, fence and raw context are final); the host may mint a *new* mission
only from a retired receipt that carries a genuine blocker witness.

### F3 Blind planner multi-day amnesia — ADOPT*MOD

Correct problem. A flat "≤4 KB of records" is ~20 entries and overflows before
hour 48. Fix: 1 KB recent full records + 3 KB per-epoch digest, full detail out
of line. Also: dedup must be `(hypothesisId, changeDigest)`, not the doc's
`(revision, hypothesis, candidate, evaluation identity)` alone — the doc's key
lets the same dead change reappear under a new revision.

### F4 Over-strict crystal validation starves offload — ADOPT*MOD

Correct that held-out synthesis + live LLM shadow kills the 24 h/72 h targets.
Corrections:
- Keep a numeric tolerance replay for `METRIC_EXTRACT`; schema replay for
  `ERROR_CLASSIFY`. A planted "wrong answer" control proves the check runs, not
  that the extractor is correct on a distribution shift.
- Shadow must not cost a live LLM turn: replay recorded worker receipts for the
  same input digest.
- `dependencyHash` scoping is **project-declared** (`dependencyInputs`); core
  must not encode "parser/CLI" (project rule: no domain knowledge in core).

### F5 No kernel mechanism to bridge the Amdahl compute gap — ADOPT*MOD

Correct requirement. But the repo already has exactly this ladder in
`durable/promotionLadder.ts` with rungs `static / isomorphic_surrogate /
target_canary / production` and a freshness-checked `admit()`. Introducing
"Rung 0/1/2" as new terminology would fork one physical resource into two
vocabularies. Map: cheap = 0+1, expensive = 2+3; reuse `PromotionLadder.admit`.

### F6 Blind planner vs literal path-scope deadlock — ADOPT

Correct and cheap to fix deterministically. Two safeguards added: the closure
must refuse (not silently truncate) on overflow, and must never add protected
paths or `.future-code`.

---

## Part 3 — Three contract bugs

| Item | Verdict | Note |
|---|---|---|
| B1 6-decision rule conflates hypothesis and subgoal | ADOPT*MOD | 2 per hypothesis is right, plus one exemption: a *recovery* run after a signed regression restored the incumbent is not a third trial. |
| B2 Prerequisite accounting ambiguity | ADOPT | Exact wording adopted: consumption = consumer passed the blocked check/failure signature. |
| B3 Late failure from upstream stubs | ADOPT | Adopted verbatim; also constrains B2 (a stub fix cannot count as a prerequisite). |

---

## Part 4 / 5 — Patch checklist

Adopted with the module mapping above. Two checklist lines are adjusted:

- "Define a deterministic zero-LLM classifier" → implemented by extending the
  shipped `classifyGoalHorizon` rather than a new classifier.
- "bounded `FalsifiedLedger` + 1-hop closure + rung gate in `MissionBinding`" →
  rung gate is enforced in job admission via `PromotionLadder`, not duplicated
  as a `MissionBinding` field.

---

## Points where the review overreaches

1. **"Six concrete architectural loopholes"** — F2 and F1 largely overlap
   (both are "the lease outlives its authority"); treating them as independent
   inflates the count. Implementation merges their state machine.
2. **Effort framing** — the review's "will stall >3-day projects" is a
   hypothesis. None of the six has a measured trace in this repo yet; the plan
   therefore gates each on a paired experiment before promotion.
3. **"Exact TypeScript interfaces" offer** — declined as a deliverable; the
   interfaces here are deliberately thinner than the doc's sketches because they
   extend existing records (`swarm_objectives`, `Task`, `Capsule`) instead of
   introducing a parallel type system.
4. **`dependencyHash` scoping advice** — technically sound for one project,
   but it encodes domain structure into the kernel. Rejected at the core layer.
