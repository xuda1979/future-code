# RUNTIME

## Scope

Future-Code controls task state, provider admission, bounded context, tool
authority and independent verification; external models remain API services.
This page consolidates runtime-evolution priorities, bounded research-deliberation
gears, adversarial verifier audits, low-latency conservative early feedback, and
the v2.11 implementation/rollout profile. Improvements must shorten time to
independently accepted work, survive faults, and preserve the host/model boundary.

Consolidates: RUNTIME_EVOLUTION.md, BOUNDED_DELIBERATION.md, LOW_LATENCY_EARLY_FEEDBACK.md, FUTURE_CODE_V2_11_ROLLOUT.md

## Verified Working Patterns

### Adaptive compute allocation is reward-gated by accepted outcomes (source: RUNTIME_EVOLUTION.md)

Reward must come from host-observed accepted outcomes, with missing costs
explicit; tool activity or model confidence is insufficient. The immediate fix
makes retry waits, probe scheduling and the model-idle watchdog agree, so a
healthy recovery loop is not stopped as idle work. Shipped changes address:
premature termination during an outage, silent retry waits, concurrent failures
inflating backoff, peers sleeping past a failed probe, remote cancellation
during known backoff, blackholed requests exhausting a single reconnect, and an
avoidable search/read round trip. The existing scheduler, receipts, budgets,
file scopes and acceptance checks are retained. Controlled fault tests establish
recovery semantics — they do not establish live-model R&D speedups.

### Three research allocation gears (source: BOUNDED_DELIBERATION.md)

Add `deliberation` to an existing `researchStrategy` with a bounded `frontier`:

```json
{
  "deliberation": {
    "familiarObservations": 2,
    "stagnationWindow": 2,
    "maxUninformative": 5,
    "maxResearchMs": 600000,
    "highImpact": false,
    "reuseProgrammeFindings": true
  }
}
```

Existing configurations without `deliberation` keep their original behavior and
request count. | Gear | Host-observed condition | Allocation |: 1 — enough distinct
informative protocols and at most one eligible line → at most one research
assignment; 2 — other cases with limited unfamiliarity or branching → at most
two assignments, adviser instructed to prefer discriminating probes; 3 —
operator-declared high impact, a stagnating receipt window, or no informative
protocol across at least three eligible lines → up to the existing frontier
ceiling, adviser instructed to consider distinct approaches and independent
falsification. High impact and stagnation take precedence over familiarity; the
configured frontier, task DAG, cohort/resource caps, reservation counts and
experiment budgets always bound effective width. This policy never adds a model,
changes inference-engine settings, invents a probe, or executes an unconfigured
tool. Gears are allocation heuristics — not MCTS, semantic memory distance,
hypothesis entropy, or a correctness probability; the host does not measure
those quantities.

### Stop spending without manufacturing completion (source: BOUNDED_DELIBERATION.md)

Only independently accepted results contribute informative protocol/outcome
pairs. Replaying receipts or changing a raw-result hash without changing the
checked protocol/outcome cannot manufacture novelty; conflicted and inconclusive
results add no informative credit; completed jobs whose task did not pass
verification consume measured time and count as uninformative. The host
escalates after `stagnationWindow` trailing uninformative jobs and stops
admitting new automatic research children after `maxUninformative` or when the
sum of recorded completed-job durations reaches `maxResearchMs` — choose
`maxUninformative > stagnationWindow`. `measuredMs` sums job durations
(including overlapping jobs); it is not wall time, inference time or money.
Live jobs are not preempted and existing per-job/task/objective/request budgets
remain authoritative. The strategy snapshot exposes the effective gear and a
dossier of at most eight checked records (candidate, exact protocol/result
hashes, assessment artifact receipt, job/programme source key, outcome and
conflict flag); refutations and contradictions get display priority.

### Checked negative knowledge across runs (source: BOUNDED_DELIBERATION.md)

