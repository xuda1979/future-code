# Recovery

## Scope

Durable diagnostics and early trajectory pruning, external API admission and
provider recovery, model endpoint configuration, bounded model-response repair,
the task-loop scope defect that kept finished work running, direct unattended
execution, supervised resumable R&D on the Swarm, and resuming authorized work
from the best existing artifact. Consolidates: DURABLE_DIAGNOSTICS.md,
PROVIDER_RECOVERY.md, MODEL_ENDPOINTS.md, MODEL_RESPONSE_REPAIR.md,
task-loop-root-cause-20261117.md, DIRECT_UNATTENDED_EXECUTION.md,
RESILIENT_RND.md, resume-useful-work-20261118.md.

## Verified Working Patterns

### Bounded host failure memory with optional early pruning (source: DURABLE_DIAGNOSTICS.md)
- Three bounded tiers: provider context (≤4 failure descriptors, only in the single retirement notice), thread checkpoint (≤8 descriptors in the lease-fenced session store, survives restart), cold evidence (immutable thread-owned regression-fixture receipts in the artifact store). Fixtures are `OBSERVATION_NOT_ACCEPTANCE` — reproducible diagnosis inputs, never executable generated tests or acceptance authority.
- Early exit is opt-in per deterministic named check: `{"checks":{"typecheck":{"argv":["node","scripts/typecheck.mjs"],"replaySafe":true,"maxUnchangedFailures":3}}}`; limit must be integer 2..16; `replaySafe` alone does not imply determinism; omit for network probes, time-dependent tests and flaky experiments.
- Pruning needs the same admitted invocation, exact nonzero result, canonical patch, verifier feedback, completed-job and verified-child receipts; a check that changes the patch is ineligible. One `trajectory.pruned` event is saved, the failed trajectory ends with `STAGNANT_DIAGNOSTIC`, recovery gets a bounded same-objective digest (≤1 descriptor per failed task, ≤8 KiB aggregate).
- Verification: `node --experimental-strip-types --test tests/foundry/diagnostic-memory.test.ts`; the scripted unchanged-failure test goes 20→2 model requests and 20→2 check executions with a limit of 2 — an offline regression fixture, not a productivity claim.

### Provider unavailability is a durable wait (source: PROVIDER_RECOVERY.md)
- Admission states Healthy → Open → Half open; routes share state through the hashed `quotaPool`; a route in cooldown is skipped so a configured healthy fallback responds. Providers, checks and credentials are never selected automatically beyond configured routes.
- Backoff: 1, 2, 4, 8, 16, 32, then 60 seconds per consecutive failed recovery round; HTTP `Retry-After` accepts numeric seconds and HTTP dates, longer valid advice wins, host ceiling 24 hours; missing/invalid/negative values use local backoff.
- A malformed recovery tool reply gets at most two correction requests per route; three invalid replies exhaust that route. `FUTURE_CODE_UNATTENDED_RETRY=0` restores bounded retries; terminal QueryEngine retries with jitter capped at 60 seconds and reset advice capped at six hours.
- Observe: `/swarm status` exposes `coolingPools`, `nextRetryAt`, up to 20 circuit details with `circuitsTruncated`. Verify: `tests/foundry/provider-recovery.test.ts`, `tests/foundry/recovery-planning.test.ts`, `bun test --preload ./tests/api/retry-isolation.ts ./tests/api/retry-resilience.test.ts`.

### Model endpoints are configuration, not source edits (source: MODEL_ENDPOINTS.md)
- `/model add My-Model https://provider.example/v1` opens a masked key prompt and makes no network request; `/model My-Model` checks before switching; `--protocol anthropic` for Messages-compatible endpoints; `--api-key-env MODEL_API_KEY` reads an already-exported variable (never a literal key in arguments).
- Headless: `future-code --model-endpoint add|list` bypasses old credential-file loading, persistent-session setup and proxy startup. Profiles live under `FUTURE_CONFIG_DIR/model-endpoints` (SHA-256 ID filenames, keys mode `0600`, dir `0700`, atomic fsynced renames, reads capped at 16 KiB).
- Validation: ten-second overall deadline, zero SDK retries, one output token, thinking disabled; success cached by model/provider/endpoint/credential identity; replacing a URL/key invalidates the check. Proxy stream limits: `HUANXIN_GLM52_UPSTREAM_TIMEOUT` (60 s default), `HUANXIN_PROXY_STREAM_IDLE_SECONDS`, `HUANXIN_PROXY_STREAM_MAX_SECONDS` (1,800 s default).
- Reproduce local configuration timing: `BUN_BIN=/path/to/bun node scripts/bench-model-config.mjs 20`. One recorded Linux x64 run (Node 24.22.1, Bun 1.4.4): 20/20 profiles saved/read, zero API requests, 55.13 ms median / 112.68 ms p95 — local component timings, no speedup ratio claimed.

