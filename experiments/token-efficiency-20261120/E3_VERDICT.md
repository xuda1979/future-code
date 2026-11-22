# E3: composed-exploration system-prompt directive — verdict: NO-SHIP (round trips +16%, adoption erratic)

Question (PLAN.md E3): would a bounded system-prompt directive telling the
model to compose multi-step exploration into single chained Bash pipelines
(instead of iterating one Grep/Read call per step) cut round trips N and
context growth enough to reduce T_in — without hurting completion?

## Method (`e3_live_ab.py`, 12 live runs in `e3-artifacts/live-run1/`)

Implementation (preserved as `e3_implementation.patch`, applied then
reverted): one `getComposedExplorationSection()` block in
`src/constants/prompts.ts`, env-gated by `FUTURE_CODE_COMPOSED_EXPLORATION`
(inert when unset), registered as `systemPromptSection('composed_exploration')`
after `summarize_tool_results`. Nothing else changed.

The harness ran the real `future-code` binary against the live upstream
(GLM-5.3) through the telemetry proxy, 3 reps × 2 arms × 2 tasks, arms
interleaved off/on per rep so upstream drift hits both equally:

- **Primary task** — R2's foundry question: "list the files that call
  `invariant(` more than 20 times, with the call count and whether the file
  imports `digest`", ground truth computed locally (20 files, with counts
  and `importsDigest` flags). Metric: round trips (the lever E3 targets).
- **Control task** — E4's 6-step failing-tests diagnostic (recall guard:
  12 recall strings across bun/pytest/chip_fail/notes). This task has no
  multi-step search pattern, so the directive should be inert here.

`--bare` was deliberately NOT used: it sets `FUTURE_CODE_SIMPLE=1`, which
makes `getSystemPrompt` early-return before `dynamicSections`, so the E3
section would never reach the model. Telemetry = proxy JSONL provider usage
fields (`usage_source=="provider"`), zero estimated records (12/12 runs).
Retry-once rule for transport failures was never needed.

## Result: completion parity held, but round trips went UP 16%

Primary task, per rep (round trips / tool uses / T_in / T_out / wall / correct):

| rep | off | on |
| --- | --- | --- |
| 1 | 24 rt, 9 tools, 219209 in, 4132 out, 114.2s, correct | 8 rt, 2 tools, 69733 in, 8758 out, 198.8s, correct |
| 2 | 19 rt, 7 tools, 140332 in, 1954 out, 53.5s, correct | 19 rt, 8 tools, 141801 in, 2223 out, 60.5s, correct |
| 3 | 13 rt, 5 tools, 114045 in, 1299 out, 39.6s, WRONG | 38 rt, 12 tools, 288853 in, 6250 out, 165.3s, correct |
| **mean** | **18.67 rt, 473586 in, 7385 out, 69.1s, 2/3** | **21.67 rt, 500387 in, 17231 out, 141.5s, 3/3** |

Control task, per rep (round trips / T_in / T_out / wall / recall):

| rep | off | on |
| --- | --- | --- |
| 1 | 16 rt, 168469 in, 1386 out, 47.7s, 7/12 | 18 rt, 169091 in, 1039 out, 41.1s, 7/12 |
| 2 | 17 rt, 143218 in, 1144 out, 41.8s, 7/12 | 16 rt, 168612 in, 1263 out, 45.1s, 7/12 |
| 3 | 18 rt, 168486 in, 1093 out, 44.5s, 7/12 | 15 rt, 168229 in, 951 out, 43.8s, 7/12 |
| **mean** | **17.0 rt, 480173 in, 3623 out, 44.7s, 21/36** | **16.33 rt, 505932 in, 3253 out, 43.3s, 21/36** |

Completion parity: exit 0 on all 12 runs; control recall identical
(21/36 both arms, same 7/12 per rep); file score 0.98 → 1.0; primary
correct 2/3 off vs 3/3 on. No feature was broken — the directive just
does not save tokens.

## Why this is NO-SHIP (experiment-gated rule)

PLAN.md E3 ship bar, verbatim: "Ship if: round trips drop ≥ 25% with
completion parity. If adoption is nil (model ignores the directive), the
fallback is R2's constrained declarative 'explore' micro-tool — separate
experiment, not a fallback ship."

Measured against the bar:

- **Round trips: +16.1%, not −25%.** The pre-coded ship_check recorded
  `primary_round_trip_drop_pct: -16.1, meets_bar: false` (the sign means
  round trips rose). T_in +5.7% (473586 → 500387), T_out +133%
  (7385 → 17231), wall 2× (69.1s → 141.5s).
- **Adoption is not nil — it is erratic, which is worse for shipping.**
  On-arm round trips were 8 / 19 / 38 across reps (off: 24 / 19 / 13).
  Rep 1 shows near-perfect compliance (8 rt, T_in −68% vs off rep 1);
  rep 2 is neutral (19 vs 19); rep 3 overshoots catastrophically (38 rt,
  T_in +153%, the model re-composing and re-verifying one pipeline after
  another). A directive whose effect sign flips rep-to-rep has no
  reliable expected saving; the mean points the wrong way.
- **The T_out and wall regressions are inherent to the mechanism, not
  noise.** Composed pipelines push per-call output up (the model writes
  long chained commands and re-reads their output); rep 1's on-arm wall
  (198.8s, the slowest run of the whole experiment) came from few but
  very long calls. Token efficiency is not just T_in.
- The control task confirms the directive is not harmful where it does
  not apply (rt 17.0 → 16.33, recall identical) — but a change that is
  inert on one task and sign-unstable on its target task has no measured
  advantage to ship.

Per the experiment-gated rule, no obvious advantage means don't ship:
the source was reverted after evidence preservation. R2's constrained
declarative `explore` micro-tool remains a separate experiment candidate
(it changes the action space, not just the prose) — not a fallback ship.

## Harness note

The retry-once transport-failure rule was never exercised (12/12 clean).
Ground truth (20 files, calls, importsDigest flags) computed locally by
the harness; primary scoring compares file lists, counts, and flags
(file_score 0.98 off = one count mismatch in rep 3's wrong answer, 1.0
on). Evidence: `e3_live_ab_results.json` (decision artifact with
pre-coded ship_check), `live-run1/` (24 raw files: telemetry + CLI
stdout per run), `e3_implementation.patch` (the reverted change),
`e3_live_run.log` (console transcript, gitignored like E4's logs).
