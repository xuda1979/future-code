# Future Code on long projects — revised implementation plan

Status: revised from `Future_Code_Long_Project_Design.docx` (26 Nov 2026) after
review against `experimental` @ `e4615e0` (the reviewed head referenced by the
document, `eddbba5`, is an ancestor of this branch).

Companion artefacts in this directory:

- `Future_Code_Long_Project_Design.docx` — the original design (unmodified).
- `design.txt` — plain-text extract of that document, for grepping.
- `FEEDBACK_ANALYSIS.md` — per-claim verdicts (adopt / adopt-with-change / reject).

This plan is the specification of record. Where it disagrees with the docx, this
file wins; the docx is kept only as provenance.

---

## 0. Ground rules

1. **Nothing ships on faith.** Every mechanism below lands behind
   `FUTURE_CODE_LONG_PROJECT` (comma-separated feature list, default empty =
   prior behaviour byte-identical) and must beat the no-change arm on a paired,
   scripted-drift benchmark before it is promoted. This is a standing project
   rule, not a per-feature choice.
2. **No new rung taxonomy.** The repo already has
   `src/harness/foundry/swarm/durable/promotionLadder.ts` with rungs
   `0 static → 1 isomorphic_surrogate → 2 target_canary → 3 production`.
   The review's "Rung 0/1/2" is *the same ladder*; we reuse its numbering and
   never introduce a second one.
3. **Deterministic first, LLM second.** Every enforcement decision in this plan
   is a pure function of persisted records: no judge model, no token spend, no
   wall-clock guess. Where a decision is unavoidably semantic it stays advisory
   and out of the critical path.
4. **Persisted counters, not context counters.** All drift, lease and flat-score
   counters live in the journal / `StateStore` keyed by `(run, taskId, fence)`.
   A restart resumes them; it never resets them. (The docx does not say this;
   without it every counter in the docx is a context-window artifact.)
5. **Goal handoff is a router, not a rewrite.** Short `/goal` invocations keep
   the current path and latency budget (`≤5%` p95 regression).

---

## 1. What we keep from the design, unchanged

These five decisions survived review intact and are locked:

| # | Decision | Why it stays |
|---|---|---|
| K1 | **Three-clock liveness** (last host contact / last execution or checkpoint event / next comparable-measurement deadline) over raw K4 cycles | The 6-cycle probe shows `ProgressEvaluator` cannot distinguish idle polish from a healthy job awaiting its first score. Both give `FORCE_INSIGHT_REFRAME` at cycle 3 and `HALT_DIMINISHING_RETURNS` at cycle 6 today (`src/harness/kernel-v3/progressEvaluator.ts:102`). |
| K2 | **Post-hoc evidence-consumption accounting** — charge time as direct/prerequisite only after the next objective decision or blocked consumer actually consumed the output | Closes the "generate unused diagnostics" loophole. |
| K3 | **Idempotent effect broker before provider dispatch** in `SwarmDriver`, key = `(objective, logical operation, argument digest, intended replicate)` | `ResearchJobs` already persists intent and reconciles; this binds it to the objective. |
| K4 | **Sequencing: handoff → scope/drift → durable jobs → read-only crystals → background synthesis** | Stops engineering from stalling inside crystal compiler edges before a live run exists. |
| K5 | **Explicit Amdahl accounting**: at 60% fixed compute, drift 90%→20% is only 1.54×; 2× needs compute shortening, avoidance or overlap | Honest bar; makes Flaw 5 a first-class requirement. |

---

## 2. Where the review is right, where it is not

The review is strong on failure modes and weak in four places. Full table in
`FEEDBACK_ANALYSIS.md`; the load-bearing corrections:

### 2.1 Adopted as written

- **F1** Four zero-LLM drift triggers replacing "unproductive tool group".
- **F2** 20-turn / 20-active-minute worker lease is strictly non-renewable;
  the worker retires context and emits `PARTIAL_EVIDENCE` or `BLOCKER`.
