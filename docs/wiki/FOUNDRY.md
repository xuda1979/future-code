# Foundry

## Scope

The Foundry harness (additive, opt-in, under `src/harness/foundry/`), the Swarm
durable coding-agent execution path on that kernel, cohort coordination for
large research runs, bounded workflow-policy reviews, goal liveness and working
context, and the platform design that framed them. Consolidates:
FOUNDRY.md, SWARM.md, SWARM_RESEARCH.md, COHORT_COORDINATION.md,
WORKFLOW_POLICY.md, GOAL_LIVENESS.md, DESIGN.md.

## Verified Working Patterns

### Durable single-host scheduler over a local SQLite store (source: FOUNDRY.md)
- `node --experimental-strip-types src/harness/foundry/cli.ts init --spec examples/foundry/spec.json` pins the executable + declared `files`, then records a contract and first recipe into `.future-code/foundry/state.sqlite`; `init` refuses to overwrite an initialized harness (use `--root DIR` per project).
- `run --tasks ... --allow-exec`, `status`, `events --after SEQ`, `resume --run ID --allow-exec` continue the same pinned task graph; failed dependencies block descendants, expired attempts retry only within the frozen attempt ceiling.
- SQLite `BEGIN IMMEDIATE` enforces per-run concurrency, dependency readiness, overlapping-write-scope exclusion, and fencing; artifacts are fsynced before metadata can become PASS; leases have fixed deadlines and late completions cannot overwrite the current owner.
- UTF-8 `contextBytes` budgets are enforced exactly (not billed token counts); oversized mandatory context fails explicitly and is never silently truncated.

### Swarm: worktrees + independent verifier + explicit integrate (source: SWARM.md)
- Ops flow: `/swarm-plan` proposes a bounded Task[] → operator reviews → `/swarm run` (leases ready tasks via existing runTasks/Scheduler) → `SwarmDriver` + `HttpBrain` + `SessionJournal` → independent verifier in a fresh worktree with frozen named checks → `integrate` reconstructs all accepted patches in dependency order, rejects conflicts, checks for verifier source mutation, and publishes a new local `swarm/<run>` branch. It NEVER checks out, merges into, resets or pushes the user's branch.
- Tools are `list_files`, bounded `read_file`, scoped literal `search_files`, `write_file`, exact-once-match `edit_file`, `delete_file`, `run_check`, `recall` — no arbitrary model-supplied shell.
- All verification/integration checks must declare `replaySafe: true` (operator assertion); frozen external oracles still decide acceptance and must not be weakened to get a PASS.
- Retry restores the latest patch into a new worktree, continues outstanding tool calls, and reuses a model response durably committed for the same logical step and exact request body; failed checks supply bounded diagnostic receipts to the next repair attempt.
- Credentials enter via named env vars only (`keyEnv`), never in requests/logs/child envs; `keyEnv` is rejected on non-loopback HTTP even with `allowHttp`.
- State: durable SQLite + content-addressed artifacts under a private, out-of-source-control state root (never delete the only evidence copy).

### Bounded dynamic DAG under host authority (source: SWARM.md, WORKFLOW_POLICY.md)
- `spawn_tasks` (dynamicDag.ts) and the workflow-policy role (`expand_task`, `set_task_timeout`, `set_parallelism`) only propose; the host atomically admits within depth/count/scope/context limits (`maxChildrenPerTask: 4, maxDepth: 3, maxSpawnedTasks: 32` in the shipped config example). Agents never get Store authority; `tasks` + `spawn_edges` remain the authoritative execution graph and derived indexes are rebuildable.
- Policy reviews run before scheduler refills, bounded by `minIntervalMs`, `maxReviews`, `maxOperations`; a rejection stays in the kernel ledger; request-keyed replay returns the saved receipt without re-spending a model request.

### Cohort coordination caps and bounded findings (source: COHORT_COORDINATION.md)
- Ceilings: 100,000 tasks/contract, 32 profiles, 256 concurrent Foundry attempts per provider pool; per-cohort `maxConcurrent` defers (persisted, no failed-attempt cost) before opening a thread/workspace/model request.
- `publish_finding` ≤ 2048 UTF-8 bytes summary, ≤ 8 owned receipts, `maxFindingsPerTask`; `audience: "shared"` export fires only after the source task passes independent checks and its accepted patch matches the checkpoint at publication, all in one SQLite transaction.
- `read_findings` pages ≤ `limit + 1` rows via `(run, cohort, seq)` / `(run, seq)` indexes; digests capped by `maxDigestBytes` and one quarter of the thread's context envelope; oversized notes become labeled previews with `findingReceipt`.

