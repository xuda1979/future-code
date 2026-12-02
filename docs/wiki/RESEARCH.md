# Research

## Scope

Domain-neutral research orchestration for the Foundry kernel: experiment
pipelines with identical-input reuse and gated promotion, falsification-first
debugging before multi-file expansion, the schema-2 scientific experiment
framework with pinned independent validators, the research-to-implementation
record, entropy-based experiment design, schema-1 legacy compatibility,
research frontiers, programme ledgers, strategy selection, task-lifecycle
experiments, and theory contracts. Nothing here assumes a specific research
domain; all contracts are host-side and machine-checkable.

Consolidates: EXPERIMENT_PIPELINES.md, FALSIFICATION_DEBUGGING.md,
SCIENTIFIC_EXPERIMENT_FRAMEWORK.md, SWARM_RESEARCH.md, experimental-design.md,
research-experiments.md, research-frontier.md, research-programmes.md,
research-strategy.md, task-lifecycle-experiments-20261117.md,
theoretical-research.md

## Verified Working Patterns

### Experiment pipeline: identical reuse + gated promotion (source: EXPERIMENT_PIPELINES.md)

Experiment policy schema: `reuseIdentical` plus `promotion {from, matchInput,
metric, direction, threshold}`. A promoted candidate must be reproducible by
another run of the same pipeline: `from` re-picks the input, `matchInput`
names top-level input fields that must all be present and non-null for reuse;
reuse binds ALL input fields, not a subset. Metric path is relative to the
predecessor effort's `run_job.result` record (e.g. `["data","metrics","score"]`
from the job result object). Direction `max` promotes when metric >= threshold;
`min` when metric <= threshold; only finite numbers count. Promotion is decided
inside the job-intent transaction, before budget/capacity checks, and emits a
`promotionReceipt`; a reused job carries `job.reused`. Source fingerprint =
pinned base commit + verified dependency artifact hashes + durable patch hash;
different task or run never shares. Tests: `tests/foundry/experiment-pipeline.test.ts`,
benchmark: `scripts/bench-experiment-pipeline.mjs`.

### Falsification-before-expansion debugging (source: FALSIFICATION_DEBUGGING.md)

`debugging` policy: `{maxFailedCycles: 4, maxInversionResets: 1,
requireProbeBeforeMultiFile: true, branchTimeoutMs: 300000}`. The first file
edit is allowed; a second distinct file requires a completed premise probe with
a zero exit; a nonzero probe exit ends the trajectory. `run_probe` is a
separate tool with its own probes list, `probeTimeoutMs: 2000`, process
deadline <= 2000 ms. A named check failing across 3–8 distinct model turns is
an inversion; identical outputs labeled A-B-A-B are "repeated/oscillating",
otherwise "nonconvergent"; the same check succeeding clears the window. New
feedback, child results, or remote-job evidence invalidate the evidence epoch.
`maxInversionResets: 1` buys one independently budgeted provider request with
raw first symptom, goal, acceptance, base commit, protected paths, and probe
names — no patch/notes/transcript and no execution tools. The diagnostic
deadline starts at the first failing check, survives restarts, and is never
replenished. Auditor proposes 3 distinct causes; budget 5 min per trajectory.
Tests: `tests/foundry/debugging-guardrails.test.ts`.

### Schema-2 scientific experiment framework (source: SCIENTIFIC_EXPERIMENT_FRAMEWORK.md)