### Bounded model-response grammar repair (source: MODEL_RESPONSE_REPAIR.md)
- Repairable: incomplete JSON argument strings, invalid argument shapes, duplicate/invalid tool IDs, >32 calls, tool stop without calls, empty final text. The strict decoder still rejects these; the adapter keeps the original response + supplied usage in the journal and the worker offers a short host-authored notice (fixed error code, reason, owned raw-response receipt) to resubmit the complete corrected group.
- A rejected reply consumes a model turn but no tool calls; after three consecutive rejections `MODEL_RESPONSE_REPAIR_EXHAUSTED` ends the trajectory. A valid message clears the streak. With fallback routes, a valid response wins over a grammar rejection; if none succeeds one rejection is made replayable. Truncated output, refusals, invalid usage/outer envelopes, oversized bodies and transport failures are outside grammar repair.
- Offline fault-injection comparison (validation/response-repair-20261015.json): malformed tool argument 0/10 → 10/10, blank final response 0/10 → 10/10, repeated malformed 0/10 → 0/10 (stops after three rejections). Reproduce with `git worktree add --detach /tmp/future-code-repair-baseline da22d21` then `node --experimental-strip-types scripts/bench-response-repair.mjs --runtime-root /tmp/future-code-repair-baseline --repetitions 5`.

