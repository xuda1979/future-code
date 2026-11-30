# Durable Coordination Substrate — Development Plan (2026-11-21)

Branch: `harness-durable-substrate-20261121` (from `llm-posttraining-adapter-20261121`)

## Origin

A reflection on a two-week 8-NPU training effort found 13/20 commits were
harness-infrastructure fixes, not algorithm progress. Users rebuilt persistence
and coordination out of shell loops + append-only markdown (STATUS.md 3MB,
bugqueue.md 772KB, hand-written guardian.md/keepalive.md/deploywatch.md)
because Future Code offered no durable substrate. Each design gap below maps
one observed failure to one primitive the harness lacks. We implement each as
a standalone, domain-generic module under
`src/harness/foundry/swarm/durable/` — no scheduler, no background LLM, no
network beyond localhost, no acceptance authority — and ship only what wins a
pre-declared A/B experiment vs the hand-rolled baseline it replaces.

Governing rules (from memory + AGENTS.md):
- Every change must win an A/B experiment vs no-change; no obvious advantage
  = don't ship.
- Core stays domain-generic; every lesson/state record is project data.
- Synthetic stress tests measure harness behavior only, never evidence of
  live-LLM productivity.
- Gates: `node scripts/test-swarm.mjs` (standing 921-test foundry suite),
  `node scripts/test-foundry.mjs`, `node scripts/test-resilience.mjs`,
  `node scripts/test-correctness.mjs` with `~/.nvm/versions/node/v22.16.0/bin`
  prepended (bare `node` is a bun shim).

## Design gaps → experiments

| # | Observed failure | Gap | Experiment | Module |
|---|---|---|---|---|
| 1 | "everything ran through me in-session"; workers were shell-loop pollers | no durable substrate / queryable state | E2 | `stateStore.ts` |
| 2 | over-polling wedged exec queue (8–44 pending) | polling is the only monitoring idiom | E4 | `watches.ts` |
| 3 | deploy push silently corrupted trainer (315000 vs 315205 bytes); env dump dropped URL at `&` | no verified transfer; no shell lint | E1 | `transfer.ts` + `shellLint.ts` |
| 4 | "no local prover gate before burning NPUs"; hand-written trip-wires | no cost model / pre-flight gates | E5 | `costGate.ts` |
| 5 | "Agent tool kept flapping on/off" | subagent lifecycle invisible, no resume | E3 | `workers.ts` |
| 6 | dozens of "context trimmed" notices; lost track of created docs | no artifact ledger surviving compaction | E7 | `artifacts.ts` |
| 7 | session-scoped task lists rebuilt as markdown queue | no persistent named queues | E6 | `queue.ts` |

## Per-experiment template

Each E follows the repo template:
`experiments/durable-substrate-20261121/e{n}-{topic}/` with `bench.mjs`
(deterministic runner writing `results.json` with schema/question/arms/rows/
summary), `results.json`, `VERDICT.md` (verdict in title: WIN shipped /
NO-SHIP / NOT TAKEN; A/B table; why-it-ships or why-not per the rule).

Pre-declared ship bars (must clear ALL: measured win on target metric,
correctness parity, foundry gate green):

- **E1 verified transfer + shell lint**: bench plants N=200 corruptions
  (truncation, bit-flip, chunk-boundary) into simulated deploy pushes.
  Baseline = plain `writeFileSync` + no lint. Ship bar: ≥99% corruption
  detection (baseline ~0%), zero false rejects on 1000 clean transfers
  (1000/1000), lint flags ≥90% of planted unsafe shell lines
  (unquoted `&`/`|`, length divergence) with ≤5% false-positive rate on a
  clean corpus.
- **E2 queryable state store**: baseline = grep-scan of a 3MB markdown
  append-log for the latest record matching a key (the STATUS.md idiom).
  Ship bar: ≥10× faster latest-record lookup at equal correctness
  (misses = 0 on both arms), atomic write so a torn write never corrupts
  (baseline: kill -9 mid-append leaves a half line that breaks naive parse).
- **E3 durable worker registry**: baseline = reading worker liveness from
  scattered markdown + `ps` reconstruction. Ship bar: registry survives
  process kill -9 (workers restorable to identical state), stale-worker
  detection ≤ heartbeat interval (baseline: never), restart re-attach shows
  last heartbeat + output tail for 100% of registered workers.
- **E4 watches with push + backpressure**: baseline = sleep-loop poller
  detecting file mtime change. Ship bar: ≥3× lower detection latency at
  ≥10× fewer filesystem syscalls (measured), runaway producer throttled and
  visible (dropped-event counter) while baseline poller wedges unboundedly.
- **E5 cost gates + watchdog**: baseline = hand-written guardian loop
  (spawn + sleep + read file). Ship bar: native watchdog fires alert within
  one check interval of no-progress (equal correctness: 0 missed stalls),
  gate blocks expensive action without dry-run receipt 100% of the time
  (baseline: relies on user remembering).
- **E6 persistent named task queues**: baseline = markdown queue rewritten
  whole-file on every claim (the bugqueue.md idiom). Ship bar: claim
  operation is atomic under 16 concurrent claimers (0 double-claims;
  baseline whole-file rewrite shows >0 under same concurrency), queue
  survives restart with identical pending set, lookup O(1) via index vs
  O(n) full-file parse.
- **E7 artifact ledger**: baseline = scanning session transcript JSONL for
  the turn that created a document (the compaction failure). Ship bar:
  ledger lookup O(1) after simulated compaction with 100% recall of created
  artifacts (baseline: transcript scan finds 0 once the turn is compacted
  away), size overhead ≤ 4KB per 100 artifacts.

## Non-goals

- No new CLI commands, no tool-surface wiring, no settings.json changes in
  this arc — primitives + tests + benches first; wiring is a follow-up arc
  gated on the primitives shipping.
- No domain knowledge: no NPU/training/deploy specifics anywhere in module
  code; benches simulate failures generically (byte corruption, mtime
  changes, stalls).
- No 3-tier router, no scheduler changes, no background LLM loops.
- Does not replace the existing Task tools v2 or memdir — those stay; this
  substrate serves the swarm/foundry runtime and is reusable by the app.

## Order

E1 → E2 → E3 → E4 → E5 → E6 → E7 (transfer first: E3/E5/E6 persist their
state via E2's store and E1's atomic write; each experiment ships or is
reverted independently). Final step: register tests in
`scripts/test-swarm.mjs`, run all four gates, record verdicts, commit winners
with measured numbers in the message.