`ExperimentSpec` (in `src/harness/foundry/research.ts`): `schema: 2`, `kind`,
`question`, `hypothesis`, `refutation`, `protocol`, `assumptions`, `identity
{code, data, environment}`, `input`, `parameters`, `execution {mode, backend,
configurationHash}`, `units [{id, role, replicates}]`, `artifacts [{id,
minimumBytes, maximumBytes}]`, `planValidation`, `validation [{id, checks}]`,
`acceptance`. The `ScientificValidator` block is `{command {argv, files},
readOnly: true, timeoutMs: 2000, maxOutputBytes: 16384}`, pinned
independently — an identical execution command cannot validate itself. Plan
report `{schema: 1, phase: "plan", validator: {id, implementationHash}, spec,
context {key, adapterHash, inputHash: digest(spec.input)}}` returns checks
[PASS|FAIL|UNKNOWN]; plan reports persist and emit `research.plan.observed`.
Result envelope `{schema: 2, specHash, identity, execution {..., key, jobId},
observations [{unit, replicate, data}]}` with every declared unit/replicate
appearing exactly once. Artifacts go to `FUTURE_JOB_ARTIFACT_DIR` (32 named
files / 256 MiB per job, cold snapshot + SHA-256); `read_job_artifact` returns
bounded base64 pages. Validator report `{schema: 1, validator: {id,
implementationHash}, specHash, resultHash, contextHash, checks, outcome:
"SUPPORTED"|"REFUTED"|"INCONCLUSIVE", measurements?}`; ALL validators must
support for a SUPPORTED outcome; support + refutation = INCONCLUSIVE with a
conflict flag — no majority vote. Demos: `node --experimental-strip-types
scripts/scientific-experiment-demo.mjs` and `scripts/quantum-experiment.mjs
--demo`.

### Research-to-implementation record (source: SWARM_RESEARCH.md)

H1: replay reduces wasted work; H2: narrower context; H3: parallel workers
only for compatible independent work; H4: independent integration prevents
conflict-patch false success; H5: bounded inference survives restart and keeps
cost controls. Snapshot 77812838986c1ccefbb3b1646ef66cbf74fc2f84, reviewed
2026-09-25. Deferred: multi-host consensus, global quotas, recursive
hierarchies, speculative decoding. The swarms are correctness/availability
harnesses — the reviewed record does not prove live coding quality or token
savings.

### entropy-based experiment design (source: experimental-design.md)

`design` policy `{schema: 1, hypotheses [{id, prior}], fallbackCostMs, batch
{maxStates: 256, maxLikelihoodTerms: 1000000}, likelihoods {keyed by outcome
SUPPORTED/REFUTED/INCONCLUSIVE}}`. `info(c) = H(p(h)) - sum_y p(y|c)
H(p(h|y,c))` in base-2 bits; `conditionalInformation(c|S) = I(H; Y_c | Y_S,
accepted evidence)`; greedy selection maximizes conditional bits per ms.
2..32 hypotheses with priors summing to 1; likelihood rows sum to 1; maxStates
1..4096; maxLikelihoodTerms 1..4,000,000. `EXPERIMENT_DESIGN_MODEL_INCONSISTENT`
and `EXPERIMENT_DESIGN_CONFLICTED_EVIDENCE` pause recommendations;
`frontier.design.batch.stopReason` reports STATE_LIMIT / LIKELIHOOD_TERM_LIMIT;
`conditionalBitsPerMs` is the ranking score. Demo reality check: 4 hypotheses =
2 independent bits; individual ranking sees 1 bit where conditional ranking
sees 2. CLI `research-strategy`; demo `scripts/experiment-batch-demo.mjs`;
tests `tests/foundry/experiment-design.test.ts` + `tests/foundry/experiment-batch.test.ts`.

### Schema-1 legacy runs (source: research-experiments.md)

`adapters/research/legacy.ts` keeps schema-1 compatibility; runs
`research-job-agent.py` as an endpoint with `FUTURE_JOB_INPUT_PATH` /
`FUTURE_JOB_RESULT_PATH` and `resultMaxBytes`; result envelope starts as
`schema: 1, specHash, identity`. Quantum demo: 4096 shots per circuit (ZZ/XX),
Bell witness vs separable control, bit order q0-right (Qiskit `BitArray`),
circuits `[{id, circuitHash, counts {"00": 2048, "11": 2048}}]`, Hoeffding
bounds + union bound over circuits; paired-metric samples
`[{seed, baseline, candidate}]` with bounded-difference Hoeffding; formal
proofs use a separate operator-pinned `research.proofChecker` returning
`{schema: 1, specHash, candidateHash, environmentHash, statementHash,
verified: true, axioms: [...]}` and rejects `sorryAx` even when allowlisted.
`research_assessments` are content-addressed; `research.assessed` events.

### Research frontier ranking (source: research-frontier.md)

