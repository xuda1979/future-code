# RSI

## Scope

Recursive self-improvement as a measured, host-gated loop: the Foundry
automatic recipe-evolution cycle with durable receipt resume, the 2026-11-07
implementation review of unattended project-neutral RSI, the R&D capability
review, privacy-minimized episode/outcome-graph artifacts, evidence-grounded
reflection with deterministic shortcoming detectors, sovereign-kernel
authority boundaries, and the 2026-11-12 Chinese-language autonomous-execution
and RSI-context repair fixes (goal continuation, context overflow, session
isolation, self-improve accumulation). The automatic loop optimizes validated
execution knobs; it is not a claim of open-ended recursive intelligence
improvement.

Consolidates: RSI_LOOP.md, RSI_REVIEW_20261107.md, RND_CAPABILITY_REVIEW_20261028.md,
RND_EPISODES.md, RND_REFLECTION.md, SOVEREIGN_KERNEL.md,
autonomous-decisions-20261112.zh.md, autonomy-rsi-context-20261112.zh.md

## Verified Working Patterns

### Automatic recipe evolution loop (source: RSI_LOOP.md)

`node --experimental-strip-types src/harness/foundry/cli.ts evolve --protocol
examples/foundry/protocol.json --allow-exec --auto-promote --max-cycles 3`.
`--max-cycles` defaults to 1, accepts 1..100; contract ceilings, task graph,
checks, objective and gain threshold stay fixed. Each cycle resumes an
unfinished matching evaluation before creating new work; a ready admission is
reused. `--auto-promote` authorizes activation of an admitted recipe only, not
deployment or acceptance changes. Every evaluation persists baseline/candidate
run IDs **before execution**; `evaluation-resume --evaluation EVALUATION_ID
--allow-exec` resumes after crash/cancel. Resume rejects changed protocol,
contract, recipe lineage, root tasks or accepted evidence; concurrent resume
helpers share runs and a stale receipt writer must reload after a compare-and-
swap conflict. Automatic evolution lists legacy incomplete receipts in
`skippedEvaluations` and preserves old evidence. Return fields:
`evaluations`, `skippedEvaluations`, `active`, `stopReason`, whose values are
`no-evidence-backed-change`, `cycle-limit`, `paused`, `unknown-evidence`,
`awaiting-promotion`. Exit 130 = interrupted; exit 2 = unknown evidence or a
bounded call with trials but no admission; exit 0 = admission or exhausted
hypotheses. Completed trials are remembered for the exact baseline and
protocol; a rejected or unmeasurable configuration is skipped on the next
automatic suggestion. Admission compares the exact frozen **root** task graph,
verifies every accepted child, and requires every task in a successful run to
be complete. A worktree-swarm goal ledger must never drift back to a superseded
goal.

### Measured RSI cycle ledger (source: RSI_LOOP.md, RSI_REVIEW_20261107.md)

One cycle: monitor → analyze → change → test → measure → ship, repeated.
Snapshot before/after with `node --experimental-strip-types
scripts/rsi-cycle-snapshot.ts before|after`; each run appends one JSON row to
`.future/rsi-cycle.jsonl` with per-lane suite times (pass/fail + msec), git
head and the size of `~/.future/projects` (session-store symlinks excluded).
Failed lanes record exit/signal/error diagnostics and exit 1 after appending
the row; `--dry` skips suites (metadata only). Run with **Node**, never Bun
(the node-lane launchers are Node-only and `process.execPath` resolves to the
Bun binary). Rows are telemetry, not an acceptance admission: suite timing and
store size alone cannot establish causality or a productivity gain. Test lanes
are `scripts/test-commands.mjs`, `test-foundry.mjs` (core foundry, Node),
`test-correctness.mjs` (Node + python), `test-resilience.mjs`, `test-surfaces.mjs`;
Bun lane `bun test tests/hact tests/api tests/harness --preload
./tests/api/retry-isolation.ts`; CI adds `test-swarm.mjs` / `test-retirement.mjs`.
Do NOT run a bare `bun test tests/` sweep — it produces hundreds of spurious
failures under Bun. Deploy drift rule: a committed change is not a deployed
change (verify the installed revision); `./build.sh` rebuilds `./future-code`,
`./install.sh` is idempotent but prompts for credential URLs.

### Durability and hydration repairs (source: RSI_REVIEW_20261107.md)

