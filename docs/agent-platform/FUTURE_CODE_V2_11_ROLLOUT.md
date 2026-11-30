# Future Code v2.11 implementation and rollout

The implementation starts from experimental commit `f679ab6ae86b304a89293fb330f559ff739f78df`. The review target is `main`, whose pinned historical tree `3bf935f` is an ancestor of that commit. The comparison includes the experimental prerequisites.

## Profile controls

| Setting | Behavior |
| --- | --- |
| Agent `completionPolicy: "hard-goal-handoff"` | Require the task's pinned `closure.hardGoalPredicateId` and current owned worker-visible check receipts. Close worker effects when preparing the immutable candidate. |
| Check `visibility` | Worker tools receive `worker_visible` checks. The independent verifier runs `isolated_required` and sealed `holdout_control` checks. |
| Check `reusePreparedPass` | Permit an isolated, replay-safe, standalone check to reuse a passing receipt on the same CAS, configuration and environment. |
| Check `candidateDefectExitCodes` | Identify attributed deterministic failures. Both verification phases count against the same three repair reservations and two-hit streak. |
| Check `publicRepairWitness` | Pin a public requirement and a named red witness. The host verifies red on the old CAS before reserving a guided repair. The next holdout evaluation requires changed material and independent public green. |
| `verification.writerCgroupDir` | Probe a delegated cgroup v2 subprocess group and deny checks write access to its control files. The local Linux profile can also pin a user, PID and mount namespace. |
| `verification.writerMacOSUid` | Pin a dedicated non-root local account. Close the process group, census surviving processes and open worktree handles, and quarantine uncertain candidates. |
| `sharedContractPins` | Combine tracked build inputs, declared pins and shared TypeScript, Python and HDL dependencies. Serialize potential writers for unresolved edges. Stage pin recovery from the last durable patch, assign one scoped owner, and issue fresh fences to waiting siblings. |
| `crystallization.mode` | Shadow records decisions. Enforce narrows source inventory and enables pinned same-input checks and incremental verification pricing. `inspection.enabled` is false in this profile. |
| `retrieval.exactPathHints` and `retrieval.index` | Rank bounded source results, add matching-blob symbol hints and optional local producer slices, and audit reachability and clone dispositions before integration. |
| Check `failToPass` and `traceTriage` | Seal the red witness and optional pinned test overlay before production writes. Verify candidate and integrated behavior. Trace triage records misses and child coverage, and any suspected flake still needs a required independent result. |
| `layout` | Bind report-only or enforce mode to the tracked layout policy and exact integrated tree. |
| `intake` and `compactRouting` | Resolve scoped ambiguity before freezing the objective. An optional stateless compact route stages a mechanical edit and rechecks it before publishing a typed host update. |
| `capabilityBroker` and declared recipe admission | Present bounded, versioned Tier A cards. Reuse an accepted workflow after independent dry replay and exact validation of its typed input, TypeScript or Python slots. Match the new plan's task contracts and accepted source anchors before reuse. |

The scheduler remains the commit point for independent task acceptance. The objective waits for integrated evidence. Worker checks retain current input and receipt bindings. Sealing blocks provider reply and tool result publication for that worker. Transient failures consume a verifier-only allowance on the same CAS. A durable dispatch intent and returned report receipt bind each verifier generation before the next decision. A single replay-safe public check with no extra controls can use the verifier's fresh CAS reconstruction directly. It sees the sealed Git commit and must leave the candidate tree unchanged.

The dedicated macOS account should run one controller and its trusted ancestors. The deployment owns that account, its private working directory and the administrator boundary. On Linux, the delegated cgroup check policy pins its filesystem guard, proves that its control files cannot be opened for writing, and admits only the current worktree, private scratch and the command's private home for project writes. If the guard cannot be installed, initialization probes the namespace backend.

A job-producing recipe declares each `jobs` entry by `task`, `name` and `inputField`. Recipe admission requires an owned successful exemplar job. A new variant binds that input field to an exact normalized payload and the job's pinned schema and smoke checks. Existing promotion rules still apply to new job intents, and known job keys reconcile before any replacement.

## Pricing and evaluation

The pricing profile pins a positive uncached input rate. Cache hits, writes and output are relative to that rate. Uncached input includes historical re-prefill where the provider reports those tokens as uncached. Cost records keep missing billing coverage visible. Verification time and prefill latency use token equivalents per second. Expected early local repair enters continuation at its local cost. The 8- and 16-second boundary fixture uses a 730.62-token expected saving.

```sh
python3 experiments/crystallization/compare.py --trials 3000 --seed 20261129
python3 -m unittest discover -s experiments/v2_11 -v
node --experimental-strip-types experiments/v2_11/warm_dispatch.mjs /path/to/f679ab6-checkout
python3 experiments/v2_11/trials.py pairs.json --confirm --cohort cohort.json --cohort-sha256 "$FC_REGISTERED_COHORT_SHA256"
python3 scripts/layout-report.py --base f679ab6 --candidate HEAD --policy-revision HEAD
```

