# E3 VERDICT: WIN — durable worker registry shipped

**Question:** After a supervisor kill -9, does the durable WorkerRegistry
reconstruct the fleet, detect stale workers within one heartbeat window, and
show every output tail where markdown+ps reconstruction cannot?

**Arms:** A = keepalive.md parse + `ps`. B = `WorkerRegistry`
(StateStore-backed).

## A/B table (results.json; 12 workers, 1000ms heartbeat window, torn-tail crash simulation)

| Metric | A (baseline) | B (treatment) |
|---|---|---|
| Fleet reconstruction after kill -9 | correct (clean parse) | correct |
| Torn-tail crash safety | mis-parse risk on torn last line (regex silently skips) | **torn tail discarded + healed on load** |
| Stale detection (6 truly stale) | 6/6 | 6/6 |
| Per-worker purpose fidelity | 12/12 | 12/12 |
| Output tails visible to a restarted supervisor | 0/12 (ps shows pids, not output) | **12/12** |
| Heartbeat visibility (last-beat age per worker) | only by re-parsing full file | **health() gives ageMs per worker** |

## Why it ships

- Pre-declared bar: registry survives kill -9, stale detection ≤ heartbeat
  window, restart re-attach shows last heartbeat + output tail for 100% of
  registered workers. Treatment: survives, 6/6 stale within window, 12/12
  tails — clears every bar.
- The decisive measurement is visibility, not detection parity: both arms
  can compute staleness from a clean file, but only the registry carries
  each worker's output path and purpose through the restart, so the
  restarted supervisor (or a second observer) is not blind to what workers
  are doing. The baseline's `ps` arm shows process existence, never output.
- Torn-tail crash safety is structural: the store detects the partial tail
  and heals; the markdown baseline depends on the parser happening to skip
  the bad line (mis-parse risk when the torn fragment matches the regex).
- The registry records state only — no spawn, no kill, no scheduling — so
  it adds no liveness authority, just durable visibility.
- Correctness parity: foundry gate green (`tests/foundry/durable-workers.test.ts`,
  5/5 with real node v22.16.0).

## Change

- `src/harness/foundry/swarm/durable/workers.ts`: WorkerRegistry —
  register/heartbeat/finish lifecycle, restart-surviving StateStore
  persistence, health() with stale + ageMs, output-tail retrieval, name/
  purpose validation.
- `tests/foundry/durable-workers.test.ts`: 5 tests.
- Domain-free: workers are named records with heartbeats; no NPU/process
  specifics in module code (spawn/kill deliberately out of scope).