Seven tracked finding→repair pairs: (1) `evaluate` retained only completed
pairs → freeze every arm ID before execution, add `resumeEvaluation` /
`evaluation-resume`, reuse scheduler fencing (SQLite reopen + real process kill
tests prove original run IDs and attempt costs survive); (2) unconditional
`evaluation` JSON replacement → compare-and-swap previous receipt hash
(two-connection test proves four unique arms/four executions and stale-writer
rejection); (3) `suggest` always preferred the same parallelism candidate →
scope completed-trial memory to baseline + frozen protocol and try the next
supported knob; (4) `score` demanded `accepted === protocol.tasks.length` →
compare exact root specs, authenticate all accepted child evidence, require all
actual terminal-PASS tasks complete (arms may have different child counts);
(5) `Scheduler.start` replay locale-sorted while SQLite binary-ordered → use the
same deterministic ID comparison (mixed-case replay test); (6) `evolve` ran one
disposable suggestion → `maxCycles`/stop reasons/authenticated auto-promotion/
pending-admitted receipt reuse; (7) RSI snapshots exited 0 on failed suites and
followed symlinks → return failure after preserving the row, count stores once
without following symlinks. Architecture boundaries: the shared mechanism has no
domain rules; a model response does not accept a task; `tasks` + `spawn_edges`
remain authoritative; no provider call for completed arms; unknown interrupted
cost never becomes zero; promotion rechecks persisted summaries, accepted
artifacts, contract/protocol hashes, lineage and receipt consumption. Focused
suite: `node --experimental-strip-types --test tests/foundry/evolution.test.ts
tests/foundry/evolution-cli.test.ts tests/foundry/rsi-snapshot.test.ts`.

### R&D episodes and outcome graphs (source: RND_EPISODES.md)

A completed supervised objective emits one immutable `future-code-rnd-episode`
and one immutable `future-code-rnd-outcome-graph`, bound by the completion
attestation with both hashes. The episode covers the whole objective lineage
(every admitted revision/run, task signatures and verified outcomes, attempt
duration/context/failure fingerprints/token-cost when known, hashed agent/model
and provider-pool identities, remote experiment status, evidence strengths,
recovery decisions). Privacy-minimized: task semantics use the normalized
`taskExperienceSignature`; local task IDs, agent names, model identifiers,
recovery details, job template names and scheduler job IDs are hashed; raw
request/response artifacts stay in the local durable journal — this is data
minimization, not formal anonymization (content hashes can be sensitive for
low-entropy inputs). Policy-learning row per revision:
`stateHash -> action(REPLAN | COMPLETE) -> nextStateHash` with actionHash,
measured resource vector and run outcome; no scalar reward is invented.
Outcome graph is content-addressed/immutable:
`objective -> revision -> run -> task -> attempt [-> evidence | -> provider |
-> external job]`, `run -> recovery -> replacement run`, `revision -> next
revision`, `task -> dependency task`. Inspect: `node --experimental-strip-types
src/harness/foundry/swarm/cli.ts episode --root .future-code/rnd --objective
OBJECTIVE_ID` (returns episode + `graphHash`); bounded graph inspection via
`receipt --hash GRAPH_HASH`. Episode rows are append-only: SQLite triggers
reject mutation/deletion; artifact hash verification detects on-disk tampering.

### Evidence-grounded reflection (source: RND_REFLECTION.md)

Before a failed objective is replanned, the host derives a structured,
content-addressed reflection from authoritative execution state. Measured
fields: verified vs admitted tasks; total/failed/deferred/repeated attempts;
repeated failure fingerprints; model request count, bytes, tokens and UNKNOWN
outcomes; wall clock and known cost; verified progress per attempt/request/
hour; context pressure vs the admitted recipe; unresolved remote jobs and open
evidence conflicts; recovery/replan count vs the previous run. Deterministic
shortcoming detectors: `repeated_failure_loop`, `provider_outcome_uncertainty`,
`external_effect_uncertainty`, `evidence_conflict`, `context_pressure`,
`low_verified_yield`, `low_request_productivity`, `attempt_overhead`,
`recovery_churn`, `replan_without_verified_gain` — each with measured evidence
and a generic improvement directive, no raw objective/prompt/response/error
text. Recovery planning receives the reflection; the external recovery model
must name the measured finding codes its replacement plan addresses and the
host rejects invented codes. Explicit productivity: `verified tasks / attempts`,
`/ model requests`, `/ wall-clock hour`, `known cost / verified task`; unknown
data stays `null`, never becomes zero. Inspect: `... cli.ts reflection --root
.future-code/rnd --objective OBJECTIVE_ID`; table is append-only; restarted
recovery reuses the reflection captured when that recovery attempt began.

### Sovereign kernel authority boundaries (source: SOVEREIGN_KERNEL.md)

