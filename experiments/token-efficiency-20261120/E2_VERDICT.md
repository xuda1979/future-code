# E2: lazy tool registry — verdict: SHIP (default OFF, env-gated)

Question (PLAN.md E2): tool schemas are the second-largest per-request
input mass (measured E0/E3 telemetry: 19 tools ≈ 64.6k chars ≈ 28k tokens
on every request). Would booting sessions with only a core-6 schema set
(Bash/Read/Edit/Write/Glob/Grep ≈ 23.0k chars) plus a `load_capability`
directory tool — deferring the other 13 base-tool schemas until the model
asks for them — cut T_in per completed task without hurting completion or
adding round trips?

**Ship bar (PLAN.md, verbatim):** "T_in per completed task drops ≥ 25%
AND completion parity AND N growth ≤ 1 turn average."

## Implementation (this branch, `FUTURE_CODE_LAZY_TOOLS` env-gated)

- `src/tools/LoadCapabilityTool/` — `load_capability` tool: renders a
  directory prompt (one line per deferred tool, from the live tool set so
  worktree-mode/todo-v2/MCP variations stay accurate), resolves requested
  names against the full host tool set (harmless no-op on core names).
- `src/utils/lazyTools.ts` — `isLazyToolsEnabled()` (env gate, default
  OFF) and `extractLazyLoadedToolNames(messages)`: collects (1) names
  carried across compaction boundaries, (2) names requested via
  `load_capability` tool_use arguments (structured JSON — no text
  parsing), (3) any non-core tool the model already called directly
  (direct-call safety net).
- `src/services/api/future.ts` — request-path schema filter after the
  tool-search filter, before schema building: core-6 ∪ load_capability ∪
  lazy-loaded. Deferred tools stay in the host `tools` array, so
  `runToolUse` (which resolves against `options.tools`, not the API
  schemas) still executes them — a model can invoke a deferred tool
  without loading it; its schema is appended from the next request on.
- `src/services/compact/{compact,sessionMemoryCompact}.ts` — carry
  `preCompactLazyLoadedTools` on the compact boundary marker (same
  pattern as `preCompactDiscoveredTools`).
- `src/tools.ts` — include LoadCapabilityTool only when the gate is on.

## Method (`e2-artifacts/e2_live_ab.py`, 24 live trials)