With `reuseProgrammeFindings`, the frontier retrieves current findings from the
same explicitly configured programme using an indexed **exact protocol hash**
(hypothesis, assumptions, input, code/data/environment identities). It rechecks
content hashes, live source-task acceptance, verifier authorization of the
assessment, and the active dependency closure — it does not use semantic
similarity to suppress work. A checked refutation prunes a previously explored
line in a later run; changed constraints produce a different protocol hash and
remain eligible. Lookup reads at most four active/conflicted heads per protocol
and shares the existing 32-finding observation ceiling; more matches make the
snapshot unavailable rather than hiding counterevidence. New publications
maintain the derived protocol index atomically with acceptance. Repair a lost
index:

```sh
node --experimental-strip-types src/harness/foundry/swarm/cli.ts knowledge-index-rebuild \
  --root /absolute/path/to/state --after 0 --limit 100 --allow-exec
```

Repeat with `nextAfter` until `complete` is true; source findings stay
authoritative and reads authenticate entries even after a rebuild.

### Adversarial verifier audits via pinned negative controls (source: BOUNDED_DELIBERATION.md)

Add pinned negative controls to a standalone check:

```json
{
  "behavior": {
    "argv": ["$NODE", "-e", "if(require('node:fs').readFileSync('src/value.txt','utf8').trim()!=='42')process.exit(7)"],
    "replaySafe": true,
    "parallelSafe": true,
    "negativeControls": [
      {
        "id": "wrong-value",
        "expectedExitCode": 7,
        "edits": [{"path": "src/value.txt", "content": "-1\n"}]
      }
    ]
  }
}
```

At independent task verification and again at final integration the host:
(1) reconstructs the real candidate and requires the normal command to pass;
(2) creates a new detached worktree from that exact candidate per control;
(3) applies only operator-pinned replacements to existing tracked regular files;
(4) requires the exact configured nonzero exit status with an unchanged mutated
tree; (5) persists candidate and control reports in the verification evidence
and disposes the private worktrees. An always-passing checker fails the audit;
no-op mutations, wrong exit codes, timeouts, cancellations, missing files,
symlink traversal, command errors, or a verifier repairing its own control
cannot count as successful rejection. Bounds: four controls per check, eight
edits per control, 64 KiB of replacement text per check, existing process
deadlines/output budgets. `parallelSafe` is required so controls cannot rely on
a prior check's ignored build outputs. Controls are checked only after a real
candidate passes; passing them establishes sensitivity to those named defects,
not universal checker correctness.

### Worktree prewarm + path-sliced checkpoints (source: LOW_LATENCY_EARLY_FEEDBACK.md)

The external-model Swarm runtime starts preparing the pinned local task worktree
**concurrently** with a fresh model request (previously the first file tool or
final snapshot waited after the model returned). Prewarm is idempotent on the
same `LocalGitHands` instance, does not predict tool arguments or grant model
authority, the driver drains model and prewarm promises before cleanup, and
replay of durable model replies does not issue another provider call. An
operator-pinned `diagnosticPaths` field declares file/directory-prefix impact,
e.g. `"checks": {"unit": {"argv": [...], "replaySafe": true,
"diagnosticPaths": ["src", "tests/unit"]}}`. When the authoritative Git path
delta (NUL-delimited git output, not diff-header parsing) relative to the
accepted dependency tree contains only unrelated paths, an automatic exploratory
checkpoint may be omitted; sliced checkpoints emit a durable
`checkpoint.sliced` event with the checkpoint input key and path-set hash and do
**not** consume a tool call. Conservative fallbacks **run** the checkpoint:
absent/invalid impact metadata, unknown changed paths, empty delta, periodic
cadence, prior verifier feedback, remote job evidence, or a backend that cannot
report changed paths. Explicit `run_check` calls, the per-task acceptance suite,
and the final combined-tree integration suite always run; a failed check is
never cached as success. This is path-level diagnostic slicing, not AST
reachability, transitive soundness, or a substitute for full verification.
Prefixes are anchored (`src` matches `src/a.ts` but not `src2/a.ts`).

### Evaluation before costly work and the job preflight gate (source: LOW_LATENCY_EARLY_FEEDBACK.md)

