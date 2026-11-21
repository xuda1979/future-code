# E5 VERDICT: WIN — cost gates + native watchdog shipped

**Question:** Does the native CostGate block expensive actions without
dry-run receipts (where no gate exists in the baseline), match the
guardian's stall detection, and keep watchdog state across restart?

**Arms:** A = hand-written guardian loop (spawn + read + compare).
B = CostGate receipts + recordProgress/stalled.

## A/B table (results.json; 100 expensive-action attempts, stall-window checks)

| Metric | A (baseline) | B (treatment) |
|---|---|---|
| Expensive actions that ran with no dry-run gate | **100/100** (no gate exists) | **0/100 blocked** |
| Expensive actions admitted after fresh passing receipt | 100/100 (nothing checked) | 100/100 |
| Stall check cost per iteration | 12.15 ms (spawn sh + read) | **0.07 ms in-process (~160×)** |
| Stall detected within one window | yes (by loop construction) | yes |
| Watchdog state survives supervisor restart | no (guardian is process state) | **yes** |

## Why it ships

- Pre-declared bar: watchdog fires within one check interval with 0 missed
  stalls; gate blocks expensive actions without dry-run receipt 100% of the
  time. Treatment: 100/100 blocked without receipts, 100/100 admitted with
  fresh passing receipts, stalls detected within the window, state survives
  restart — clears every bar.
- The decisive delta is enforcement: in the baseline the "local prover gate
  before burning NPUs" simply does not exist — all 100 expensive attempts
  run. The treatment makes the cheap-dry-run-before-expensive-action rule
  structural (receipt must exist, must have passed, must be fresh), while
  never blocking cheap/moderate actions.
- Parity preserved: with receipts recorded, every expensive action still
  runs — the gate adds a precondition, not friction on legitimate work.
- The native watchdog replaces the guardian's spawn-per-check with an
  in-process read (12.15ms → 0.07ms) and, critically, persists progress
  markers so a restarted supervisor inherits the stall clock instead of
  resetting it.
- Correctness parity: foundry gate green (`tests/foundry/durable-cost-gate.test.ts`,
  7/7 with real node v22.16.0).

## Change

- `src/harness/foundry/swarm/durable/costGate.ts`: CostGate — cost classes,
  dry-run receipt ledger (StateStore-backed), admit() with staleness window,
  recordProgress/stalled watchdog.
- `tests/foundry/durable-cost-gate.test.ts`: 7 tests.
- Domain-free: "expensive" is a cost class, not an NPU reference; receipts
  and progress markers are caller-defined data.