Three planes: Cognitive (model proposes plan/tool call/child task/hypothesis/
recovery, but cannot set PASS, raise a budget, bypass scopes or replace a
verifier); Sovereign kernel (validates contracts, schedules, admits/rejects/
defers proposals, enforces leases and reconciles effects, but cannot convert
model confidence or observational statistics into truth); Evidence (preserves,
versions, records conflicts and independent judgments, but cannot erase earlier
observations). Proposal boundary in `proposals.ts`: `Proposal<T>`,
`submitProposal`, `decideProposal`, `requireAdmission`; the host supplies source
identity/run/task/fence/frozen contract/recipe bindings; payload is canonically
copied and hashed — a proposal is data, never an execution capability.
`RESPONSE`: every decoded/replayed Swarm model message enters the proposal
ledger; `TOOL_CALL`: host validates advertised schema, profile capability,
paths and protected paths before invoking; `SPAWN`: that gate + atomic DAG
admission + child scope/limits; `CLAIM`/`CONFLICT`: hypotheses only, no truth
authority; `RECOVERY`: owner/graph/scope/novelty/finding checks before a
replacement run; `PLAN`: host adapters may propose complete initial DAGs.
`kernel_proposals` / `kernel_admissions` are append-only with ADMIT/REJECT/
DEFER; a prior ADMIT is revalidated on reuse; neither a receipt nor a
reconstructed envelope authorizes modified payload bytes. SQLite/file access is
not a security sandbox against a hostile administrator. New tables/triggers are
additive; opening an old store installs new tables without rewriting history.
Verification: `tests/foundry/sovereignty.test.ts`.

### Autonomous-execution continuation fixes (source: autonomous-decisions-20261112.zh.md)

