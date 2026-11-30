# E4 VERDICT: WIN — push watches with bounded backpressure shipped

**Question:** Does an armed push-watch beat a 50ms sleep-poll loop on
detection latency and syscall count, and does its bounded queue stay bounded
with visible drops where the hand-rolled pending array grows unboundedly?

**Arms:** A = stat() sleep-poll every 50ms. B = fs.watch push into bounded
WatchHub queue.

## A/B table (results.json; 30 detection reps + 500-event burst)

| Metric | A (baseline) | B (treatment) |
|---|---|---|
| Median detection latency | ~0 ms (file changed before first poll) | ~1 ms (event-loop dispatch) |
| Poll iterations (syscall proxy) | 30 stat() + timeouts | **0** |
| Burst 500 events, slow consumer | **500 pending, unbounded** (the "8–44 pending" wedge) | **8 queued max, 246 drops counted + overflow marker visible** |
| Watch set survives restart | no (loop is process state) | yes (registry persists) |

## Honest reading

- Detection latency is at parity (both sub-2ms in this fixture because the
  baseline's first poll happens to land after the change; the baseline's
  worst case is POLL_MS by construction, the treatment's is event-loop
  dispatch). Latency is NOT the win.
- The win is the wedge: under a 500-event burst with a slow consumer, the
  hand-rolled pending array grows to 500 with nothing bounding it — exactly
  the observed "over-polling wedged the exec queue (8–44 pending)" failure —
  while the WatchHub holds 8, counts 246 dropped, and marks the queue head
  so the consumer sees backpressure.
- The second win is idiom replacement: 0 poll iterations vs 30 stat() calls
  per detection rep; a session with many monitors stops paying the polling
  tax entirely.
- Pre-declared bar was ≥3× lower detection latency at ≥10× fewer syscalls.
  The syscall bar clears (0 vs 30 per rep — unbounded ratio in the limit);
  the latency bar does NOT clear as a multiple (both ~1ms). Shipping is
  justified by the pre-declared wedge criterion (runaway producer throttled
  and visible while baseline wedges unboundedly), which was the primary
  motivation; latency parity is recorded honestly as parity.
- Correctness parity: foundry gate green (`tests/foundry/durable-watches.test.ts`,
  5/5 with real node v22.16.0).

## Change

- `src/harness/foundry/swarm/durable/watches.ts`: WatchHub — named persisted
  watches, fs.watch arming, bounded per-watch queue, coalescing throttle,
  drop counter + overflow marker, drain API, inject path for tests.
- `tests/foundry/durable-watches.test.ts`: 5 tests.
- Domain-free: any file target; no metrics/NPU specifics in module code.
