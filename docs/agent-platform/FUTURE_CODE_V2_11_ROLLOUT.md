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
| `sharedContractPins` | Combine tracked build inputs, declared pins and shared TypeScript, Python and HDL dependencies. Serialize potential writers for unresolved edges. Stage pin recovery from the last durable patch, assign one scoped owner, and issue fresh fences to waiting siblings. |
| `crystallization.mode` | Shadow records decisions. Enforce narrows source inventory and enables pinned same-input checks and incremental verification pricing. `inspection.enabled` is false in this profile. |
| `retrieval.exactPathHints` and `retrieval.index` | Rank bounded source results, add matching-blob symbol hints and optional local producer slices, and audit reachability and clone dispositions before integration. |
| Check `failToPass` and `traceTriage` | Seal the red witness and optional pinned test overlay before production writes. Verify candidate and integrated behavior. Trace triage records misses and child coverage, and any suspected flake still needs a required independent result. |
| `layout` | Bind report-only or enforce mode to the tracked layout policy and exact integrated tree. |
| `intake` and `compactRouting` | Resolve scoped ambiguity before freezing the objective. An optional stateless compact route stages a mechanical edit and rechecks it before publishing a typed host update. |
| `capabilityBroker` and declared recipe admission | Present bounded, versioned Tier A cards. Reuse an accepted workflow after independent dry replay and exact validation of its typed input, TypeScript or Python slots. |

The scheduler remains the commit point for independent task acceptance. The objective waits for integrated evidence. Worker checks retain current input and receipt bindings. Sealing blocks provider reply and tool result publication for that worker. Transient failures consume a verifier-only allowance on the same CAS. A durable dispatch intent and returned report receipt bind each verifier generation before the next decision.

## Pricing and evaluation

The pricing profile pins a positive uncached input rate. Cache hits, writes and output are relative to that rate. Uncached input includes historical re-prefill where the provider reports those tokens as uncached. Cost records keep missing billing coverage visible. Verification time and prefill latency use token equivalents per second. Expected early local repair enters continuation at its local cost. The 8- and 16-second boundary fixture uses a 730.62-token expected saving.

```sh
python3 experiments/crystallization/compare.py --trials 3000 --seed 20261129
python3 -m unittest discover -s experiments/v2_11 -v
node --experimental-strip-types experiments/v2_11/warm_dispatch.mjs /path/to/f679ab6-checkout
python3 experiments/v2_11/trials.py pairs.json --confirm
python3 scripts/layout-report.py --base f679ab6 --candidate HEAD --policy-revision HEAD
```

For matched trials, fix three task strata, the independent root acceptance criterion and the deadlines before confirmation. Use independent project pairs for the completion gates and group related observations by project for throughput intervals. Root non-completion receives the entire deadline for throughput. Completion gates use exact rational arithmetic and a pooled guard for heterogeneous harm rates. The simulated policy comparisons and power figures are planning evidence.

## Offline long-job replay

The same pinned seven-gate workload completed in **494.738 seconds** with all checks passing. Both controllers reopened SQLite and encountered the same injected transport interruption. They received identical terminal replies under one original job key at `(attempt, sequence) = (0, 8)`. The baseline rejected the reply with `INVALID_JOB_REPLY`. The patched controller persisted `SUCCEEDED` after one backend launch. This fixture measures recovery correctness.

The HACT hydration fixture verified the actual 53 parts and restored 522 files from an external cache. The packaged transport is 31,147,173 bytes. The immutable Release transport pins the repository, release and asset IDs, tag, byte count, SHA-256, and authoritative index hash. The evidence workflow selects it when the checkout contains the approved release record.

## Rollout gates

| Area | Evidence available | Gate still open |
| --- | --- | --- |
| Step 1A | Local and worker-RPC Linux PID namespace certification, shared repair and retry fixtures, and the matched seven-check job replay. | Delegated cgroup and exclusive-access macOS containment validation and deployed-runner fault tests. |
| Step 1B | Shared barrel and include discovery, selective serialization, atomic owner and eviction fixtures, and append-only primary prompt tests. | Deployment testing and the separate dependency-inspection canary. |
| Steps 2 and 3 | Exact-path and rooted symbol hints, local slices, tracked hygiene dispositions, pinned overlays and trace classification fixtures. | Live trace coverage on a runner permitting syscall tracing and calibration on representative native checks. |
| Step 4A | Integrated layout checks, pending and resolved intake, compact staged edits, and verified archive packaging. | Immutable Release publication and regeneration of the post-migration checkout inventories. |
| Step 4B | Correlated card search, grant checks, accepted workflow registration, typed variant staging and scoped fallback. | Live adapter promotion and held-out evidence on the pinned workload. |
| Default enablement | Exact paired inference and a 500-pair offline host-latency harness. | Matched live pilots and confirmatory cohorts, 72-hour and 168-hour continuity runs, NPU continuation and external holdout scores. |

Run the opt-in profiles with fresh roots and independently accepted tasks. The offline host timing and gate power estimates measure separate properties. The live throughput and rework gates determine default enablement.
