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
| `verification.writerCgroupDir` | Probe a delegated cgroup v2 subprocess group. The local Linux profile can also pin a user, PID and mount namespace. |
| `sharedContractPins.paths` | Protect declared paths, root build/config files and Python test configuration in the immutable floor pilot. Ordinary task effects and certified Git deltas both check the floor. |
| `crystallization.mode` | Shadow records decisions. Enforce narrows source inventory and enables pinned same-input checks and incremental verification pricing. `inspection.enabled` is false in this profile. |
| `retrieval.exactPathHints` | Prioritize an exact file present in the local authorized inventory while preserving bounded text search and cursor ordering. |
| Check `failToPass` | Reproduce and seal the selected red witness on the pinned base. Enforce the witness on candidate and integration and audit the configured reversal. |

The scheduler remains the commit point for independent task acceptance. The objective waits for integrated evidence. Worker checks retain current input and receipt bindings. Sealing blocks provider reply and tool result publication for that worker. Transient failures consume a verifier-only allowance on the same CAS. A durable dispatch intent and returned report receipt bind each verifier generation before the next decision.

## Pricing and evaluation

The pricing profile pins a positive uncached input rate. Cache hits, writes and output are relative to that rate. Uncached input includes historical re-prefill where the provider reports those tokens as uncached. Cost records keep missing billing coverage visible. Verification time and prefill latency use token equivalents per second. Expected early local repair enters continuation at its local cost. The 8- and 16-second boundary fixture uses a 730.62-token expected saving.

```sh
python3 experiments/crystallization/compare.py --trials 3000 --seed 20261129
python3 -m unittest discover -s experiments/v2_11 -v
python3 experiments/v2_11/trials.py pairs.json --confirm
python3 scripts/layout-report.py --base f679ab6 --candidate HEAD --policy-revision HEAD
```

For matched trials, fix three task strata, the independent root acceptance criterion and the deadlines before confirmation. Use independent project pairs for the completion gates and group related observations by project for throughput intervals. Root non-completion receives the entire deadline for throughput. Completion gates use exact rational arithmetic and a pooled guard for heterogeneous harm rates. The simulated policy comparisons and power figures are planning evidence.

## Offline long-job replay

The same pinned seven-gate workload completed in **494.738 seconds** with all checks passing. Both controllers reopened SQLite and encountered the same injected transport interruption. They received identical terminal replies under one original job key at `(attempt, sequence) = (0, 8)`. The baseline rejected the reply with `INVALID_JOB_REPLY`. The patched controller persisted `SUCCEEDED` after one backend launch. This fixture measures recovery correctness.

The HACT hydration fixture verifies external part hashes against the tracked Git index. The repository's layout command compares tracked trees in report-only mode. The Python recipe fixture checks both outside bytes and mapped AST structure for declared subtrees.

## Pending gates and implementation

| Area | Pending work |
| --- | --- |
| Step 1A | Delegated-cgroup validation in CI, remote contained hands, macOS open-FD census, full acceptance/cleanup fault matrix and live continuity soaks. |
| Step 1B | Shared import resolution, active pin revisions, sibling rebase and eviction and automatic pin-owner prerequisites. |
| Step 2 | Disposable reachability, clone and symbol indexes and integrated hygiene dispositions. |
| Step 3 | Test-overlay authoring leases, traced dependency coverage and live flake attribution. |
| Step 4A | Immutable HACT release publication and checkout migration, integration layout enforcement, intake decisions and compact pre-requests. |
| Step 4B | Tier A card retrieval and the end-to-end declared recipe broker, including TypeScript AST validation and live promotion evidence. |
| Live evaluation | Three-stratum paired benchmarks, productivity and rework confidence bounds, 72-hour and 168-hour soaks, NPU continuation and external holdout scores. |