`researchStrategy`-adjacent `frontier` `{maxParallel: 4, explorationWeight: 1,
maxInconclusivePerLine: 3}` on 256 candidate slots, lines batched to 32. Score
= distinct conclusive protocol/outcome pairs / distinct checked results +
`explorationWeight * sqrt(log(total_checked + 2) / (line_results + 1))`,
preferring lower measured duration. `research_assignments` is a derived indexed
projection lookup keyed by (run, template, task); used/reserved/committed
snapshots; `research-strategy-rebuild` reconstructs it. Localization demo:
n²+n+41 fails at n=40 (value 1681, divisor 41). `scripts/research-frontier-demo.mjs`.

### Programme-ledger knowledge (source: research-programmes.md)

`researchProgramme {id, maxFindingsPerTask: 4, maxContextBytes: 16000}`;
`research.provides`; `knowledge` CLI list (`--task-after`, `--limit`), find
(`--finding bell --version HASH`), `knowledge-certificate --node-limit 128`
(default, 1..256), `knowledge-retract --reason`. Heads: ACTIVE / STALE /
RETRACTED / CONFLICTED. `imports {knowledge: [{id, version}]}` becomes
`VERIFIED_OBSERVATIONS_WITH_ASSUMPTIONS` in initial context; closure traversal
cap 4096 nodes; `certificateHash` = canonical SHA-256 of all other fields;
conflicts require an independently checked discriminator plus a new finding
name — no model-controlled conflict clearing.

### Strategy selection (source: research-strategy.md)

`researchStrategy {schema: 1, maxExperiments: 3, maxSnapshotBytes: 8192,
stopOnRefutation: true, candidates [{id, template, line, purpose, after}]}`;
selection favours falsification > replication > exploration; lower measured
durations first; unknown costs use declared order. Demo
`scripts/research-strategy-demo.mjs` (static-all vs adaptive, Bell +
separable); `ResearchComparisonProtocol` in
`src/harness/foundry/researchEvaluation.ts`; `research-compare` CLI binds
protocol/executor hashes; no automatic policy promotion.

### Task-lifecycle experiments (source: task-lifecycle-experiments-20261117.md)

Baseline 12281e7a224c7a0d60e81f2858d05b8740af684d; bench harness
`scripts/bench-task-lifecycle.mjs`, 10 scenarios × 3 trials/arm = 60 trials;
defect scenarios went 0/3 → 3/3, all 7 controls stayed 3/3. Reproduction:
`git worktree add --detach ../future-code-task-lifecycle-baseline
12281e7a224c7a0d60e81f2858d05b8740af684d` then `node
--experimental-strip-types scripts/bench-task-lifecycle.mjs
../future-code-task-lifecycle-baseline /tmp/task-lifecycle.json 3`. Validation
records `validation/task-lifecycle-20261117.json` +
`validation/task-lifecycle-validation-20261117.json`; tests
`tests/correctness/goal-task-lifecycle.test.ts`.

### Theory contracts (source: theoretical-research.md)

`theory` `{schema: 1, statement <= 8192 UTF-8 bytes, premises [{template,
specHash}]}`; `targetHash = digest({statement, assumptions})`; validator
theory block `{targetHash, kind: "deduction", artifact: "proof",
artifactHash, openObligations}`; SUPPORTED→ESTABLISHED, REFUTED→REFUTED,
INCONCLUSIVE→OPEN, disagreeing→CONFLICTED; bounded-check/heuristic evidence is
only INCONCLUSIVE; frontier ranks missing premises by distinct open transitive
dependents before same-purpose exploration. Demo
`scripts/theory-research-demo.mjs` (8 propositional lemmas + conjunction,
natural-deduction checker, 9 established statements); tests
`tests/foundry/theory.test.ts` + `tests/foundry/swarm-theory.test.ts`.

## Falsified Hypotheses

### "Repeating deterministic trials creates statistical evidence" (source: SCIENTIFIC_EXPERIMENT_FRAMEWORK.md)
- Re-runs of a deterministic pipeline reproduce, they do not newly certify; a control that must be TRUE by construction adds no discrimination.
- Falsified by: the framework's plan-validation and validator contracts pin any rep as reproduce/identify, and demos are explicitly reproducibility-only.
- Lesson: statistical claims need paired measurement with bounded-difference bounds (Hoeffding), not more identical deterministic reps.

