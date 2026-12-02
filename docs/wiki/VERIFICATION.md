# Verification

## Scope

Evidence-first decision policy, the verification pipeline and completion
boundary, real-project productivity evaluation, chip-verification adapter
evidence contracts, and evaluator-guided program discovery over a finite
candidate space. Consolidates: EVIDENCE_FIRST_DECISIONS.md,
VERIFICATION_PIPELINE.md, VERIFIED_COMPLETION.md, CHIP_VERIFICATION.md,
REAL_PROJECT_EVALUATION.md, evaluator-guided-discovery.md.

## Verified Working Patterns

### Decision policy gates job admission transactionally (source: EVIDENCE_FIRST_DECISIONS.md)
- Decision evaluation relies on measurements, not opinions: `decisionPolicy` JSON `{"maxUnmeasuredWriteTurns":4,"measurementChecks":["small_evaluation"]}`; a job may require `{"experiment":{"preflightChecks":["small_evaluation"]}}`.
- A source-changing turn counts once toward `maxUnmeasuredWriteTurns`; overdue review surfaces as a `MEASUREMENT` card plus a bounded decision-review injection — there is no separate reviewer request.
- Gated jobs transactionally require the preflight PASS computed against the current source and evidence; a stale preflight (source, verifier, job or child evidence changed) is no longer valid; resumed jobs preserve `ensure`/`inspect` and their immutable input.
- `job.intent` is an append-only preflight receipt; `agent_decision_reviews` stays a bounded health projection; `measurement_overdue` appears in the R&D reflection.
- Validation: `node --experimental-strip-types --test tests/foundry/decision-policy.test.ts` plus test-correctness/resilience/foundry/swarm/commands suites. Focused comparison: without policy 3 jobs launch before a measurement/4 overall; with it 0 before/1 overall (3 scripted requests on both arms); a healthy one-edit still finishes in 2 requests on both arms. The terminal `/goal` path gets reasoning guidance only — no named checks, no job admission.

### Verification pipeline parallel batches with `parallelSafe` (source: VERIFICATION_PIPELINE.md)
- Config `{"verification":{"parallelism":4}}`; every check must declare `parallelSafe: true` (a stronger claim than `replaySafe`); parallelism is an int 1–8, default 1; private worktrees are NOT OS security sandboxes; cap = prep+exec+cleanup; 4 task verifiers × width 4 = 16 workers max.
- Only adjacent eligibility-overlapping checks are batched (`types,unit` share files, `build` waits); each check starts from a temp commit of the assembled tree.
- Changed tracked source, nonzero exit, timeout or host error yields no PASS; a check without an outcome gets status `code: null`. After a failure, integration stops admitting queued checks and publishes no receipt or branch.
- Bench (Node 24.19.0, alternating baseline/candidate/candidate/baseline, 10 samples): single check 258.45→230.94ms (2 checks both); four fast checks 444.09→321.30ms (8 both); eight checks with 250ms simulated waits 4,839.99→1,612.55ms (16 both, ~3.00× ratio). All 60 trials passed; 2 scripted requests each.
- Regression counts (suites overlap, do not sum): correctness 62 Node + 15/7 Python; resilience 158 Node + 7 Python; Foundry 439; Swarm 164; commands 99. Validation: tests/foundry/verification-batching.test.ts, `scripts/bench-verification-batching.mjs --mode serial|parallel`, validation/verification-batching-20261012.json.

### Verified-completion boundary runs a full independent verifier (source: VERIFIED_COMPLETION.md)
- `{"completionPolicy":"verified-checks"}` in the pinned profile requires `run_check` plus the named checks; the policy is inert when absent; configuration must precede pinning (editing the spec does not upgrade a pinned session).
- At the `complete` tool boundary the host requires current successful owned receipts for every profile check plus changed source/job/child evidence, then runs a FULL independent task verifier; PASS produces the candidate descriptor with no additional model request.
- Missing/stale/failed/unknown receipts continue the attempt; a durable UNKNOWN probe intent prevents re-probing unchanged material; model claims can never authorize completion; this adds a full verification pass (an operator cost decision); operations/programme/theory authorities keep the ordinary path.
- Tests: `node --experimental-strip-types --test tests/foundry/verified-completion.test.ts`; live measurements in experiments/verified-completion-20261115/.