- **F3** Bounded `FalsifiedLedger` projection in the planner read view.
- **F5** Cheap-rung gate before expensive compute + overlap prefetch.
- **F6** Deterministic 1-hop import/symbol closure when minting scopes.
- **B1** ≤2 non-improving comparable evaluations per `hypothesisId`; the
  6-decision cap moves to `subgoalId`.
- **B2** "Confirmed necessary" means the consumer got past the blocked
  `checkRef`/failure signature, not that its science improved.
- **B3** `STUB` provenance limited to downstream/non-consumed sinks.

### 2.2 Adopted with a change

| Claim | Change | Reason |
|---|---|---|
| F1: "hard interruption in Step 2" | Ship Step 2 with `drift_guard` **default OFF**. Shadow arm journals every trigger and every would-be interruption; the A/B gate promotes hard mode when the shadow arm shows drift reduction with a false-block rate under budget. | The project rule forbids shipping unmeasured behaviour changes. Shadow-first is also how `invariant_ratchet` and `velocity_governor` were promoted (`SHADOW_MODE`, `FUTURE_CODE_LH_SHADOW`). |
| F1: "identical `(exitCode, topStackFrameHash)`" | Compare a **normalised failure signature**: exit code + error class + message with volatile parts stripped (line/col, hex ids, tmp paths). | Stack frame hashes change whenever an unrelated line shifts; the literal rule would both miss real repeats and fire on edits. |
| F1: "10 active minutes without `checkRef`" | Count minutes **without any evidence-relevant action** (declared check, probe, job submit, or a read whose span is in the mission's declared read cone). Read-only discovery missions with a registered probe are exempt until the probe budget is spent. | A legitimate first action is often >10 minutes of code reading; the literal rule would block correct work. |
| F2: no renewal at all | No renewal **of the same mission**. The host may mint a *new* mission with a fresh binding and fence if the retired receipt carried a genuine new blocker. The worker still loses its raw context. | Keeps the anti-yak-shave property; avoids dead-ending a real discovery on turn 20. |
| F3: `≤4 KB` ledger | Split the budget: **1 KB** most-recent full records + **3 KB** one-line-per-epoch digest; full detail out of line, referenced by digest. A hard 4 KB of rich records is ~20 entries and would overflow within one day. | The ledger must survive 72 h, not 4 h. |
| F4: drop semantic validation for Tier-1 | Keep **numeric tolerance replay** for `METRIC_EXTRACT` and schema replay for `ERROR_CLASSIFY`; drop only LLM shadow and synthetic-holdout generation. | "Schema-valid wrong answer" is exactly the failure a pure read/extract crystal produces; a planted control alone does not catch a systematic tolerance bug. |
| F4: shadow mode costs 100% of LLM turns | Shadow = **replay against recorded worker receipts from the event journal**, not a fresh LLM turn. A Tier-2 candidate is admitted only if its dry-run output is equivalent to the recorded receipt for the same input digest. | Removes the starvation cause while keeping an equivalence check for effectful crystals. |
| F5: "Rung 0 = smoke <2 min, Rung 1 = canary <15 min, Rung 2 = full" | Map onto the existing ladder: cheap rungs are `0 static` + `1 isomorphic_surrogate`; `2 target_canary` and `3 production` are expensive and gated. Budgets stay the ladder's (`3 s / 15 s / 3 min`), configurable per project. | Two taxonomies for one physical resource is a bug factory. |
| B1: "max 2 flat/regressing comparable runs" | Initial run + at most 1 correction = 2 trials. A **third** is allowed only as a *recovery* run when a signed regression restored the incumbent and the hypothesis is unchanged. | A bug fix plus a hyperparameter correction are both legitimate; the recovery case is not a third hypothesis trial. |
| Entry classifier | Extend the existing `classifyGoalHorizon` (`src/commands/goal/auto.ts:139`): route when `--foundry` is passed, when an `ObjectiveFrame` already exists for the cwd, or on `decideAutoGoalContinuation` cycle ≥ 2. | Reuses shipped code; keeps short `/goal` fast. |

### 2.3 Rejected or deferred

- **"Define `dependencyHash` as only the parser/CLI contract files"** — right
  direction, but it is project-specific domain knowledge. The kernel exposes a
  *declared* `dependencyInputs` list in the crystal manifest and lets the
  project choose; we never hard-code "parser/CLI" into core (project rule: core
  stays domain-generic).
- **"Within two worker turns" for scope-violation witnesses** — kept as a
  target, not a kernel constant; the current admission already blocks before the
  effect, and the witness deadline is a policy number the supervisor owns.
- **New `ObjectiveFrame` storage** — the repo already persists objective
  revisions in `swarm_objective_revisions` / `swarm_objectives` (see
  `objectiveForRun` in `src/harness/foundry/swarm/jobs.ts`). We extend those
  records rather than add a parallel store.

---

## 3. Revised architecture

### 3.1 ObjectiveFrame (extends existing objective records)

```
ObjectiveFrame = {
  rootId, rootRevision, originalInstructionHash, acceptanceContractHash,
  subgoalId, parentSubgoalId, planEpoch, requiredAssertionId,
  lastVerifiedReceipt, nextEvidenceKind, nextEvidenceDue, nextActionId,
  // added by this plan
  hypothesisId, changeDigest,          // current branch identity for flat caps
  driftClockStartedAt,                 // persisted, survives restart (rule 4)
}
```

Stored in a new `StateStore` document (`long-project/objective.json`) keyed by
`rootId`, with revisions appended to the existing objective-revision table. The
model sees only the typed projection; the host keeps the lossless instruction.

### 3.2 Drift guard (F1) — four deterministic triggers

Evaluated after each admitted tool result, before the next provider request.
State is per `(run, taskId, fence)` and persisted.

| Trigger | Predicate | Action |
|---|---|---|
| `unverified_mutation_run` | >3 `edit_file`/`write_file`/`delete_file` groups since the last `run_check`, `run_probe` or declared canary | stop before the 4th; force `checkRef` or emit `BLOCKER` |
| `read_loop_stagnation` | the same `(path, span)` (or the same log slice digest) observed ≥2× with no intervening state change (patch hash, job state or check verdict) | stop; inject the recorded next action |
| `identical_failure_hash` | two consecutive executions with equal normalised failure signature and no input file in the failure's cone changed | stop; require a different hypothesis or a reproducer |
| `evidence_deadline` | `evidenceDeadlineMs` of active time without any evidence-relevant action | pause; next turn must be a canary, a job submit or a `BLOCKER` witness |

Modes: `off` (flag absent) / `shadow` (journal only) / `hard` (typed abort
`DRIFT_GUARD_<trigger>` with the persisted counter as evidence). Shadow is the
default for the first A/B run.

Attribution classes: `direct | prerequisite | exploration | unrelated |
compute_wait | external_wait | unattributed`. Only `direct` and (post-hoc
confirmed) `prerequisite` are credited; everything else lands in the drift
numerator used by the scorecard.

### 3.3 Non-renewable lease (F2)

`LeaseBudget = { maxTurns: 20, maxActiveMs: 20*60_000 }`. The worker may detach
an already-validated command into a zero-token `ResearchJobs` lease; that does
not extend its own budget. At exhaustion the host issues
`PARTIAL_EVIDENCE | BLOCKER | CANARY_DETACHED`, retiring the raw context, then
re-admits against the frame. There is no `renew` operation.

### 3.4 Flat-score caps (B1) and three-clock liveness (K1)

```
hypothesisFlatCap = 2   (initial + 1 correction; recovery run exempt)
subgoalFlatCap    = 6
branchDelayReviewMs = 90 * 60_000
```

Three clocks drive the decision; `ProgressEvaluator` receives
`measurementStatus` so `Running, score not yet due` never reaches the
diminishing-returns breaker. Statuses:

- `running_not_due` → release slot, subscribe, bounded backoff
- `measurement_overdue` → evaluate latest complete checkpoint; record cause if none
- `improved | regressed | flat` → frozen direction × signed delta
- `transport_unknown` → reconcile by operation key; never relaunch blindly

### 3.5 FalsifiedLedger (F3)

Append-only projection, `≤4 KB` rendered:

```
per epoch: {epoch, retiredHypotheses, rejectedCandidates: n, topFailureReasons: [≤2]}
recent   : {epoch, hypothesisId, changeDigest, comparableDelta, failureReason}  (last N fitting 1 KB)
```

Dedup key `(hypothesisId, changeDigest)`; a re-proposal of a falsified pair is
rejected before the planner spends a decision turn.

### 3.6 Import & symbol closure (F6)

Host-side, zero-LLM, at binding time:

1. Planner names **seed handles** (`path` or `symbol`), not the full scope.
2. Host computes the **1-hop** local closure over the TS/JS module graph plus
   co-located tests (`*.test.ts`, `tests/**` mirror), using a bounded regex
   import scan (same posture as `deriveInvariantChecks`).
3. Closure is capped at 12 files (direct) / 5 (prerequisite). Overflow is a
   structured refusal, never silent truncation. Protected paths and
   `.future-code` are never added.
4. The binding records `seeds` and `expanded` separately so an audit can see the
   exact delta the host granted.

### 3.7 Rung gate + overlap prefetch (F5)

- `admitExpensiveRun(candidateDigest)`: expensive rungs (2, 3) are refused
  unless fresh passing receipt chains exist for rungs 0 and 1 on the same
  source and declared input digests. Implemented against `PromotionLadder`.
- Prefetch: when a branch enters `running_not_due`, the scheduler wakes the
  planner **once** to stage candidate B through rungs 0–1 in a separate
  worktree. Prefetch never submits a full-budget job and never touches the
  running branch's write scope.

### 3.8 Crystal tiers (F4)

| Tier | effectClass | Promotion gate |
|---|---|---|
| 1 | `READ_ONLY`, `METRIC_EXTRACT`, `ERROR_CLASSIFY`, `CANARY_WRAPPER` | 3/3 exact replay + 1 planted corrupted-output control + schema/tolerance check + deterministic sandbox; `dependencyHash` scoped to declared `dependencyInputs` |
| 2 | `WORKSPACE_MUTATE`, `EXTERNAL_SUBMIT` | Tier-1 gate **plus** dry-run equivalence against recorded receipts on the same input digest (no live LLM turn) |

Offload targets stay `≥40%` at 24 h and `≥70%` at 72 h but are *diagnostics*,
not acceptance criteria.

### 3.9 Stub provenance (B3)

`STUB` is legal only for downstream sinks (plots, exporters, dashboards). An
upstream data/model input that fails requires either a real minimal fixture
slice or a hop-1 prerequisite repair **inside the same plan epoch**.

---

## 4. Implementation steps (each independently testable)

Step 1 — **Objective handoff and classifier** (no guard yet).
`shouldRouteToFoundry(...)` pure classifier + frame fields; `/goal --foundry`;
persisted frame and owner generation. Exit test: `/goal`, restart, compaction
and steering all restore the same root/subgoal; two sessions cannot mint
duplicate work; short tasks unchanged in p95 microbench.

Step 2 — **Drift guard + closure + scopes** (flag `drift_guard`, shadow first).
Pure modules `driftGuard`, `importClosure`, `accounting`; driver wiring in
shadow; A/B runner. Exit test: planted yak-shave, read-loop, identical-failure
and no-ready-action traces produce the expected trigger; legitimate cross-file
and exploratory traces produce none; false-block rate measured.

Step 3 — **Non-renewable lease + three-clock liveness + flat caps**.
`lease`, `threeClock`, `flatCap`; `ProgressEvaluator` fed `measurementStatus`.
Exit test: healthy long job stays live; genuine flat branch pivots; restart
mid-run resumes counters unbumped.

Step 4 — **FalsifiedLedger + planner projection**.
Exit test: epoch-3 planner view contains epoch-1 failures; a falsified
re-proposal is rejected without a decision turn; projection ≤4 KB at 72 h
synthetic depth.

Step 5 — **Rung gate + prefetch**.
Exit test: full-budget submission without cheap receipts is refused with the
missing rung list; prefetch stages B while A runs and never exceeds cheap rungs.

Step 6 — **Crystal routing, then background synthesis** (Tier-1 fast path).
Exit test: known read/extract operation completes with zero provider calls;
ambiguous signature or version change falls through; planted wrong-answer
control is caught; Tier-2 shadow uses recorded receipts only.

---

## 5. Experiment gates (required before any promotion)

Each step ships `off`/`shadow` and is promoted only when the paired arm wins.

| Gate | Baseline arm | Treatment arm | Required evidence |
|---|---|---|---|
| G-Drift | flags empty | `drift_guard` (shadow → hard) | drift-blocked rate ↑, avoidable tool calls ↓, false-block rate ≤ declared budget; legitimate-work arm not regressed |
| G-Lease | renewable 20/20 | non-renewable + re-admission | untouched yak-shave time-to-canary ↓; no real discovery dead-ended in the trace set |
| G-Flat | 6-decision flat rule | 2-per-hypothesis / 6-per-subgoal | wall time on dead hypotheses ↓; no premature retirement of a late-improving branch |
| G-Ledger | 6-receipt planner view | + FalsifiedLedger | duplicate falsified proposals ↓; decision turns per real decision ≤ before |
| G-Rung | direct full submission | rung-gated + prefetch | device idle between jobs ↓; cheap-rung catches per expensive run > 0; no admitted run lacking receipts |
| G-Crystal | LLM route | Tier-1 offload | zero-provider-call outcomes ↑ with equivalent outputs; no wrong-answer escapes |

Promotion rule for all gates: treatment must show the directional win with a
paired 95% lower bound above the no-change arm on the scripted suite, and must
not reduce verified milestones. Otherwise the feature stays OFF (project rule).

The scripted suite is `experiments/long-project-drift/` (Step 2) and extends to
cover Steps 3–6. It generates drift traces deterministically from a seed so
paired arms see identical events; only the response changes.

---

## 6. Patch checklist applied to the docx

| Docx section | Before | After |
|---|---|---|
| Entry point | "qualifying long goals" undefined | `shouldRouteToFoundry`: `--foundry`, existing frame, or cycle ≥2 |
| Intra-turn drift | "observation mode", 3 unproductive groups, 10 min | 4 deterministic triggers; shadow then hard; normalised failure signature |
| Worker budget | "renew on fresh evidence" | non-renewable; new mission only, fresh fence |
| Liveness | retire hypothesis after 6 flat decisions | 2 per hypothesis (+recovery), 6 per subgoal |
| Crystals | held-out + shadow LLM + broad `dependencyHash` | tiered; Tier-1 fast path; Tier-2 shadow on recorded receipts; project-declared dependency inputs |
| Kernel interfaces | 6 receipts + blockers | + FalsifiedLedger; + 1-hop closure; + rung gate in `MissionBinding` |
| Counters (new) | implicit in context | persisted per `(run, taskId, fence)` |

---

## 7. Scorecard (unchanged targets, now measurable)

- Indirect + unattributed ≤20% of agent-controlled critical-path time over 72 h.
- ≥2× accepted fixed milestones/day at matched compute; paired 95% lower bound >1×.
- Zero wrong-root/wrong-subgoal dispatches across steering/restart/compaction.
- First candidate dispatched within 15 min of readiness; act within 5 min of a
  decision-changing result.
- Zero false acceptances, duplicate billable submissions, unsupported
  prerequisite admissions, out-of-scope commits or lost checkpoints.
- Short-task p95 latency regression ≤5% at equal acceptance (≥100 paired tasks).
- Compute multipliers reported separately from drift so a 1.54× drift-only
  result is never reported as 2×.
