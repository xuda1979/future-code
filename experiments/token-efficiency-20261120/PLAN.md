# Token-Efficiency Implementation Plan (experiment-gated)

Branch: `token-efficiency-20261120` (from `experimental` @ f2ef0e9).
Blueprint: `BLUEPRINT.md` (verbatim reference, this directory).
Rule (memory, `feedback_experiment_gated_changes.md`): every change ships
only if it wins an A/B experiment vs no-change; no obvious advantage =
don't ship. Absolute constraint from the root objective: a change may only
save tokens / improve token efficiency, and must not ruin any other good
feature — all other metrics (verified-completion rate, test suites, latency
on healthy paths, robustness) must be preserved.

## 0. Grounding: what R1–R5 already settled (do not re-run)

| Prior verdict (experiments/arch-rewrites-20261120) | Status | Consequence for this plan |
| --- | --- | --- |
| R1 bounded MCP connect (`FUTURE_CODE_MCP_CONNECT_TIMEOUT_MS`, src/main.tsx) | SHIPPED, 2.4× tail | Startup-latency lever done; not a token lever. Regression guard only. |
| R2 composed exploration (10× round trips, 82.9× context growth) | Economy PROVEN, prompt directive needs LIVE-model A/B | Lever C has a measured kernel + a deferred adoption gap. The live A/B harness now exists (agent-benchmark-20261119 `gateway/bench_gateway.py`; zero live runs recorded yet). |
| R3 falsification ledger (8→2 executions) | Kernel proven, production wiring deferred | Feeds lever D (wasted-repeat cuts). Wiring touches the tool-execution hot path; needs own change + regression suite. |
| R4 split-namespace verifier | NOT TAKEN (attack already void via pinning) | Lever F must NOT rebuild verifier isolation — `pinCommand`/`protectedPaths` already enforce it. Only the token side (diff-only observer) is open. |
| R5 speculative-race scheduling | SHIPPED, 921/921 foundry tests | CPU/wall lever done. Foundry suite is the regression gate: 921 tests must stay green. |

Measurement infrastructure that exists today:
- Offline deterministic replay: `experiments/agent-benchmark-20261119`
  (25/25 trials; scripted provider; measures latency, not model tokens).
- Live-model A/B harness: same directory, `gateway/bench_gateway.py` —
  complete, but `gateway/results/` is EMPTY. No live numbers may be cited.
- Live contract template: `experiments/agent-productivity-20261118`
  (4 fixture cases, 3 reps, rotated order, fresh worktree per trial,
  primary metric = verifier-accepted in-scope repairs).
- Deterministic token accounting: any new bench must count tokens from a
  scripted/recorded exchange (offline) or from provider usage fields
  (live), never from estimates.

## 1. Ordering principle

The accumulation law T_in = N·S + ΣM_t + Σ(N−i)(O_i+R_i) says the
multipliers are N (quadratic) and prefix-cache validity (bills S and history
again). So measurement comes first (can't optimize what we don't count),
then the two multiplier levers (cache stability, N), then linear levers
(S, R_i, O_i, sub-agent overhead). Each lever = one experiment = one
ship/no-ship decision. No bundled shipments.

## 2. Experiments

### E0 — Telemetry counters in the proxy (enabler, ships only if it measures)

- **Change**: add the 4 blueprint counters (Uncached Input Share,
  Schema+Policy Tax, Observation Bloating Ratio, Non-Payload Output Share)
  to `future_huanxin_future_proxy.py`, computed from provider usage fields
  in responses; logged per request id to a JSONL side-file. No request-body
  changes, no key reordering yet — observation only.
- **A/B**: N/A (pure observation). Gate to ship: counters emit on every
  streamed exchange in a smoke run, zero effect on response bytes and p50
  latency (±2% on the offline 25-trial replay).
- **Why first**: every later ship/no-ship decision cites these counters;
  without them each lever would need bespoke instrumentation.