### "Merely declaring a control/replication establishes scientific suitability" (source: SCIENTIFIC_EXPERIMENT_FRAMEWORK.md)
- Naming a strand "control" or "replication" does not make the comparison valid.
- Falsified by: body of contracts — every declared unit/replicate must be observed exactly once; resultHash/contextHash must be accounted; a validator identical to the execution command is rejected as self-validation.
- Lesson: scientific soundness is enforced by the result/validator contract (exactly-once observations, independent pinned validators), not by labels.

### "A failing check is best countered by trying a new idea immediately" (source: FALSIFICATION_DEBUGGING.md)
- The instinct is to expand scope; the framework forces premise probes before a second distinct file and caps inversions to one independently budgeted request.
- Falsified by: `requireProbeBeforeMultiFile: true` — a second distinct file edit is refused until a zero-exit premise probe; repeated failing probes end the trajectory at `maxFailedCycles: 4`.
- Lesson: budget wasted work by probing the premise cheaply (subprocess deadline <= 2000 ms) before touching more files; keep the diagnostic deadline unreplenished.

### "Promoting ideas straight into the run pipe is the fast path" (source: EXPERIMENT_PIPELINES.md)
- Direct promotion re-runs everything, dropping identical inputs and re-spending deterministic work.
- Falsified by: `reuseIdentical` + `promotion {matchInput, metric, direction, threshold}` — a job whose input fields all match is reused with `job.reused` instead of re-executed; promotion only fires on finite metric crossing the threshold inside the job-intent transaction.
- Lesson: gate promotion on measured metric vs an untouched baseline (input-matched reuse first), and treat non-finite metrics as non-promotable.

### "Killing a restarted goal with a stale blocker is fine" (source: task-lifecycle-experiments-20261117.md)
- A stale or history-supplied blocker could park resumed work incorrectly.
- Falsified by: task-lifecycle defect reproductions (durable content fingerprint invalidates old completions; only unambiguous current status controls the goal; additive follow-up reopens with new steering), 0/3 → 3/3 defect detection with 7/7 controls.
- Lesson: goal state must come from the current objective's durable preamble, never from history, and any follow-up must be explicit and actionable to reopen work.

### "Wider frontiers and more parallel lines accelerate research" (source: research-frontier.md, research-strategy.md)
- More simultaneous experiments is not a free speedup.
- Falsified by: `maxParallel` cap (4) and `maxInconclusivePerLine` (3) ceilings; selection order falsification > replication > exploration; line explosion bound by 32-line batches against 256 slots.
- Lesson: constrain concurrency per line, rank by conditional bits per measured ms, and let refutation short-circuit the strategy (`stopOnRefutation: true`).

## Pointers

- Source files: EXPERIMENT_PIPELINES.md, FALSIFICATION_DEBUGGING.md, SCIENTIFIC_EXPERIMENT_FRAMEWORK.md, SWARM_RESEARCH.md, experimental-design.md, research-experiments.md, research-frontier.md, research-programmes.md, research-strategy.md, task-lifecycle-experiments-20261117.md, theoretical-research.md
- Tests: `tests/foundry/experiment-pipeline.test.ts`, `debugging-guardrails.test.ts`, `experiment-design.test.ts`, `experiment-batch.test.ts`, `theory.test.ts`, `swarm-theory.test.ts`, `tests/correctness/goal-task-lifecycle.test.ts`
- Scripts: `bench-experiment-pipeline.mjs`, `scientific-experiment-demo.mjs`, `quantum-experiment.mjs --demo`, `experiment-batch-demo.mjs`, `research-frontier-demo.mjs`, `research-strategy-demo.mjs`, `theory-research-demo.mjs`, `bench-task-lifecycle.mjs`
- Canonical code: `src/harness/foundry/research.ts`, `researchEvaluation.ts`, `adapters/research/legacy.ts`, `research-job-agent.py`
- Validation records: `validation/task-lifecycle-20261117.json`, `validation/task-lifecycle-validation-20261117.json`
- Related pages: EVIDENCE, VERIFICATION, FOUNDRY, RSI, RUNTIME
