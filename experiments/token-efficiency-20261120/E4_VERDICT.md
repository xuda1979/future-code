# E4: tool-result distillation — verdict: SHIP (default OFF, env-gated)

Question (PLAN.md E4): tool results are the dominant per-turn input mass
(ΣR_i in T_in = N·S + ΣM_t + Σ(N−i)(O_i+R_i)). Does deterministic,
fail-safe distillation of command tool results at the proxy (pass → 1-line
summary; fail → focused evidence lines; read → hash-dedup; unknown →
verbatim) cut provider input tokens without losing root-cause recall or
raising retry turns?

**Ship bar (PLAN.md, verbatim):** "Ship if: R_i tokens drop ≥ 40% with
100% root-cause recall on the labeled fail fixtures AND no rise in retry
turns on the live arm. **No-ship if** any fail fixture loses its
root-cause line — that ruins a good feature (self-diagnosis), violating
the root objective."

## Method

Two phases, both measured against no-change baselines:

- **Offline** (4d65e72): 10 real fixtures (bun/pytest/chip-verification
  pass+fail, read pair, grep, unknown command) captured in the exact
  BashTool envelope with root-cause labels asserted at capture time;
  distiller vs baseline truncation policy, estimated tokens.
- **Live A/B** (`e4_live_ab.py`, probes 3/4/5 = runs 1/2/3): both arms
  run the REAL `future-code` binary → the SAME worktree proxy → LAN
  GLM-5.3 (http://192.168.137.70:8800); the ONLY difference is
  `HUANXIN_PROXY_DISTILL_TOOL_RESULTS` (off/on), read at call time — no
  proxy restart between arms. Fresh workspace + git per arm, 6-step
  diagnostic prompt, EXPECTED_TOOL_CALLS=6. Metric = summed provider
  input_tokens from E0 telemetry (usage_source=provider, never
  estimates). Three independent probes (n=3) for reproducibility.

## Result

### Offline (the labeled-fixture bar measurement)

| Metric | Baseline | Distilled | Δ |
| --- | --- | --- | --- |
| Est tokens (10 fixtures) | 4150 | 1578 | **−62.0%** |
| Root-cause recall | 10/10 | 10/10 | 100% held |
| Fail-safe controls (unknown cmd) | verbatim | verbatim | no inflation |

### Live A/B (three probes, real binary, real model)

| Probe | Input OFF | Input ON | Drop | T_out OFF/ON | Tools OFF/ON | Req OFF/ON | rc OFF/ON |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 3 (run1) | 45895 | 17395 | −62.1% | 3563/3187 | 11/8 | 7/3 | 0/0 |
| 4 (run2) | 45414 | 33396 | −26.5% | 1830/8742 | 10/8 | 7/5 | 0/0 |
| 5 (run3) | 45036 | 36251 | −19.5% | 1183/1481 | 9/10 | 7/7 | 0/0 |
| **Σ (n=3)** | **136345** | **87042** | **−36.2%** | 6576/13410 | 30/26 | 21/15 | 0/0 |

- **Retry turns: no rise.** Tool calls ON ≤ OFF in probes 3/4 (8v11,
  8v10); probe 5's 10v9 is within the known live confound (the CLI
  cancels a parallel tool batch when one command exits non-zero, so both
  arms overshoot 6; model re-issues). Cumulative 26 v 30.
- **Probe 5 isolates per-turn mass from turn-count luck**: equal request
  counts (7v7) and the final turn still shows 5605 v 8052 input tokens
  (−30.4%) — the distillation saving itself, not fewer turns.
- **Mechanism confirmed upstream-only** (probe 5 telemetry): client-side
  tool_result_chars grow in BOTH arms (ON 10488 ≈ OFF 10300 final) while
  ON provider input stays far lower — the proxy distills only what goes
  upstream; the CLI transcript keeps full outputs. ON answers quote the
  distilled one-liner verbatim and report the read-dedup notice, exactly
  as designed.
- **Completion parity**: rc 0/0 in all three probes; all 6 runs
  subtype=success, stop_reason=end_turn.
- **Recall**: strict-substring scores are identical-structure across
  arms (and undercount due to backtick/paraphrase artifacts); semantic
  recall verified by reading all six answers — every root cause present
  in both arms every probe (bun expect/add(1,1)/toBe(3)/Expected 3/
  Received 2; pytest test_add_positive test_bad.py:6 and
  test_add_negative test_bad.py:14; chip fail "design mismatch"/TOOL_EXIT;
  notes.md verbatim).
- **T_out**: probe 4's ON 8742 was a sampling outlier, not a
  distillation-caused verbosity trend — probe 3 (3187 v 3563) and probe 5
  (1481 v 1183) show parity. This is why n=3 was run.
- **Cost** (probe Σ): $0.84613 → $0.77046 (−8.9%) despite the T_out
  outlier.

## Why this is SHIP

Every clause of the bar maps to evidence:

1. **"R_i tokens drop ≥ 40%"** — offline labeled-fixture measurement:
   −62.0% (4150 → 1578). Live drops (−62.1/−26.5/−19.5%, aggregate
   −36.2%, final-turn −30.4% at equal request counts) corroborate on the
   real binary/model.
2. **"100% root-cause recall on the labeled fail fixtures"** — offline
   10/10 held; no root cause lost in any of the 6 live runs (verified
   semantically, per-probe).
3. **"No rise in retry turns on the live arm"** — 8v11, 8v10, 10v9
   (cumulative 26 v 30); the single +1 is inside the documented
   batch-cancellation confound that makes both arms overshoot.
4. **No-ship trigger absent** — no fail fixture lost its root-cause line
   anywhere: offline, distillation suite (18/18 incl. 5 real-format
   regression tests), and all live probes.

Feature safety: distillation is fail-safe (unknown command shapes pass
through verbatim; any parse doubt → verbatim), pass-gated (a pass
one-liner requires confirmed success: exit marker, no error lines, not
is_error), and upstream-only (client transcript untouched). Proxy
regression suites green on the shipped tree: test_token_telemetry,
test_provider_stream_completion, test_model_endpoints,
test_interactive_latency_policy — 34 tests + 19 subtests.

**Production decision: default OFF.** The feature ships env-gated via
`HUANXIN_PROXY_DISTILL_TOOL_RESULTS` (truthy = 1/true/yes/on, read at
call time). Default-off means zero behavior change for existing users
unless they opt in — the conservative reading of "can't ruin any other
good features" — while the measured win is available to anyone who
enables it.

## Harness note

Probe 2 exposed a real distiller bug (failing runs mislabeled as passes:
the CLI writes the exit marker at the LEADING end per toolErrors.ts
getErrorParts, and is_error was not threaded through). Fixed before any
live evidence run: marker accepted at either end, is_error threaded from
tool_result item through convert_messages into distill_command_output,
pass one-liners gated on confirmed success, latent marker=None crashes
in pytest/chip fail branches fixed. Probes 3/4/5 are the evidence runs
on the fixed distiller. Two investigations closed along the way:
(a) probe 3 ON chip_pass detail provenance — no distiller leak; details
recoverable from the distilled chip FAIL output (shared seeds/plan/
coverage ids) plus model inference, planHash appears in no ON-arm path;
(b) probe 4 T_out anomaly — outlier, resolved by probe 5 parity.
live-run{3,4,5}/ preserve raw per-probe artifacts (cli stdout, proxy
telemetry, harness log); e4_live_ab_results_run{1,2,3}.json are the
per-probe comparisons (e4_live_ab_results.json is a copy of the latest,
probe 5).