### E1 — Prefix stability (blueprint A): 3-zone prefix + canonicalization in proxy

- **Hypothesis**: per-turn mutation of dynamic state in the request prefix
  (re-sorted tool keys, re-serialized messages, injected state) busts
  upstream KV/prefix caching; canonical JSON key ordering on `tools` and
  `messages` + stable serialization raises cache hits and cuts
  T_in,uncached.
- **Change**: in `future_huanxin_future_proxy.py` `convert_tools` /
  request-assembly path (lines ~146–177, ~724): deterministic key order,
  stable serialization, `cache_control` breakpoints where the upstream
  supports them, sticky session routing header. Zone discipline on the
  client side (system prompt byte-stability) is verified as a property
  test first: hash the assembled system message per turn across a recorded
  multi-turn exchange — if it is already byte-stable, only the proxy side
  matters.
- **A/B (offline first, then live)**: recorded multi-turn exchange replayed
  through proxy baseline vs treatment; metric = uncached input share (E0
  counter) + provider-reported cached/uncached token split. Live arm via
  bench_gateway on 2 fixture cases × 3 reps.
- **Ship if**: uncached share drops ≥ 30% relative with no completion-rate
  change; **no-ship if** the prefix is already byte-stable (property test
  passes on baseline) — then the only win is proxy-side canonicalization,
  which must clear the same bar on its own.

### E2 — Lazy tool registry (blueprint B): core-6 boot + load_capability

- **Hypothesis**: booting with ≤6 core tool schemas + a 120-token
  capability directory cuts per-turn static payload S by 60–80% without
  reducing task success (agents load capabilities on demand).
- **Change**: tool registry in the session bootstrap path; new
  `load_capability` host tool appending schemas at epoch boundaries.
  Touches: tool registration (src/bootstrap/ or src/services/ tool
  wiring), capability directory definition.
- **A/B (live, mandatory)**: agent-productivity-20261118 contract — 4
  fixture cases × 3 reps, rotated, fresh worktree per trial. Primary:
  verifier-accepted in-scope repairs (must not drop). Token metrics:
  Schema+Policy Tax counter, T_in per completed task.
- **Guard metrics**: foundry suite 921/921; live completion parity; extra
  turns caused by capability loads (N must not grow enough to eat the S
  saving — the law's N·S term means an S cut that raises N can net-lose;
  the counter arithmetic decides).
- **Ship if**: T_in per completed task drops ≥ 25% AND completion parity
  AND N growth ≤ 1 turn average. This is the riskiest lever (adoption
  behavior); a live win is non-negotiable before ship.

### E3 — Composed exploration directive (R2 adoption gap + blueprint C)

