# R3: Falsification ledger for goal resume — verdict: SHIPPED (kernel proven, then production-wired and A/B verified)

Question (rnd_plan.md issue 3): after an interrupt/resume, does a persisted
ledger of falsified (failed) attempt fingerprints stop the agent from
re-entering the same dead end, without breaking legitimate retries?

## A/B (deterministic, `r3-falsification-ledger.mjs`, results in `r3-results.json`)

Scenario: resumed goal; scripted agent repeats the SAME failing Bash command
for 7 turns, then diverges to a working command at turn 8. Treatment resumes
with the prior session's failure already recorded (crash + resume path).

| Metric | Baseline | Treatment (ledger) |
| --- | --- | --- |
| Command executions | 8 | 2 |
| Host interceptions of identical failing emission | 0 | 7 |
| Both arms converge to final success | yes | yes |

**Measured win: 8 → 2 executions (75% fewer wasted executions of an
identical falsified action), with identical convergence.** The interception
returns the recorded failure evidence plus a forced-divergence instruction,
so the model's context gains information instead of losing an execution.

## Why this is the right semantic, not just any dedupe

- **Scope**: ledger is keyed by (goal, revision); a steering revision or a
  new goal voids it (mirrors `GoalFailureEvidence.version()`).
- **Only failed attempts enter** — successes must be repeatable.
- **Legitimate retries must not be blocked**: rerunning `npm test` after an
  edit is correct workflow, not a dead loop. The production gate must
  intercept only when the emission is identical AND no intermediate mutating
  tool ran (no Edit/Write/apply since the recorded failure) AND the failure
  signature matches. This converts the existing SOFT rule
  ("Diagnose repeated failed actions without new evidence", auto.ts:51;
  unchanged-checkpoint stagnation reminder, auto.ts:1214) into a HARD,
  evidence-carrying host rule.
- **Bounded**: ≤16 fingerprints per goal, ≤200-byte failure digests.

## Production wiring deferred — why (superseded by the section below)

Wiring the interception into `src/query.ts` + Bash result handling touches
the tool-execution hot path, where a wrong interception blocks legitimate
work (regression risk on AGENTS.md rule 4: bounded retries with new
evidence). The kernel and its A/B above prove the value; the wiring needs
its own change + regression suite (mutating-tool tracking between emission
and intercept) before it can ship under the experiment-gated rule.

## Production wiring — shipped and A/B verified

The deferral clause above is now satisfied. The production module is
`src/query/falsificationLedger.ts` (same semantics as the kernel, plus
durability, bounds, and the epoch gate), wired at five points:

1. `src/Tool.ts` — `ToolUseContext.falsificationLedger?` (main thread
   only; `createSubagentContext` deliberately does not propagate it).
2. `src/query.ts` — instantiation for `mainGoalThread` with
   `getAutoGoalSessionId()`, per-turn `setGoal(goalAtRequest)` refresh,
   context attach, and `record(goal, attempts, results)` at end of turn
   next to `goalFailureEvidence.record`.
3. `src/services/tools/toolExecution.ts` — interception before Bash
   dispatch (identical fingerprint + `entry.epoch === currentEpoch` +
   non-empty failure → answered with the recorded failure + forced
   divergence, never executed), and `noteMutatingTool()` before
   Edit/Write/NotebookEdit dispatch (the sole `tool.call` site) so
   legitimate post-edit retries pass.
4. Durable state: `.future-code/falsified-attempts.json` (or
   `.future-code/goals/<sessionId>/…`), atomic tmp+rename, mode 0o600,
   schema 1, ≤256KB with oldest-first pruning; fails open everywhere.
5. Scope: `(goal, revision, activeSteering)` and `state === 'ACTIVE'` —
   steering or goal change voids entries; restart resets the epoch so
   only epoch-0 entries can intercept after resume.

Regression suite: `tests/correctness/falsification-ledger.test.ts`
(9 tests: interception, no-overreach, epoch gate, scope voiding,
success/intercepted-id exclusion, bounds, crash+resume durability, file
location/mode, corrupt-file fail-open) — 9/9 pass, wired into
`scripts/test-correctness.mjs`.

## Production A/B (`r3-production-bench.mjs`, results in `r3-production-results.json`)

Drives the real production module through the exact dispatch semantics
toolExecution.ts applies (checkIntercept before Bash, markIntercepted on
interception, noteMutatingTool before mutating dispatch, record at end of
turn), with and without the wiring.

| Scenario | Arm | Executions | Interceptions | Outcome |
| --- | --- | --- | --- | --- |
| A kernel-repeat (7 failing turns + 1 working) | baseline | 8 | 0 | finalOk=true |
| A kernel-repeat | treatment | 2 | 6 | finalOk=true |
| B legitimate-retry corpus (20 × fail→Edit→retry) | baseline | 60 | 0 | retries ok 20/20 |
| B legitimate-retry corpus | treatment | 60 | 0 | retries ok 20/20 |
| C divergence info | treatment | — | 1 | failure+divergence+attempt carried |
| D crash-resume | treatment | — | 1 | resumed instance intercepts |

**Measured win: 8 → 2 executions on the dead-loop pathology, 6 of 7
identical re-emissions answered with evidence instead of executed, zero
interference with 20 legitimate post-edit retries, interception message
carries the recorded failure + forced-divergence + the recorded attempt,
and the ledger survives crash+resume.** All bars met (exit 0).

Post-change gates (all four, run serially, Node 22.16.0):
correctness 543 tests / 0 fail (1 pre-existing skip), swarm 653/653,
resilience 183/183, foundry 1007/1007. Baseline for the same gates was
green on the pre-change HEAD, so the change introduces no regression.

## Reuse note

`work-state.json` already accepts `attempts: [{action,result,next}]` (max 4,
model-maintained, advisory). The host-managed ledger is deliberately a
separate durable file (`.future-code/`-scoped) because host-enforced
interception cannot trust model-maintained state to contain the failures it
must enforce.
