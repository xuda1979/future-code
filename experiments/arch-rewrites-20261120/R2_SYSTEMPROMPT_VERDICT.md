# R2 system-prompt-placement A/B: composed-exploration directive — verdict: DECISIVE LOSS; no ship; item closed

This A/B executed option (a) of R2_LIVE_VERDICT.md's closing clause: measure
the composed-exploration directive when placed in the SYSTEM prompt
(`--append-system-prompt`) rather than the user prompt, before deciding
whether to ship the one-liner into `src/constants/prompts.ts`.

## Method (`r2-systemprompt-ab.mjs`, results in `r2-systemprompt-results.json`)

Same harness, question, ground truth, scoring, and retry rules as
`r2-live-ab.mjs` (the user-prompt bench): `future-code --print` with live
GLM-5.3, deterministic multi-step exploration question against this repo,
3 reps per arm, 600 s timeout with one retry on zero-output hangs. The only
difference: the treatment arm passes the directive via
`--append-system-prompt` (appended at the end of the effective system
prompt, per `buildEffectiveSystemPrompt`), and the baseline arm is re-run
fresh in the same session so the comparison is same-session.

Correctness is a deep-compare of the answer JSON against locally computed
ground truth (21 files, exact counts, digest-import booleans; kernel.ts
occurrence vs call-site both accepted). Ground truth for the repo today:
knowledge.ts at `src/harness/foundry/swarm/knowledge.ts` with 53 `invariant(`
occurrences — the 52-vs-53 misses below are occurrence-vs-line-count checker
noise (one line contains two `invariant(` calls), not exploration failures.

## Results (6/6 completed, zero hangs, all exit 0)

| Arm | Round trips | Tool uses | Wall (avg) | Correct | File score |
| --- | --- | --- | --- | --- | --- |
| baseline (plain question) | 13.67 | 4.67 | 63.5 s | 1/3 | 0.97 |
| treatment (+directive in system prompt) | 26.00 | 10.33 | 135.1 s | 2/3 | 0.98 |

Per-rep (assistant turns / tool uses / wall / file score):

- baseline: 12/4/46.4 s (0.952), 12/4/58.7 s (0.952), 17/6/85.4 s (1.00)
- treatment: 26/11/115.6 s (1.00), 41/15/212.7 s (1.00), 11/5/77.0 s (0.952)

- **Adoption: 1.9× MORE round trips** (13.67 → 26.00), **2.2× more tool
  calls** (4.67 → 10.33). roundTripReductionX = 0.53.
- **Wall: treatment 2.1× slower** (135.1 vs 63.5 s).
- **Correctness: parity within noise** (2/3 vs 1/3; all misses are the
  knowledge.ts checker artifact named above).

## Loss mode

The transcript text shows the directive in the system prompt does not induce
composition — it induces over-verification: treatment rep 1
"cross-checked three ways", rep 2 ran 41 assistant turns / 15 tool calls
ending in "All data verified". The model treats the standing directive as a
mandate to re-check each step with additional tool calls instead of planning
one bounded pipeline up front.

## Placement-dependent reversal

Same directive, same model, same question, same scoring:

| Placement | Baseline RT | Treatment RT | Effect |
| --- | --- | --- | --- |
| USER prompt (r2-live-results.json) | 18.33 | 5.00 | 3.67× reduction (WIN) |
| SYSTEM prompt (r2-systemprompt-results.json) | 13.67 | 26.00 | 1.9× increase (LOSS) |

A directive that wins riding in the user prompt reverses decisively when
made a standing property of the system prompt.

## Verdict per the experiment-gated rule

**No ship.** The system-prompt placement loses its target metric outright
(more round trips, more tool calls, more wall), so the one-liner does NOT go
into `src/constants/prompts.ts` and no gate changes follow. The R2 item is
closed with this measured negative; the user-prompt result remains recorded
in R2_LIVE_VERDICT.md as prompt-craft evidence (directives that ask for
composed exploration belong in the user turn, not the system prompt).
