# E2 VERDICT: WIN — queryable state store shipped

**Question:** Does the key-indexed StateStore beat grep-scanning a markdown
append-log at latest-record lookup, at equal correctness, while surviving
torn writes?

**Arms:** A = markdown append-log full-file scan (STATUS.md idiom). B =
`StateStore` key index `get()`.

## A/B table (results.json; 6.4MB markdown fixture, 60k records, 200 lookups)

| Metric | A (baseline) | B (treatment) |
|---|---|---|
| Median latest-record lookup | 24.21 ms | **0.006 ms (~4000×)** |
| Correctness (latest value returned) | 200/200 | 200/200 |
| Torn write (crash mid-append) | last record corrupted (`TORN_PARTIAL...` becomes the latest) | **discarded + healed; correct latest returned** |
| Log size for same data | 6.47 MB | 6.2 KB (after latest-per-key compaction) |

## Why it ships

- Pre-declared bar: ≥10× faster lookup at equal correctness, atomic/torn-safe
  writes. Treatment: ~4000× at 200/200 correctness, torn tail discarded and
  the log healed on load — clears every bar.
- The baseline corruption is the observed failure mode made structural: naive
  markdown parsing silently returns a half-written line as the latest state.
- The key index keeps only latest-per-key, so the "3MB STATUS.md" pattern
  collapses to bytes-per-live-key after compaction.
- Crash-safety: appends are single-line JSON (torn tail detectable);
  compaction/persist is temp + rename.
- Correctness parity: foundry gate green (`tests/foundry/durable-state-store.test.ts`,
  5/5 with real node v22.16.0).

## Change

- `src/harness/foundry/swarm/durable/stateStore.ts`: StateStore — append log
  + in-memory latest-per-key index, torn-tail discard + heal, compaction at
  4× slack, name/key validation, byte/record bounds.
- `tests/foundry/durable-state-store.test.ts`: 5 tests.
- Domain-free: keys are strings, values are JSON; no worker/NPU specifics in
  module code.