Supervised workers evaluate after four model turns without the selected check,
when an enabled write-turn policy has a measurement due, or when completed
external jobs / accepted children / verifier feedback provide new evidence —
at a complete tool boundary before the next model request, not waiting for
`checkpointEveryMs`. Choose a cheap, decision-relevant check:

```json
{
  "agents": {
    "researcher": {
      "checks": ["full_regression"],
      "diagnostics": ["quick_evaluation"],
      "checkpointCheck": "quick_evaluation"
    }
  },
  "supervision": {
    "reportEveryMs": 30000,
    "checkpointEveryMs": 60000,
    "checkpointEveryTurns": 4,
    "checkpointAfterEvidence": true,
    "checkpointCadence": "on-change"
  },
  "jobs": {
    "expensive_experiment": { "preflightChecks": ["quick_evaluation"] }
  }
}
```

Before a **new** `run_job` intent, the gate requires zero-exit,
non-source-mutating observations for every listed check bound to the thread's
exact source patch, verifier feedback, completed-job receipt and child-result
receipt; missing, failed, timed-out, unknown or stale observations return
`JOB_PREFLIGHT_REQUIRED` before any adapter invocation. Agent summaries and
saved progress cannot satisfy the gate. Submission uses the existing
transactional `jobPreflight` gate and its owned preflight receipt; check
observations persist with the corresponding result checkpoint and survive
restart. `checkpoint.checked`/`checkpoint.sliced` records include the check and
trigger reason (`measurement-due`, `turn-budget`, `new-evidence`, `interval`).
No job is classified as expensive by name or model opinion — the operator
selects this gate per template, and every submitting profile needs `run_check`
authority for the listed `preflightChecks`.

### v2.11 rollout profile controls and pricing (source: FUTURE_CODE_V2_11_ROLLOUT.md)

Implementation starts from experimental commit
`f679ab6ae86b304a89293fb330f559ff739f78df`; review target `main` pinned at
`3bf935f` (an ancestor). Profile controls: `completionPolicy:
"hard-goal-handoff"` (requires pinned `closure.hardGoalPredicateId` + owned
worker-visible check receipts, closes worker effects before the immutable
candidate); check `visibility` (worker tools get `worker_visible`; verifier runs
`isolated_required` + sealed `holdout_control`); `reusePreparedPass`;
`candidateDefectExitCodes`; `publicRepairWitness` (host verifies red on the old
CAS before reserving a guided repair, next holdout evaluation requires changed
material + independent public green); `verification.writerCgroupDir`;
`verification.writerMacOSUid` (dedicated non-root account, closed process
group, census of surviving processes/open handles, quarantine uncertain
candidates); `sharedContractPins`; `crystallization.mode` (shadow);
`retrieval.exactPathHints` + `retrieval.index`; check `failToPass` +
`traceTriage`; `layout` (report-only or enforce bound to tracked layout policy);
`intake` + `compactRouting`; `capabilityBroker` + declared recipe admission.
The scheduler remains the commit point for independent task acceptance;
sealing blocks provider reply and tool result publication for that worker.
Pricing pins a positive uncached input rate; cache hits, writes and output are
relative to it. Evidence command line:

```sh
python3 experiments/crystallization/compare.py --trials 3000 --seed 20261129
python3 -m unittest discover -s experiments/v2_11 -v
node --experimental-strip-types experiments/v2_11/warm_dispatch.mjs /path/to/f679ab6-checkout
python3 scripts/layout-report.py --base f679ab6 --candidate HEAD --policy-revision HEAD
```

Confirmatory trials preregister the cohort file's SHA-256 (`--cohort-sha256`),
use `schema: 1` with `baseline`/`candidate` (`revision` + `profile_sha256`) and
`pairs` (project, stratum, deadline_ms, original_milestones, original_modules),
independent projects in three strata, at least 180 pairs, fixed deadlines five
minutes to two hours. Completion gates use exact rational arithmetic and a
pooled guard for heterogeneous harm rates; root non-completion receives the
entire deadline for throughput.