### Chip-verification adapter evidence contracts (source: CHIP_VERIFICATION.md)
- Adapter `adapters/chip-verification/verify.py`, example `examples/chip-verification/configure.py`; Python >=3.10 + iverilog/vvp (Verilator optional). Good example PASS exits 0; `--negative-control` off-by-one FIFO FAIL exits 1.
- Shared shift-queue scoreboard with 500 pseudorandom cycles, seeds 1/17/101; `--per-seed-build` for baseline comparisons. Prepare step: `{steps, artifacts}` must not depend on `{seed}`; publishes only declared files; consumers read via `{shared}`, write via `{work}`.
- Exit codes 0 PASS / 1 FAIL / 2 UNKNOWN; `--validate-only` available. Evidence formats: `checks-json` (exact booleans + seed, nonnegative integer bins), `junit` (nonempty regression, min tests, skipped UNKNOWN), `uvm` (exactly one `[RNTST]` match, ERROR/FATAL totals), `sby` (exact terminal status, BMC depth must match), `exit-code` (lint evidence only). Coverage merges across ALL seeds; zero-hit bins are explicit holes.
- CLI: `swarm init/run/integrate --allow-exec` over generated swarm.json/tasks.json. Validation: `python3 -m unittest discover -s tests/chip-verification -p 'test_*.py' -v` + tests/foundry/chip-verification.test.ts; `benchmark.py --seeds 12 --repetitions 3`.

### Real-project evaluation separates live from offline replay (source: REAL_PROJECT_EVALUATION.md)
- `scripts/evaluate-real-project.mjs` takes baseline/candidate SwarmSpec files, one frozen Task[] graph, an output root and a repetition count; only the operating recipe may differ — models, prompts, tools, budgets, verifier commands, protection scopes and source input stay identical; a commit hash is `baseRef` against a committed clean project.
- Runs alternate baseline/candidate arms with fresh stores and isolated task worktrees; intermediate trial reports survive process interruption; a fresh root is required per experiment; it never merges or pushes integrated branches.
- Measurements: `verifiedObjectives` (one only after all tasks + final integration), `verifiedTasks` (frozen-graph tasks only; spawned work adds no numerator), `wallClockMs`, `modelRequests` (actual configured API requests; zero in replay), `providerTokens`, `unknownRequests`, `costUsd` (trusted host meter; null for missing live billing), `verifiedTasksPerModelRequest`/`verifiedTasksPerUsd` (null without real requests/positive complete dollar measurement), `artifactManifest` + `reportHash`.
- The external-API adapter has no invoice-backed dollar metering, so live dollar efficiency is unknown; replay has zero paid calls and a zero cost cannot form a dollars-efficiency ratio; recorded/synthetic provider usage cannot establish live token efficiency. `QUALITY_GATE_FAILED` blocks any speedup from faster incorrect work; <3 live repetitions → `INSUFFICIENT_REPETITIONS`; even `OBSERVED_TIME_GAIN` is an observation on one fixed project, not a causal or general comparison.
- Offline demo fixes an actual `inlineReceipt` input-validation defect (revision `aa7f326c0895cdf6782910d0e73645872d724d11`): a frozen independent checker first proves the unmodified input fails, then six trials replay the edit (`scripts/demo-real-project-evaluation.mjs`); result is explicitly `OFFLINE_BOUNDARY_ONLY` with `observedSpeedup: null`, `modelRequests: 0` — use independent representative tasks and a configured external model for a real comparison.
- Research protocol: freeze acceptance + input revisions before examining outcomes; include regressions and expensive failed attempts; report each repetition and missing measurements; expand to held-out projects, remote experiments and full objectives before general productivity claims; recovery plans that change task granularity are evaluated by frozen objective outcomes, not by counting easier subtasks.