For confirmatory trials, preregister the cohort file's SHA-256 before collecting outcomes. The cohort uses `schema: 1`, a `baseline` and `candidate` object with `revision` and `profile_sha256`, and `pairs` containing `project`, `stratum`, `deadline_ms`, `original_milestones` and `original_modules`. Use independent projects in three strata, at least 180 pairs and fixed deadlines between five minutes and two hours.

The confirmatory results carry the same arm objects and a `cohort_sha256` field. Each pair repeats its assignment and adds both arms' independent root verdict, acceptance time, accepted original milestones and reworked original modules. Pilot results can use the unenclosed list of pairs. Root non-completion receives the entire deadline for throughput. Completion gates use exact rational arithmetic and a pooled guard for heterogeneous harm rates. The simulated policy comparisons and power figures are planning evidence.

## Short project probes

These probes replay a direct task, a clean six-module graph and the same graph with repeated red checks and out-of-focus reads. They use the actual Git worktrees, scheduler, SQLite journal and independent verification. The identical scripted provider uses either immediate replies or a fixed 500 ms delay on every request. Each arm gets a fresh project and state root. Rotate arm order and compare the median of the per-pair throughput ratios. Report independently accepted original milestones, actual check processes, request counts and request bytes. These probes estimate sensitivity to provider delay and drift. Live cost and wall time require the matched project cohorts.

```sh
node --experimental-strip-types experiments/v2_11/short_projects.mjs ../pinned-baseline "$PWD" 4 0
node --experimental-strip-types experiments/v2_11/short_projects.mjs ../pinned-baseline "$PWD" 4 500
node --experimental-strip-types scripts/bench-week-job-outage.mjs ../pinned-baseline blocked numbered
node --experimental-strip-types scripts/bench-week-job-outage.mjs "$PWD" recovered numbered
```

The continuity probe advances a scripted clock across eight days with two durable state reopens and a 42-hour transport outage. It compares the same numbered terminal reply and requires one original submission. The offline long-job replay below separately exercises an actual verification workload.

## Offline long-job replay

The seven-gate workload on tree `284752419111521c9f4b590b9829267116dc4cc7` completed in **582.497 seconds** with all gates passing. It ran Foundry, Swarm, correctness, resilience, commands, surfaces and operations runtime. Both controllers reopened SQLite and encountered an injected transport interruption after the first gate. They received byte-identical terminal replies under one original job key at `(attempt, sequence) = (0, 8)`. The baseline controller at `f679ab6` rejected the reply with `INVALID_JOB_REPLY`. The patched controller persisted `SUCCEEDED` after one backend launch. This fixture measures recovery correctness.

The HACT migration fixture removed all 53 parts from a disposable checkout. The external transport restored 522 files and the regenerated manifest verified 3,432 files. A corrupted transport failed SHA-256 verification. The packaged transport is 31,147,173 bytes with SHA-256 `9e82c9291f79c3a3b11832eb288c72a2850e77ba745ab49c1b48b5aca0cf7837`. The evidence workflow uses the external transport when the checkout contains an approved immutable Release record.

Stage the cutover after publishing the archive. The command verifies the immutable release and every part before creating the detached worktree. It stages the release record, part removals and both updated inventories together. The JSON result identifies the staged tree for the evidence workflow.

```sh
python3 scripts/hact-archive-transport.py --root hact-paper/Adaptive_HACT_v5 \
  --prepare-migration ../hact-cutover --release-record ../observation-release.json
```

The four historical clone fixtures are exact Git-blob copies from `3bf935f`. Their inventory records sizes and SHA-256 digests. The Swarm suite verifies both historical clone pairs and the paths of their authorized dispositions without executing the historical scripts.

## Rollout gates

| Area | Evidence available | Gate still open |
| --- | --- | --- |
| Step 1A | Local and worker-RPC Linux PID namespace certification, shared repair and retry fixtures, and the matched seven-check job replay. Dedicated CI exercises the guarded cgroup and the macOS account, including detached writers and open handles. | Qualify the isolation and account assumptions on deployed runners. |
| Step 1B | Shared barrel and include discovery, selective serialization, atomic owner and eviction fixtures, and append-only primary prompt tests. | Deployment testing and the separate dependency-inspection canary. |
| Steps 2 and 3 | Exact-path and rooted symbol hints, local slices, blob-bound historical clone dispositions, pinned overlays and trace classification fixtures. Dedicated CI exercises a tracked native subprocess and negative probe. | Calibration on representative project checks. |
| Step 4A | Integrated layout checks, pending and resolved intake, compact staged edits, and verified archive staging with both inventories. | Publish and pin the immutable Release. |
| Step 4B | Correlated card search, grant checks, accepted workflow registration, typed variant staging and gated job dispatch. | Live adapter promotion and held-out evidence on the pinned workload. |
| Default enablement | Exact paired inference, a 500-pair host-latency harness and short paired project and continuity probes. | Matched live pilots and confirmatory cohorts, 72-hour and 168-hour continuity runs, NPU continuation and external holdout scores. |

Run the opt-in profiles with fresh roots and independently accepted tasks. The offline host timing and gate power estimates measure separate properties. The live throughput and rework gates determine default enablement.