### Continuous-recovery and HACT cutover fixtures (source: FUTURE_CODE_V2_11_ROLLOUT.md)

The seven-gate offline workload on tree
`284752419111521c9f4b590b9829267116dc4cc7` completed in **582.497 seconds** with
all gates passing (Foundry, Swarm, correctness, resilience, commands, surfaces,
operations runtime). Both controllers reopened SQLite and encountered an
injected transport interruption after the first gate, then received
byte-identical terminal replies under one original job key at
`(attempt, sequence) = (0, 8)` after a 42-hour transport outage; the baseline
controller at `f679ab6` rejected the reply with `INVALID_JOB_REPLY`, the patched
controller persisted `SUCCEEDED` after one backend launch. The HACT migration
fixture removed all 53 parts from a disposable checkout; the external transport
restored 522 files and the regenerated manifest verified 3,432 files (corrupted
transport failed SHA-256 verification). Packaged transport: 31,147,173 bytes,
SHA-256 `9e82c9291f79c3a3b11832eb288c72a2850e77ba745ab49c1b48b5aca0cf7837`.
Stage cutover after publishing the archive:

```sh
python3 scripts/hact-archive-transport.py --root hact-paper/Adaptive_HACT_v5 \
  --prepare-migration ../hact-cutover --release-record ../observation-release.json
```

The command verifies the immutable Release and every part before creating the
detached worktree, and stages release record, part removals and both updated
inventories together. Short project probes replay direct/clean-graph/red-check
scenarios with the actual Git worktrees, scheduler, SQLite journal and
independent verification at 0 ms and 500 ms provider delay, comparing median
per-pair throughput ratios (`experiments/v2_11/short_projects.mjs
../pinned-baseline "$PWD" 4 0|500`, `scripts/bench-week-job-outage.mjs`).

## Falsified Hypotheses

### Copy-on-write filesystem snapshots give sub-10ms whole-environment rollback

**Falsified by:** RUNTIME_EVOLUTION.md — private Git worktrees already isolate
candidate files, but filesystem snapshots alone do not snapshot open sockets,
external jobs, interpreter memory or provider KV state. Backend-specific
snapshots require capability checks and reconciliation, and no sub-10ms whole-
environment guarantee is established.

**Lesson:** speculation must state exactly which state it covers; anything
outside the snapshot must be handled by the existing scheduler, receipts and
reconciliation, not assumed away.

### Binding evidence to inputs with a hash certificate proves program correctness

**Falsified by:** RUNTIME_EVOLUTION.md — a hash binds evidence to inputs; it
does not prove program correctness. Dynamic imports, reflection, generated code
and external state prevent assuming an exact universal dependency graph, so a
symbol slice cannot authorize dropping independent acceptance.

**Lesson:** symbol slicing may only optimize exploratory checks; acceptance
must remain complete unless the operator supplies a sound coverage contract.

### Bayesian falsification guarantees logarithmic convergence on arbitrary debugging

**Falsified by:** RUNTIME_EVOLUTION.md — information gain requires explicit
hypotheses, calibrated priors and outcome likelihoods; arbitrary debugging does
not guarantee logarithmic convergence. The host does not measure hypothesis
entropy (BOUNDED_DELIBERATION.md).

**Lesson:** use bounded falsification probes, negative observations and
independent evaluation; a discriminating micro-probe helps, but treating
debugging as guaranteed-optimal information gathering is unfounded.

### A general dataflow graph executor is required to cut discovery round trips

**Falsified by:** RUNTIME_EVOLUTION.md — `search_files.contextLines` performs a
bounded search plus surrounding-code inspection in one call (locally and on the
Python worker). A graph executor would additionally need per-node admission,
budget charging, cancellation and durable replay, and must not bypass existing
tool gates.

**Lesson:** dependent discovery costs real model turns; fold the cheap
combination into one gated call before building a general executor.

### Research gears 3 automates a proposer/falsifier tournament