Both arms: SAME rebuilt worktree binary → SAME worktree proxy (E4
distillation OFF in both arms) → LAN GLM-5.3. Only difference:
`FUTURE_CODE_LAZY_TOOLS` in the CLI child env (absent vs "1"). Tasks:
the frozen general-research fixture's 4 repair cases
(metrics-fidelity/manifest-integrity/candidate-completeness/job-idempotence)
× 3 reps × 2 arms, arms interleaved per (rep, case). Fresh git repo per
trial; red control verified before every trial; external checker
(`research_check.py`) scores verifier-accepted repairs; out-of-scope edit
guard (only the case's file may change; `__pycache__` ignored). Metric:
summed provider `input_tokens` per accepted trial (usage_source=provider;
PLAN.md §3 forbids estimated-token wins). Retry-once rule for zero-output
transport failures (never triggered). Telemetry: E0 proxy JSONL.

## Result: all three ship-bar clauses met

Per-arm aggregates (12 trials each, accepted = external checker exit 0):

| Arm | accepted | T_in/accepted | T_out/accepted | req/trial | wall/trial | tools (first req) |
| --- | --- | --- | --- | --- | --- | --- |
| off | 11/12 | 140,016 | 3,731 | 6.17 | 97.1 s | 19 / 64,583 chars |
| on | 11/12 | 76,004 | 3,736 | 5.67 | 101.8 s | 7 / 23,048 chars |

| Ship-bar clause | Bar | Measured | Met |
| --- | --- | --- | --- |
| T_in per completed task | ≥ 25% drop | **−45.7%** | ✅ |
| Completion parity | equal accepted | 11/12 both arms | ✅ |
| N growth | ≤ +1 turn avg | **−0.5 requests/trial** | ✅ |

Per-case T_in averages (accepted trials, off → on): metrics-fidelity
103,324 → 64,359; manifest-integrity 143,493 → 90,626;
candidate-completeness 162,490 → 80,592; job-idempotence 158,247 →
69,967. The saving is uniform across cases and matches the mechanism
prediction: ~41.5k schema chars (~11.9k tokens) removed per request ×
~5.7 requests ≈ ~64k tokens/trial.

Details that close the obvious objections:

- **The rejections are case-hardness, not registry effects.** Each arm
  has exactly one rejection, both on candidate-completeness (the OFF
  rejection in rep2, the ON rejection in rep1). The ON rejection is a
  partial fix (`proposals or references` → `references if proposals is
  None else proposals`) that handles `None` correctly but treats `{}` as
  a valid candidate map; the OFF rejection is a different incorrect
  fix (raises on empty proposals). Same failure rate, same case,
  unrelated root causes — model reasoning variance, not tool access.
- **The model never needed the deferred tools.** `load_capability`
  calls: 0 across all 12 ON trials; non-core tool_use: 0. All four
  repair cases completed with core-6 alone. The directory prompt is
  small insurance (~1k chars), not load-bearing for these tasks.
- **T_out parity is exact** (3,731 vs 3,736) — the model does not
  verbalize more to compensate for fewer schemas.
- **Requests went DOWN, not up** (74 → 68 total): with fewer schemas
  the model's per-turn latency to a decision is unchanged, and no
  exploratory load_capability detours occurred.
- **Wall time parity** (97.1 vs 101.8 s, within rep-to-rep noise:
  OFF spread 19.3–217.4 s, ON 25.0–353.1 s).
- **Mechanism verified in telemetry**: every ON-arm request carries
  exactly 7 tools / 23,048 schema chars vs 19 / 64,583 OFF, first to
  last request — the filter is stable across the whole session, and
  the safety net never had to fire.
- **History safety**: `normalizeMessagesForAPI` only strips
  `tool_reference` blocks (a tool-search-beta construct) — plain
  tool_use/tool_result blocks for deferred tools pass through
  untouched, so a resumed/compacted session never corrupts history.
- **Dispatch safety**: `runToolUse` resolves tools against the host
  `tools` array (`toolUseContext.options.tools`), which keeps all
  tools; only the API schema list is filtered. A direct call to a
  deferred tool executes normally.

## Why this is SHIP

Every clause of the PLAN.md E2 bar is met with headroom (−45.7% vs −25%;
N growth negative vs ≤+1; parity exact). The win is structural, not
sampling luck: the removed mass is measurable per request (41.5k chars),
uniform across all four cases, and the mechanism is confirmed in
per-request telemetry. Per the E4 precedent the feature ships **default
OFF** behind `FUTURE_CODE_LAZY_TOOLS` — no behavior changes for anyone
who does not opt in.

## Gates

- Foundry suite: 921/921 (node --experimental-strip-types).
- lazyTools unit tests: 9/9 (`tests/harness/lazyTools.test.ts`, bun —
  relocated from tests/foundry because main src/ uses .js import
  specifiers that node strip-types cannot resolve; the foundry lane
  runner would have broken).
- Harness lane: identical pass/fail set as baseline (pre-existing
  hung-gate/Go/Rust environment failures on both sides).
- Binary: rebuilds clean (5,334 modules), `--version` green, and the
  live A/B ran on exactly that binary.

## What ships and what does not

Ships (this branch, all env-gated OFF by default):
`LoadCapabilityTool`, `utils/lazyTools.ts`, the three compaction
carries, the request-path filter, the `tools.ts` registration, the
`tests/harness/lazyTools.test.ts` suite, this verdict, and the A/B
harness + results.

Deliberately NOT shipped: enabling the gate by default. The live A/B
covers four short repair tasks on one model (GLM-5.3); longer sessions
that genuinely need TaskCreate/TodoWrite/Agent/WebSearch may show
different N growth (each load_capability is one extra round trip). The
env gate keeps the win available without that risk, mirroring E4.