- **Hypothesis**: a prompt-level directive in `src/constants/prompts.ts`
  ("for multi-step search/filter/rank, compose one bounded pipeline
  instead of iterating per-call tools; show only the condensed result")
  shifts the model from per-call Grep/Read iteration to composed Bash
  pipelines, cutting round trips N and context growth (R2 measured the
  ceiling: 10× round trips, 82.9× context bytes).
- **Change**: one bounded prompt block; nothing else.
- **A/B (live, mandatory — R2's verdict explicitly deferred this)**:
  bench_gateway, same fixtures as E2. Metrics: round trips per task,
  context bytes added, T_in; guards: completion parity, foundry suite.
- **Ship if**: round trips drop ≥ 25% with completion parity. If adoption
  is nil (model ignores the directive), the fallback is R2's constrained
  declarative "explore" micro-tool — separate experiment, not a fallback
  ship.

### E4 — Tool-result distillation (blueprint D): pass=1-line, fail=focused, read-hash dedup

- **Hypothesis**: deterministic host parsers for check/command outputs cut
  ΣR_i 50–75% without hiding failure evidence (fail path keeps failing
  block + repo-local frames + first 3 errors + `read_log(cmd_id, filter)`
  handle; raw log preserved on disk).
- **Change**: distiller in the Bash/check tool-result path (same hot path
  R3 flagged); per-tool distillers keyed on exit code; read-hash dedup
  table (session-scoped, `(filepath, span, sha256)`).
- **A/B (offline first)**: recorded tool outputs (pass and fail cases,
  incl. chip-verification runner.py and bun test fixtures) through
  baseline truncation vs distiller; measure tokens retained, failure-evidence
  recall (does the distilled fail output still contain the root-cause
  line? — assert on labeled fixtures). Then live arm for end-to-end N and
  retry behavior.
- **Ship if**: R_i tokens drop ≥ 40% with 100% root-cause recall on the
  labeled fail fixtures AND no rise in retry turns on the live arm.
  **No-ship if** any fail fixture loses its root-cause line — that ruins a
  good feature (self-diagnosis), violating the root objective.

### E5 — Phase-routed reasoning + host ledgers (blueprint E)

- **Hypothesis**: routing routine turns to low reasoning budget (≤256
  thinking tokens) and escalating only on architecture/root-cause/repeat-
  failure cuts T_out 45–65% without hurting repair success.
- **Change**: per-turn reasoning_effort selection wired to turn type
  classification (BOUNDED_DELIBERATION/ADAPTIVE_SCHEDULING semantics);
  host-generated control ledgers (structured state transitions from
  TypeScript hooks, no LLM-written events.jsonl/STATUS.md).
- **A/B (live, mandatory)**: same contract; metrics: T_out per task,
  Non-Payload Output Share; guards: completion parity, foundry suite,
  and a deliberate root-cause fixture (task requiring diagnosis) to prove
  the escalation path still engages — completion on that fixture is a hard
  gate.
- **Ship if**: T_out drops ≥ 30% with full completion parity INCLUDING the
  diagnosis fixture. Hunk edits (anchor-based unified hunks) are a
  sub-experiment under E5 with its own token count vs repair-retry rate
  (MODEL_RESPONSE_REPAIR must not worsen).

### E6 — Diff-only acceptance observer (blueprint F, token side only)

- **Hypothesis**: running deterministic verifiers first (zero tokens) and
  triggering the LLM completion observer once with only
  {task_spec, git_diff, verifier_receipt} cuts multi-agent overhead 3–5×
  with equal acceptance fidelity.
- **Constraint from R4**: verifier isolation is DONE (pinning); do not
  touch it. This experiment only changes what the observer consumes.
- **A/B (live)**: completion-observer-v2 baseline (session replay) vs
  diff-only input on the same completed tasks; metrics: observer T_in,
  observer latency; guards: observer verdict agreement on labeled
  accept/reject tasks (must be ≥ baseline agreement; any flip to false-
  accept is an immediate no-ship).
- **Ship if**: observer T_in drops ≥ 60% with verdict agreement preserved.

## 3. Explicit no-ship conditions (all experiments)

- Any drop in verifier-accepted completion on live fixtures.
- Foundry suite below 921 (new tests may raise the floor; never lower it).
- Latency regression on healthy paths outside run-to-run spread (R1's
  control-arm standard: baseline spread 8.1–12.1 s).
- Any feature removal — capabilities are hidden behind load_capability,
  not deleted; guardrail content is phase-scoped, not dropped.
- Estimated (non-measured) token wins. Offline counts come from recorded
  exchanges; live counts from provider usage fields.

## 4. Sequencing

E0 → E1 (proxy-side, no model behavior change) → E4 (offline-first) →
E3 (prompt directive, cheapest live test) → E2 (riskiest live adoption) →
E5 → E6. Each experiment lands as its own commit series on this branch
with its verdict file (`E< n >_VERDICT.md`, same format as R1–R5); only
verdicts marked SHIPPED merge toward `experimental`. If E0's smoke gate
fails, fix before anything else — every later decision cites its counters.