**Falsified by:** BOUNDED_DELIBERATION.md — gears are allocation heuristics;
the host does not measure MCTS, semantic memory distance, hypothesis entropy or
plan-correctness probability. Gear 3 only changes available width and adviser
guidance; it does not instantiate a tournament.

**Lesson:** state exactly what an allocation policy can change (width and
guidance) and keep the quantities it computes honest; measured quantities come
later or not at all.

### Summaries or saved progress can satisfy the job preflight gate

**Falsified by:** LOW_LATENCY_EARLY_FEEDBACK.md — agent summaries and saved
progress cannot satisfy `JOB_PREFLIGHT_REQUIRED`; the gate needs zero-exit,
non-source-mutating observations bound to the thread's exact source patch,
verifier feedback, completed-job receipt and child-result receipt. Missing or
stale observations block before any adapter invocation, and submitted
identities always retain ensure/inspect reconciliation rather than being
replaced to bypass the gate.

**Lesson:** gates certify only the predicates implemented by their pinned
checks; anything model-authored is evidence for the gate, never the gate itself.

### The baseline controller accepts a byte-identical terminal reply after outage

**Falsified by:** FUTURE_CODE_V2_11_ROLLOUT.md — after two SQLite reopens, a
42-hour transport outage and one original job key at `(0, 8)`, the `f679ab6`
baseline rejected the visitor reply with `INVALID_JOB_REPLY` while the patched
controller persisted `SUCCEEDED` after one backend launch. Recovery correctness
is measurable with an offline fixture, in this case 582.497 seconds across the
seven-gate workload.

**Lesson:** retry/recovery semantics must be proven against pinned offline
fixtures with interrupted transport; "the same reply again" is not obviously
acceptable and needs its own admission logic.

## Pointers

Source files: docs/agent-platform/RUNTIME_EVOLUTION.md, BOUNDED_DELIBERATION.md, LOW_LATENCY_EARLY_FEEDBACK.md, FUTURE_CODE_V2_11_ROLLOUT.md (and siblings PROVIDER_RECOVERY.md, SOURCE_SEARCH.md, DURABLE_DIAGNOSTICS.md, EVIDENCE_FIRST_DECISIONS.md, research-frontier.md), docs/wiki/PRODUCTIVITY.md, RESEARCH.md, RECOVERY.md, EVIDENCE.md, VERIFICATION.md, OPERATIONS.md, RSI.md.

Tests: tests/foundry/early-feedback.test.ts (invalid path declarations, conservative slicing, no-skip conditions, real Git inventory, independent acceptance after slice-eligible candidate), evaluation-cadence.test.ts + job-preflight.test.ts (staleness, failed baselines, final verification, batch submission, checkpoint replay, remote reconciliation), plus the deliberation regression coverage (cross-run refutations, changed protocols/namespaces, retraction, index rebuild, source acceptance loss, cost/novelty limits, weak verifiers, independent integration audits).

Scripts and commands: `knowledge-index-rebuild` (src/harness/foundry/swarm/cli.ts), scripts/layout-report.py, scripts/bench-week-job-outage.mjs, scripts/hact-archive-transport.py, experiments/crystallization/compare.py, experiments/v2_11/{warm_dispatch.mjs, short_projects.mjs, trials.py}.

Validation records: offline seven-gate workload (tree 284752419111521c9f4b590b9829267116dc4cc7, 582.497 s), HACT transport fixture (31,147,173 bytes, SHA-256 9e82c9291f79c3a3b11832eb288c72a2850e77ba745ab49c1b48b5aca0cf7837), v2.11 baseline f679ab6ae86b304a89293fb330f559ff739f78df / main pinned 3bf935f, four historical clone fixtures (exact Git-blob copies from 3bf935f).

Related pages: EVIDENCE (gate/observations), VERIFICATION (independent acceptance), RECOVERY (fault semantics), RESEARCH (frontiers, programme findings, experiment pipeline), PRODUCTIVITY (short-task execution), RSI (measured cycles), OPERATIONS (deploy drift).