Baseline bd410dbbf0f4db1286956580822ce3501db9ba64. When a user authorized a
push and asked to continue pulling/rebuilding/syncing, the executor completes
the current push first then continues the original sync flow — the two
compatible jobs are never re-listed as a choice. Fixes verified by
`scripts/reproduce-routine-handoff.mjs` (path to a baseline checkout optional),
6 scenarios all moved SKIP/BLOCKED/FOREIGN_ROOT → CONTINUE (push instruction
establishes an autonomous-execution goal; subtask completion cannot end an
overall goal with unfinished milestones; "Say go for both" is not an external
blocker; a new explicit loop supersedes the old `test arg / REVIEW` goal;
continuous loops across completed rounds; per-session isolation so a foreign
session's delayed result cannot replace the monitoring goal). No model calls,
no real remote pushes; 121 focused tests pass; machine-readable protocol,
source SHA-256 and before/after results in
`validation/autonomous-decisions-20261112.json`. Full regressions: Foundry
879/879, Swarm 557/557, Commands 225/225; one flaky two-second probe timeout
filed with logs (21 cases run alone, 536 at concurrency 2 — no cases deleted or
assertions weakened). No quantified claim about real-model long-term compliance;
a native build was not produced (environment lacked Bun; `bash build.sh` exit 2).

### RSI context and overflow repair (source: autonomy-rsi-context-20261112.zh.md)

Baseline main 763e9bb0bd8d3b149e5782f3853eae073501521a, verified source
3acfbc0a04821e2c3c710ddaea0d3a249036ae5f. Repairs: (1) self-improvement now
continues from a build/test/merge-record-authenticated local trunk instead of
always forking from remote main (rejects unknown commits, dirty workspaces,
wrong repos, diverged history); (2) overflow checked against the actual request
size after tool-parameter JSON re-encoding (escaped chars inflate request
length), keeping full tool calls/results when compressing; (3) a server-side
context-limit on the active main goal triggers one ordinary-compression attempt;
on failure the specific reason is retained; (4) premature termination messages
distinguish context/media/hooks/caller-turn-limit/interruption. RSI consumes
bounded project feedback from the foreground (hashed project identity, event
kind, optional count — no raw objective/error/tool output/transcript); the
background analyzer reads at most the latest 12 feedback entries; candidate
changes must still build in an independent fresh worktree and pass offline
acceptance; model completion declarations count as "enters review", not project
success. Local continuous improvement caps at 128 un-pushed validated commits;
beyond, automatic expansion stops but candidates are kept. Settings example:

```json
{
  "selfImprove": {
    "enabled": true,
    "intervalMinutes": 45,
    "autoMerge": true,
    "autoPush": false,
    "maxConcurrentCycles": 1
  }
}
```

Defaults remain `enabled=false`, `autoMerge=false`, `autoPush=false`. The
binary running a session is not replaced mid-task; source improvement
accumulation is not model weight self-training. Context and recovery
boundaries: stable history prefix preserved; preview-for-evidence-reference
must not inflate serialization; old recorded model replies replay only on
exact persistent request-summary match; repair preserves the original goal,
tool evidence and cumulative budgets (no "new task" reset); feedback reads
reject symlinks/pipes and are bounded. Five offline gates run on GitHub
Actions: `node scripts/test-correctness.mjs`, `test-resilience.mjs`,
`test-foundry.mjs`, `test-swarm.mjs`, `test-commands.mjs`; Foundry and Swarm
suites overlap so case counts must not be summed. Full results in
`validation/autonomy-rsi-context-20261112.json`.

## Falsified Hypotheses

### "Automatic RSI equals open-ended recursive intelligence improvement" (source: RSI_LOOP.md, RSI_REVIEW_20261107.md)
- The loop optimizes validated execution knobs with bounded cycles; nothing in
  it proposes arbitrary runtime changes, rebuilds them in isolated worktrees or
  learns a reasoning policy.
- Falsified by: the review's remaining-work list — general code evolution,
  legacy harness adaptation, held-out generalization evidence, campaign budgets
  and calibrated rollback are explicitly not implemented; `stopReason:
  no-evidence-backed-change` is a normal outcome.
- Lesson: claim only measured recipe optimization; separate lifecycle
  correctness from any generalization or productivity claim.

### "Unattended restarted evaluation can reuse the same run IDs" (source: RSI_REVIEW_20261107.md)
- A crash between arms previously lost the experiment binding and re-spent on a
  new random run.
- Falsified by: arm IDs frozen before execution plus `evaluation-resume`; the
  SQLite-reopen/process-kill test proves original run IDs and attempt costs
  survive, and compare-and-swap rejects a stale concurrent writer.
- Lesson: persist bindings before execution and reload under compare-and-swap
  before writing receipts.

### "A unified `make test` would fix a broken sweep" (source: RSI_LOOP.md)
- The repo already has 8 launchers and 5 CI workflows gating every lane; the
  gap was one local sweep spelled wrong (`bun test tests/` against Node-only
  tests).
- Falsified by: the 2026-11-06 decision rejecting a meta-runner as duplicate CI
  and added maintenance cost; the adopted fix was a measured ledger plus lane
  discipline.
- Lesson: run the lanes a change can affect; don't add runners that duplicate
  the CI contract.

### "Model reflection and self-reports are ground truth for restart decisions" (source: RND_REFLECTION.md, RND_EPISODES.md, SOVEREIGN_KERNEL.md)
- Neither persuasive postmortems nor model confidence may decide acceptance or
  recovery.
- Falsified by: reflections derived deterministically from execution state with
  invented finding codes rejected; episodes store hashed transitions with no
  scalar reward invented; the sovereign kernel cannot convert confidence or
  observational statistics into truth.
- Lesson: acceptance and recovery evidence must come from host-measured state;
  treat LLM self-reports as proposals, never as verification.

### "A committed RSI improvement is a deployed improvement" (source: RSI_LOOP.md, autonomy-rsi-context-20261112.zh.md)
- The machine's installed binary was stale while the source carried newer
  commits; a native build may also be missing entirely.
- Falsified by: the deploy-drift note (`~/.local/bin/future-code-bin` stale to
  nonexistent) and the 2026-11-12 record where `bash build.sh` exited 2 without
  Bun, so no native binary was produced.
- Lesson: verify the installed revision when deployment is in scope, and never
  state source regression results as upgraded sessions.

## Pointers

- Source files: RSI_LOOP.md, RSI_REVIEW_20261107.md, RND_CAPABILITY_REVIEW_20261028.md,
  RND_EPISODES.md, RND_REFLECTION.md, SOVEREIGN_KERNEL.md,
  autonomous-decisions-20261112.zh.md, autonomy-rsi-context-20261112.zh.md
- Tests: `tests/foundry/evolution.test.ts`, `evolution-cli.test.ts`,
  `rsi-snapshot.test.ts`, `sovereignty.test.ts`
- Scripts: `scripts/rsi-cycle-snapshot.ts`, `scripts/reproduce-routine-handoff.mjs`,
  `scripts/test-*.mjs` lane launchers
- CLI: `src/harness/foundry/cli.ts evolve|evaluation-resume|suggest`,
  `src/harness/foundry/swarm/cli.ts episode|reflection|receipt`
- Validation records: `validation/autonomous-decisions-20261112.json`,
  `validation/autonomy-rsi-context-20261112.json`
- Related pages: RUNTIME, RESEARCH, RECOVERY, EVIDENCE, OPERATIONS, VERIFICATION
