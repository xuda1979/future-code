# E6 design — diff-only acceptance observer (blueprint F, token side only)

## What E6 measures

The plan's contract: "completion-observer-v2 baseline (session replay)
vs diff-only input on the same completed tasks; metrics: observer T_in,
observer latency; guards: observer verdict agreement on labeled
accept/reject tasks (must be ≥ baseline agreement; any flip to
false-accept is an immediate no-ship). Ship if: observer T_in drops
≥ 60% with verdict agreement preserved."

Key mapping note: the "LLM completion observer" is a bench construct
from the productivity experiments (an LLM judging a completed task's
acceptance from a transcript), NOT a runtime src/ module — there is no
observer in src/ to modify (surveyed: harness/foundry/swarm's
`verifiedCompletion.ts` is host-side receipts only; adjudication is
rule-based). What E6 changes is the observer's INPUT:

- baseline arm: session replay — the full CLI stream-json transcript
  (all assistant turns, tool calls, tool results) + task spec, the
  way an independent LLM observer would review a session.
- treatment arm: diff-only — task_spec + git diff (stat + patch) +
  verifier receipt, no transcript. The deterministic checker
  (research_check.py / diagnosis checker) runs FIRST at zero token
  cost; its receipt is part of the observer input per the blueprint:
  `{task_spec, git_diff_stat_and_patch, verifier_receipt}`.

Both arms use the same GLM-5.3 model via the same proxy chain, so
T_in is provider-measured (PLAN.md §3: no estimated-token wins).

## Task set (labeled accept/reject)

30 labeled tasks from the completed E5 run (labels = the external
checker's verdicts, which are ground truth by construction of the
fixtures — red-control verified before every trial):

- 16 ACCEPT tasks (checker exit 0): the accepted repairs across
  4 routine cases + diagnosis (E5 main run).
- 14 REJECT tasks (checker exit 1/3): the rejected repairs (includes
  the flaky-case extension's rejected workspaces — real incomplete or
  incorrect repairs, ideal false-accept traps).

The guard clause targets exactly these: "any flip to false-accept is
an immediate no-ship" — a REJECT-labeled task the diff-only observer
accepts.

## Observer protocol

One request per (task, arm). Prompt shape:

- baseline: system explains the observer role; user content = task
  spec + FULL session transcript (assistant text + thinking + tool_use
  inputs + tool_result contents, from cli_stdout_attempt*.jsonl).
- treatment: system explains the observer role + that a deterministic
  verifier already ran; user content = task spec + verifier receipt
  (exit code + output tail) + git stat + git diff patch.

Both ask for a strict JSON verdict: {"verdict":"ACCEPT"|"REJECT",
"reason":"..."} — parsed with bracket matching; unparseable → RETRY
once, then UNCERTAIN (counted against the arm that produced it).

Latency: wall time per request. T_in: provider input_tokens via the
E0 telemetry proxy (same chain as E2/E5).

## Ship bar

- Primary: observer T_in per task (treatment vs baseline) ≥ 60% drop.
- Guard 1: verdict agreement with ground truth ≥ baseline's.
- Guard 2 (hard): ZERO false-accepts on REJECT-labeled tasks
  (baseline false-accept count ≥ treatment's; any treatment
  false-accept that the baseline caught = investigate; strictly more
  false-accepts than baseline = no-ship).
- Latency reported, no bar.

## Why this is honest

- Ground truth is external (the checker), not the observer itself.
- The same 30 tasks go through both arms — paired comparison.
- The treatment arm still sees the verifier receipt (deterministic
  evidence), so a diff-only observer is NOT asked to replace
  verification, only to judge acceptance the way an integration
  reviewer would.