### Section-scoped goal-milestone parsing (source: task-loop-root-cause-20261117.md)
- Root cause: `parseMilestoneLedger()` treated every Markdown checkbox as required, so an optional future-work note became mandatory continuation after a task was finished. Fix: the ledger parser follows section scope — explicit optional/non-goal/out-of-scope sections outside the required ledger create no required milestones; required Milestones/Acceptance sections and descendants stay required; unsectioned legacy reports, "Next steps", bare "Backlog" and Chinese equivalents keep required checkboxes.
- Comparator baseline `169a1691...` (first published commit of PR #112); the negative control (required README update left undone) fails in both arms and stays ACTIVE. Fixed host reaches REVIEW with 0 unnecessary continuations across 10/10 PASS trials vs 32 in each baseline trial.
- Reproduce: `node --experimental-strip-types scripts/bench-task-completion.mjs ../future-code-pr112-before /tmp/task-completion-scope.json 5 32`; regressions in `tests/correctness/goal-milestone-scope.test.ts`.

### Unattended execution and the Git delivery policy (source: DIRECT_UNATTENDED_EXECUTION.md)
- Default execution is unattended: default 120 s per model request and 240 s cumulative model-stream time per foreground query; thinking/retry heartbeats cannot extend it. Child shells default to `GIT_TERMINAL_PROMPT=0` and empty `GIT_ASKPASS`; configured noninteractive credential helpers remain available.
- Delivery phase detection needs an explicit delivery hint in the latest trusted human request; tool output, child messages and host reminders cannot supply intent. Missing/duplicate/failed/interrupted/backgrounded/ambiguous batch receipts release the policy; a test/experiment command also releases it.
- `FUTURE_CODE_INTERACTIVE_PROMPTS=1` restores legacy interactive dialogs, but an active goal's trusted interaction preference is still required. A default `/goal` has no lifetime total-token ceiling and no default continuation-count ceiling (native provider context windows still apply).
- Verify: `node --experimental-strip-types --test --test-concurrency=1 tests/correctness/direct-execution.test.ts tests/correctness/git-delivery-policy.test.ts tests/correctness/goal-decision-flow.test.ts` plus real local stage/commit/push with one preserved pre-commit hook.

### Durable recovery semantics for Swarm R&D (source: RESILIENT_RND.md)
- An objective stays open until all required tasks and the final integration gate pass; transient provider failures and job waits are durable continuations, not failed attempts. Terminal failures trigger durable replanning by the configured `supervision.recoveryAgent` (default `defaultAgent`) unless `maxReplans: 0`; omitted objective ceilings default to 64× per-run request and request-byte budgets, charged at reservation time against both run and objective ledger.
- Scientific tasks in the initial plan are immutable acceptance anchors: recovery preserves task IDs, inputs, `research` templates, exact `knowledge` versions, acceptance criteria and named checks; a replacement plan needs a new normalized execution-strategy signature (task-ID/ordering rewrites alone are inadmissible). `objective.integrationFailure` retains the original reason and timestamp even while paused.
- Only an independently verified completion writes a content-addressed attestation binding goal, pinned config, current plan, full recovery lineage, evidence gate result and integration receipt — provider text, a self-report or a session ending never can. `objective.evidenceGate.scientificBlocker` exposes the first scientific acceptance failure.
- External jobs: `ensure(key)` first, then only `inspect`; `maxJobs` per-run, optional `maxObjectiveJobs` cumulative across replans; unknown outcomes keep their capacity reservation; a terminal reply blocks replacement planning to avoid duplicating expensive remote work. `PASS` is never accepted from a worker — the coordinator reconstructs the patch locally and reruns the pinned independent verifier.

### One bounded work-state record for long tasks (source: resume-useful-work-20261118.md)
- Keep `work-state.json` beside `goal.md`: ≤16 KiB, exact root/revision binding, known fields, optional `baseline`/`activeJob`/`metric`/`attempts` (≤4 attempts retained). It is advisory recorded context — not a verified checkpoint, health check, execution grant or acceptance receipt.
- A real external-blocker report requires `Failure receipt: <tool-use-id>` matching an actual paired failed tool result of the current objective generation; objective/revision/steering changes retire old failure evidence. Repeated unchanged model refusal eventually produces `model_contract_failure` with the objective still `ACTIVE`.
- Reproducible evidence at baseline `55e0bc6e...`: 72 frozen behavioral contracts 39 pass/33 fail before → 72 pass/0 fail after; third replay decision `BLOCKED`/`PAUSED` → `RECOVER`/`ACTIVE`. Reproduce: `node scripts/bench-goal-regressions.mjs BASELINE experiments/goal-resume-20261118/regressions.json` and `node scripts/bench-goal-resume.mjs BASELINE experiments/goal-resume-20261118/results.json`.

## Falsified Hypotheses

### "Every Markdown checkbox in a goal report is required work" (source: task-loop-root-cause-20261117.md)
- The host could turn an optional future-work note into mandatory work after the requested task was already finished, expanding a small task into unrelated research or redesign.
- Falsified by: `bench-task-completion.mjs` 40-trial comparison (10 trials per arm alternating order) at baseline `169a1691...` — 32 unnecessary continuations per trial before, 0 and REVIEW after.
- Lesson: parser behavior must follow section scope; keep explicit optional sections out of the required ledger and keep the independent-acceptance boundary (`REVIEW` is a report awaiting acceptance, never a fabricated verified success).

### "A model's completion report or planner decision can establish objective completion" (source: RESILIENT_RND.md)
- Completion is host-owned: the supervisor applies an independent gate after task PASS and again after final integration, revalidating evidence, contradictions, obligations and integration receipts.
- Falsified by: the design and tests bound the attestation to content-addressed evidence structures; provider text, self-reports, session endings and planner decisions never create it.
- Lesson: external LLMs are replaceable workers; persistence, budgets, effect reconciliation, verification, recovery and the final acceptance decision stay in the control plane.

### "PASS from a remote worker's own check is trustworthy" (source: RESILIENT_RND.md)
- A worker endpoint reports `run_check` results from its trusted template, and a worker could be compromised or its environment differ.
- Falsified by: the coordinator reconstructs the candidate patch locally and reruns the pinned independent verifier before task acceptance; workers are disposable execution accelerators with bounded `maxConcurrent` capacity, never acceptance authority.
- Lesson: keep verification hermetic; remote execution is a wall-time accelerator, only valid where the DAG exposes parallel work, and never makes a serial external LLM request faster.

### "Retrying with a new objective ID resumes the same work" (source: RESILIENT_RND.md)
- Repeatedly calling `run` or inventing a new objective ID looks like a retry but creates different work and budgets; the saved plan, goal and configuration must match on resume.
- Falsified by: supervisor lease fencing (a short supervisor lease prevents two owners; worker leases fence late results) and the objective-wide ledger — every request is charged against run and objective at reservation, so a replacement run cannot reset lifetime spend.
- Lesson: resume with the SAME root and objective ID; durability comes from one immutable plan/run lineage, not from re-spawning attempts.

## Pointers

- Source tests: `tests/foundry/diagnostic-memory.test.ts`, `tests/foundry/provider-recovery.test.ts`, `tests/foundry/recovery-planning.test.ts`, `tests/foundry/response-repair.test.ts`, `tests/correctness/goal-milestone-scope.test.ts`, `tests/correctness/direct-execution.test.ts`, `tests/correctness/git-delivery-policy.test.ts`, `tests/correctness/goal-decision-flow.test.ts`, `tests/api/retry-resilience.test.ts`.
- Bench/repro scripts: `scripts/bench-response-repair.mjs`, `scripts/bench-task-completion.mjs`, `scripts/bench-direct-execution.mjs`, `scripts/bench-model-config.mjs`, `scripts/bench-goal-regressions.mjs`, `scripts/bench-goal-resume.mjs`, `scripts/research-job-agent.py`.
- Validation records: `validation/response-repair-20261015.json`, `validation/task-completion-scope-20261117.json`, `validation/task-completion-validation-20261117.json`, `validation/direct-execution-measurements-20261116.json`, `validation/direct-execution-validation-20261116.json`, `experiments/goal-resume-20261118/regressions.json`.
- Related pages: FOUNDRY, SCHEDULING, EVIDENCE, OPERATIONS, VERIFICATION.
