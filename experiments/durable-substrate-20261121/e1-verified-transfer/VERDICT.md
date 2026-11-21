# E1 VERDICT: WIN — verified transfer + shell lint shipped

**Question:** Does verified chunked transfer + shell lint beat size-check-only
+ no lint at catching silent corruption (the 315000-vs-315205 class) without
false rejects?

**Arms:** A = plain write + size check only, no lint. B = `chunkPayload` +
`verifyChunks` / `verifiedWrite` + `lintShellCommand`.

## A/B table (results.json, 200 planted corruptions, 1000 clean transfers)

| Metric | A (baseline) | B (treatment) |
|---|---|---|
| Corruption detection rate | 50% | **100%** |
| — truncate / grow (length-changing) | 50/50, 50/50 | 50/50, 50/50 |
| — bit-flip / zero-fill (silent, same length) | **0/50, 0/50** | **50/50, 50/50** |
| False rejects on 1000 clean transfers | 0 | 0 |
| Lint recall on 10 planted unsafe lines | n/a (no lint) | **100%** |
| Lint false-positive rate on clean corpus | n/a | **0%** |

## Why it ships

- Pre-declared bar was ≥99% corruption detection, zero false rejects on 1000
  clean transfers, lint recall ≥90% with ≤5% false positives. Treatment:
  100% / 0 / 100% / 0% — clears every bar.
- The decisive class is exactly the observed failure: silent same-length
  corruption (bit-flip, in-place zero-fill) that a size check can never see
  and per-chunk sha256 always catches.
- Atomic temp+rename with read-back verify means a failed transfer leaves no
  destination file and no temp litter (tested: kill-mid-write simulation).
- Zero false rejects at 1000 clean transfers: verification never blocks a
  good transfer, so there is no usability tax.
- Correctness parity: foundry gate green (`tests/foundry/durable-transfer.test.ts`,
  10/10 with real node v22.16.0).

## Change

- `src/harness/foundry/swarm/durable/transfer.ts`: chunkPayload,
  verifyChunks, verifiedWrite (atomic + read-back verify), verifyFile,
  firstDivergence.
- `src/harness/foundry/swarm/durable/shellLint.ts`: lintShellCommand
  (quote-aware scanner, heredoc-aware, unquoted `&`/`|`/`;`/`$`, length
  divergence), shellQuote, safeEnvDump.
- `tests/foundry/durable-transfer.test.ts`: 10 tests.
- Domain-free: bytes are bytes; failure classes are generic (truncation,
  bit-flip, boundary, insertion), no NPU/deploy specifics in module code.