### Goal liveness and durable blocker semantics (source: GOAL_LIVENESS.md)
- `/goal <objective>` creates a durable execution goal; `/goal --limit N`, `--pause`, `--resume`, `--status` control it; no default 32-turn ceiling; reissuing `/goal <objective>` switches a bounded goal to continuous.
- A model-declared blocker pauses a goal only when the goal file contains a complete report (`Status: blocked`, `Blocker`, `Blocker type` in {hardware, network, provider, credentials, permissions, resources, external_dependency}, `Recovery attempted`, `External action required`); a stale blocker cannot immediately park resumed work.
- The whole human instructions `continue` / `resume` / `keep going` / `go on` / `继续` / `继续工作` resume a paused durable goal with its existing limit and lifetime counter; repeated instructions do not reset an already-active batch.
- Active interactive goals target a window-scaled working context (80% of the provider working window, floored at 64000 tokens, never above the provider threshold; `FUTURE_CODE_WORKING_CONTEXT_TOKENS` 16000–1000000 pins an explicit target); tool result batches default to a 32000-char aggregate budget (`FUTURE_CODE_TOOL_RESULT_BUDGET_CHARS` 8000–1000000); storage saves full oversized outputs before preview+file-reference offload, never making a summarization-model request.

### Self-* harness loop and scribe (source: DESIGN.md, FOUNDRY.md)
- `future-code harness build|run|monitor|improve|log|scribe`; the loop is plan → write → run → monitor → improve; `selfapply` converged the repo's ~200s test suite in one invocation.
- Scribe scaffolds are deterministic (derived from exports, no LLM/network), validate in an isolated copy through the real test runner before any file enters the project, quarantine failures with retained output, stay inside `config.scribeRoot`, skip type-only modules (no `true === true` tautologies), and audit every decision in `manifest.scribeLog`.

### v4.4 durable-substrate protocol (source: Future_Code_v4_4 spec M0/M1)
- Optional modules under `src/harness/foundry/swarm/v44/`. They are additive and
  do not replace `tasks`+`spawn_edges` authority or the acceptance path.
- **Branded wire (erratum A):** `wire.ts` decodes `Counter` to a branded `bigint`
  (never a string) so `"9" < "10"` cannot run lexicographically; all comparisons
  go through `compareCounter`. Digests are tagged `sha256:`, git oids are
  format-checked, and extraneous fields are rejected at the boundary.
- **Group-commit writer (erratum C):** `writer.ts` drains ≤16 ready items into ONE
  `BEGIN IMMEDIATE` with one `SAVEPOINT` per item; expected conflicts (stale
  fence, revoked grant, duplicate slot) roll back to their own savepoint and the
  writer asserts the outer transaction is still open, while any storage fault
  aborts the whole batch with zero acks/outbox sends. Snapshots materialize rows
  and close immediately (no live read cursor); schema forbids `ON CONFLICT ROLLBACK`.
- **Fence authority (erratum B):** `fences.ts` separates Controller Mutation
  Fences (`ownerGeneration`+`leaseGeneration`, CAS per project/store via a
  `FenceAuthorityPort`; the file-backed reference is crash-persistent) from Job
  Execution Leases (`executionGeneration` minted at admission): a controller
  owner bump never rejects a healthy job's checkpoint/artifact writes.
- **Gap-safe wakes (erratum D):** `wakes.ts` fires on `committedSeq > afterSeq`
  (never `afterSeq+1`), uses an O(1) `subject_high_water` updated in the same
  transaction, and consumes an `any`-wake exactly once via a fenced CAS.
- **Repeat suppression (erratum E):** `attempts.ts` keeps a 4-entry attributable
  attempt window; the decisive-evidence cursor advances only on strictly improved
  structured progress, a resolved error family, or a bounded probe. Two identical
  normalized failures, an A-B-A edit oscillation, or three unproductive decisions
  suppress the rerun; a slow healthy job before its measurement deadline never does.
- **Restartable brain (M0/M1 addendum):** `snapshot.ts` defines a read-only
  `SnapshotPort` + `StoreSnapshotPort` that materialises a `BrainSnapshot`
  (committed journal cursor, pinned next check, 4-attempt window, job handles,
  receipts) from committed rows without mutating anything. `brainRunner.ts` is a
  restartable `BrainRunner` whose pure `BrainRunner.decide(snapshot, inputs)`
  renders a canonical prompt and selects a typed v4.4 `Decision` bound to the
  snapshot cursor+fence and to the recorded model reply, clock inputs and policy
  version; all brain-local memory is disposable and `replayDecision` reproduces
  a recorded step exactly (M0 replay gate).