### Evaluator-guided program discovery (source: evaluator-guided-discovery.md)
- Searches over project-defined candidate programs via fresh external LLM sessions and independently pinned computational evaluators; general method from arXiv:2610.22367 (evolutionary search); the core accepts opaque JSON candidates, generic correctness checks and computable metrics — search does not exist; runs `node --experimental-strip-types scripts/discovery-search-demo.mjs` (repo runtime only, no install/API key; spec `n*n+n` for 0..100, six trials include two incorrect programs, valid smallest expression is 8 UTF-8 bytes, 4 family/cell alternatives survive).
- Persistent runs: `src/harness/foundry/cli.ts discovery-init|run|status`; `discovery-run` resumes paused or interrupted searches; status shows best complete candidate/report, retained cell references, rejected-trial count, round IDs and infrastructure errors; full records are content-addressed JSON in the state `artifacts` directory; host API exports `initializeDiscovery`, `runDiscovery`, `discoverySnapshot`.
- External LLM: proposer `{"argv":["$RUNTIME","./examples/discovery-search/api-proposer.mjs"],"envAllow":["DISCOVERY_API_URL","DISCOVERY_MODEL","DISCOVERY_API_KEY"]}`; env vars set outside the spec; complete OpenAI-compatible chat-completions endpoint; one fresh two-message request per session; new state directory required after freezing a changed spec or pinned implementation; no provider KV-cache control required; billing stays `null` (command adapter does not meter).
- Evaluator contract: proposer returns `{"families":[{"id","approach"},...]}` on `phase:"ideate"` and `{"candidate", "notes"}` on `propose`; evaluator receives `phase:"evaluate"`, public `task`, `protocolHash`, `candidate`, `candidateHash` and returns `{"schema":1,"protocolHash","candidateHash","checks":[{"id","verdict","detail"}],"metrics","feedback"}`; every frozen check covered exactly once; only all-PASS reports with finite objective and axis metrics enter the archive; complete FAIL/UNKNOWN reports stay as rejection feedback and consume a trial slot; stale hash/missing check/malformed response/changed pin/adapter error blocks the round.
- Bounds: at most 16 families, 256 rounds, 4096 cells per family; `1 + families*rounds` proposer + `families*rounds` evaluator calls with no lost leases; one extra lease per task permits replay after a controller dies; two lost leases exhaust the allowance and block progress; no unchanged automatic retry on ordinary adapter errors. Core task/parent context is never truncated; alternatives are omitted until the encoded capsule fits; archive is reconstructed from authenticated accepted tasks on reopen while readiness/leases remain in `tasks` and `spawn_edges`; axis `boundaries` partition values with boundary-equal values entering the upper cell; empty axis keeps one best candidate per family; both `min` and `max` directions supported.
- A private working directory and the demo VM are not OS sandboxes — projects executing untrusted code need their own isolation; physical devices/remote training keep using reconciled ResearchJobs.

## Falsified Hypotheses

### "A recipe comparison on the current runtime implies a speedup for new runtime revisions" (source: REAL_PROJECT_EVALUATION.md)
- The claim that recipe gains carry over to a changed underlying runtime.
- Falsified by: comparing runtime revisions requires separate checkouts with the same manifest and checks plus a predeclared cross-version analysis; a recipe comparison explicitly implies no old-runtime speedup.
- Lesson: pin scope — recipe gains are recipe gains; runtime comparisons need their own predeclared design.

### "Fewer, larger verified tasks are just a counting artifact" (source: REAL_PROJECT_EVALUATION.md)
- The claim that counting verified tasks after granularity-changing recovery plans measures productivity.
- Falsified by: `verifiedTasks` counts only the original frozen graph; spawned work adds no numerator, and recovery plans that split tasks must be evaluated by frozen objective outcomes.
- Lesson: keep the acceptance metric frozen across interventions; measurements that change with task granularity do not measure quality.

### "A worker's claimed score or free-form insight qualifies as evaluation evidence" (source: evaluator-guided-discovery.md)
- The claim that a proposer/model self-reported result authenticates a search outcome.
- Falsified by: only a separately pinned evaluator report bound to `candidateHash` + frozen check IDs enters the archive; a model claim never counts.
- Lesson: all admission evidence must be independently recomputable and bound to the exact artifact it judges.

### "A task PASS certifies program quality or a universal claim" (source: evaluator-guided-discovery.md, CHIP_VERIFICATION.md)
- The claim that a passing search evaluation (or adapter PASS) certifies correctness beyond its checks.
- Falsified by: task PASS authenticates a complete search evaluation including rejections; the archive never deploys a program or certifies a universal mathematical/scientific claim; chip-verification evidence formats bound PASS to exact seeds/bins with zero-hit bins explicit.
- Lesson: keep acceptance contracts narrow and enforce project-level validation guarantees inside the independent evaluator.

## Pointers

- Decision policy tests: tests/foundry/decision-policy.test.ts
- Batching validation: tests/foundry/verification-batching.test.ts, scripts/bench-verification-batching.mjs, validation/verification-batching-20261012.json
- Completion boundary: tests/foundry/verified-completion.test.ts, experiments/verified-completion-20261115/
- Chip verification: tests/chip-verification/ (python -m unittest discover), tests/foundry/chip-verification.test.ts, adapters/chip-verification/benchmark.py
- Real-project evaluation: scripts/evaluate-real-project.mjs, scripts/demo-real-project-evaluation.mjs
- Discovery: scripts/discovery-search-demo.mjs, examples/discovery-search/{spec.json, api-proposer.mjs}, src/harness/foundry/cli.ts discovery-*
- Related: [MEMORY_CONTEXT](MEMORY_CONTEXT.md), [RECOVERY](RECOVERY.md), [RESEARCH](RESEARCH.md), [ADAPTERS](ADAPTERS.md)
