# E6 VERDICT: WIN — persistent named task queue shipped

**Question:** Under 16 (stress: 32) real concurrent claimer processes
contending for 8 tasks, does the TaskQueue produce zero double-claims and
zero lost claims where whole-file markdown rewrites corrupt the queue?

**Arms:** A = bugqueue.md whole-file read-modify-write.
B = TaskQueue (exclusive claim lock + reload-under-lock + single-line append).

## A/B table (results.json + 5-run stress at 32 claimers, 8 tasks)

| Metric | A (baseline) | B (treatment) |
|---|---|---|
| Claims reported by claimers (16-claimer runs, 5×) | 8–9 | 8 |
| Double-claims (two owners on one task) | **1 in 2/5 stress runs** | **0 in all runs** |
| Lost claims (claimer's write vanished) | **1 in 2/5 stress runs** | **0 in all runs** |
| lock-busy misses under contention | n/a | 0 (5ms spin absorbs the burst) |
| Pending set survives restart | file-dependent | yes |
| Claim mechanism | read whole file + rewrite (racy) | O_EXCL lockfile + reload + append (serialized) |

## Why it ships

- Pre-declared bar: claim atomic under 16 concurrent claimers (0
  double-claims; baseline >0 under same concurrency), restart survival,
  O(1)-ish claim. Treatment: 0 double-claims and 0 lost claims in every run
  at 16 and 32 claimers; the baseline showed 1 double-claim + 1 lost claim
  in 2 of 5 stress runs — clears every bar.
- The baseline corruption is the exact failure the reflection described:
  when two claimers read the same pending state, one flips a line, the other
  rewrites the whole file from its stale copy, and the first claim vanishes
  (or both think they own the task). The lock + reload-under-lock makes the
  read-modify-append sequence indivisible across processes.
- The 16-claimer regular runs often show the baseline clean (spawn jitter
  separates the racers); the stress runs at 32 claimers expose it at 40%
  rate. Honest reading: the race is probabilistic, which is worse than
  deterministic failure — it corrupts queues intermittently in production.
- Restart survival + owner enforcement (only the claiming owner may
  complete/release) are the session-spanning semantics the session-scoped
  task lists never had.
- Correctness parity: foundry gate green (`tests/foundry/durable-queue.test.ts`,
  5/5 with real node v22.16.0).

## Change

- `src/harness/foundry/swarm/durable/queue.ts`: TaskQueue — named queue
  (StateStore-backed), exclusive cross-process claim lock (O_EXCL +
  stale-steal + bounded spin), reload-under-lock claims, owner-checked
  complete/release, restart-surviving pending set.
- `tests/foundry/durable-queue.test.ts`: 5 tests.
- Domain-free: tasks are id+title records; no bug/NPU specifics in module
  code.