- **Kernel authority (addendum):** `storeOwner.ts` `StoreOwner` keeps scheduler
  state, budget and an effect outbox in the kernel. `begin()` validates a
  proposal against the live committed cursor, the durable task lease, the granted
  capability scopes and remaining budget inside one `BEGIN IMMEDIATE`; it commits
  the intent before any dispatch. The same logical effect key re-admits under the
  same admission id (intent) or yields `reconcile` for an ambiguous (dispatched)
  send; `commit`/`reconcile` record accepted evidence so one effect admits
  exactly once and a crashed brain never double-dispatches or loses a receipt.
  Gates: `tests/foundry/v44-brain-replay.test.ts` (M0) and
  `tests/foundry/v44-brain-crash.test.ts` (M1, real on-disk Store transactions).
- **Companion model:** `future_code_v4_4_model.py` mirrors `calibration.ts`
  (redirect threshold `(F+g)/(B+F)`, pilot `n>=15` pruning, §11.1 band gates) and
  runs with `--repo`/`--calibration-data` on Python 3.10+.
- Gate: `.github/workflows/core-offline-ci.yml` runs the v4.4 unit suites plus
  `scripts/bench-warm-dispatch-latency.mjs` (≥500 matched observations, p50/p95).
  The shadow selector journals `nextCheck.decision.shadow` only behind
  `FUTURE_CODE_V44_SHADOW=1`; the fast lane is never mutated.

## Falsified Hypotheses

### "No model ever participates in control decisions" (source: WORKFLOW_POLICY.md)
- The claim that models never participated in Future-Code control decisions was incorrect: workers could already call `spawn_tasks`, and `swarm/recovery.ts` + `swarm/supervisor.ts` already admitted external-model recovery plans.
- Falsified by: review of the pre-existing `dynamicDag.ts` and recovery/supervisor code paths documented in WORKFLOW_POLICY.md §"What was already present".
- Lesson: check existing mechanisms before claiming a new capability; the addition was a bounded in-run policy review, not the first model role.

### "Replay/parallelism/context trimming each guarantee large productivity gains" (source: SWARM_RESEARCH.md, FOUNDRY.md)
- H1–H5 in SWARM_RESEARCH.md are correctness/availability hypotheses verified by deterministic tests (no extra provider call on replay; trimming preserves recent exchanges; one-vs-four worker fixture only for compatible independent work; independent integration catches conflicting-patch false success; bounded inference survives restart) — none is evidence of live coding quality or tokenizer/dollar savings.
- Falsified by: the controlled benchmark is explicitly "not a realistic coding benchmark"; missing provider measurement stays `null`, unknown token usage never becomes zero; a demo with fixed waits cannot justify time-improvement claims.
- Lesson: separate lifecycle-correctness tests from real-project canary evaluation; report accepted integrated changes per wall time and per measured cost, never agent count alone.

### "A Git worktree is an OS sandbox" (source: SWARM.md)
- A worktree backend is for trusted repositories and trusted check commands only.
- Falsified by: the documented trust boundary — model edits are scope-checked, symlinks rejected, env allowlisted, POSIX groups terminated, but hostile native code and same-UID credentials are not contained; uncommitted project changes are not silently copied.
- Lesson: use a hardened container/VM backend before running untrusted projects; `HandsBackend` is an identity-checked host injection point.

### "More agents / wider read scopes always help" (source: COHORT_COORDINATION.md, SWARM.md)
- Agent count does not establish improved research productivity; static cohort caps do not guarantee weighted fairness; declaring the whole `src` tree read-only deliberately serializes it against every writer under `src`.
- Falsified by: cohort docs require paired runs with equal objectives, checks and spend budgets; separate worktrees do not justify ignoring declared interface conflicts — use dependency paths for shared schemas.
- Lesson: measure queue latency, provider rate limits, encoded bytes, verified tasks per request; narrow read scopes by default.

## Pointers

- Source files: FOUNDRY.md, SWARM.md, SWARM_RESEARCH.md, COHORT_COORDINATION.md, WORKFLOW_POLICY.md, GOAL_LIVENESS.md, DESIGN.md
- Related pages: SCHEDULING, VERIFICATION, RECOVERY, RUNTIME, MEMORY_CONTEXT
- Canonical code: `src/harness/foundry/` (cli.ts, swarm/, dynamicDag.ts, supervisor.ts, recovery.ts); tests `tests/foundry/*`; fixtures `examples/foundry/`, `examples/swarm/`.
