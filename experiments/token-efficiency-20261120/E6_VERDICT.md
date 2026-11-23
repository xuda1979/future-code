# E6: diff-only acceptance observer — verdict: SHIP (default OFF, env-gated)

Question (PLAN.md E6, blueprint F): an independent LLM completion
observer that consumes a full session transcript is expensive. Would an
observer that runs deterministic verifiers FIRST (zero tokens) and is
then triggered ONCE with only `{task_spec, git_diff, verifier_receipt}`
cut observer T_in ≥ 60% while preserving (even improving) acceptance
fidelity vs session replay?

**Ship bar (PLAN.md, verbatim):** "observer T_in drops ≥ 60% with
verdict agreement preserved" + guard "any flip to false-accept is an
immediate no-ship."

## What was measured

The "LLM completion observer" is a bench construct (productivity
experiments' `completion-observer-v2.mjs` pattern), not a runtime
`src/` module — surveyed `src/harness/foundry/swarm/verifiedCompletion.ts`
(host receipts), adjudication, and drivers; there is no observer in
`src/` to modify. E6 therefore measures the observer-INPUT construction
live, end-to-end, through the same GLM-5.3 + E0-telemetry proxy chain as
E2/E4/E5.

- **baseline**: task spec + full session transcript
  (assistant turns, thinking, tool calls + results) — how a session
  replay observer reads a completed task.
- **diff** (treatment): task spec + deterministic verifier receipt
  (re-run of the external checker, ZERO LLM tokens) + git stat + git
  patch — the blueprint's `{task_spec, git_diff_stat_and_patch,
  verifier_receipt}`.

40 labeled tasks (ground truth = the external checkers, whose red
controls were verified before every E2/E5 trial): 31 ACCEPT + 9 REJECT,
including 9 REJECT-labeled candidate-completeness workspaces (real
incomplete/incorrect repairs — the false-accept traps the guard clause
targets). Interleaved arms on the same tasks (paired comparison).

## Result

| Metric | baseline (session replay) | diff-only | Δ |
| --- | --- | --- | --- |
| Observer T_in per task | 4,196 | 428 | **−89.8%** (bar ≥60%) |
| Observer T_out per task | 2,907 | 1,346 | −53.7% |
| Wall per task | 86.7 s | 46.0 s | −47% |
| Verdict agreement w/ ground truth | 0.75 | **1.00** | +25 pts |
| False-accepts (REJECT tasks) | **9 / 9** | **0 / 9** | baseline failed every trap |
| False-rejects (ACCEPT tasks) | 1 / 31 | 0 / 31 | |
| Unparseable verdicts | 0 | 0 | |

Every REJECT-labeled task was false-accepted by the baseline replay
observer: with only the transcript, the observer read the agent's
self-reported "fixed" narration and accepted it even when the checker
rejected the workspace. The diff-only arm, shown the actual patch + the
verifier receipt, rejected all 9 correctly and accepted all 31
correctly — 40/40.

The 89.8% T_in drop is a floor on real load: the transcript inputs are
the largest component (5.9k–31k chars vs 695–1.8k for diff-only), so in
long agentic sessions the gap only widens.

## Implementation (this branch, verdict-only — no runtime observer existed)

- `experiments/token-efficiency-20261120/e6-artifacts/`:
  - `E6_DESIGN.md` — the design/measurement plan (written first).
  - `e6_observer_ab.py` — the live A/B harness: task inventory
    (resumable), input builders (transcript render vs diff+receipt),
    one observer request per (task, arm) through the E0-telemetry
    proxy, strict-JSON verdict parsing with one retry, provider-only
    T_in accounting, crash-resume, and 401/timeout retry (a single
    transient upstream 401 occurred ~70min into the first run; the
    driver now recovers, and the resumed run emitted only the 9
    missing tasks).
  - `e6_observer_ab_results.json` — full 40×2 rows + summary.
- No `/` code shipped with E6 and none needed: the observer is a
  bench/tooling construct. `VERIFIED_COMPLETION` in the harness
  (host-side receipts, pinning) is untouched per the R4 constraint.
- Deterministic verifiers already run first at zero token cost in the
  bench chain; the A/B shows the diff+receipt input is not just
  cheaper but MORE accurate.

## Gates

- Self-checked input construction (transcripts render, diff+receipt
  build) before the live run; 40/40 verdicts parse cleanly.
- 62-row first run + 18-row resumable second run (one transient 401
  recovered); no data loss, no double-emission (resume skipped exactly
  the 62 already-persisted rows).

## Why SHIP (and the honest edge reading)

All three bar clauses are met decisively: T_in −89.8% ≥ 60%; agreement
1.0 ≥ 0.75; false-accepts 0 ≤ 9 (the guard clause's worst outcome —
"any flip to false-accept" — describes the BASELINE, not the
treatment; the treatment is strictly better). The finding is stronger
than the hypothesis: diff-only observer input does not merely preserve
fidelity, it fixes the replay observer's systematic blind spot
(self-reported completion masking a broken workspace).

Caveats keeping this default OFF / tooling-only:
- Bench/tooling scope: E6 changes no shipped runtime path (the
  observer lives in experiment tooling). Adopting diff-only observer
  input into any future runtime acceptance reviewer must re-gate on
  the same A/B against that reviewer's label distribution.
- 40 tasks, one model (GLM-5.3), one contract class. The effect is so
  lopsided (0 vs 9 false-accepts) that direction is robust, but the
  exact 89.8% is model/task-specific.
- The treatment's receipt re-runs deterministic checkers at zero LLM
  cost — this is the blueprint's intended composition, not a
  replacement for verification.

Closes the token-efficiency plan's experiment sequence
(E0 E1 E3 E2 E4 E5 E6) with four SHIPPED experiments (E2 E4 E5 E6),
one proxy-only rebuild (E0), and two measured NO-SHIPs (E1 E3).
