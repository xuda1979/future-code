# Token-Efficiency Blueprint (verbatim reference)

Provenance: user-provided architectural blueprint, 2026-11-20, recorded
verbatim for implementation on branch `token-efficiency-20261120`.
Implementation is gated by the experiment rule in
`~/.future/.../memory/feedback_experiment_gated_changes.md`: every change
must win an A/B vs no-change; no obvious advantage = don't ship. See
`PLAN.md` in this directory for the experiment-gated plan derived from this
blueprint.

---

High token burn—both an extreme **input-to-output ratio ($T_{\text{in}} : T_{\text{out}}$)** and excessive **total tokens per completed task**—is governed by the quadratic multi-turn accumulation law of agent loops:

$$T_{\text{in}} = N \cdot S + \sum_{t=1}^{N} M_t + \sum_{i=1}^{N-1} (N - i)(O_i + R_i), \qquad T_{\text{out}} = \sum_{t=1}^{N} O_t$$

Every extra loop turn ($N$) re-bills the static system prompt and tool schemas ($S$), dynamic memory/governance state ($M_t$), and all prior assistant outputs ($O_i$) and tool results ($R_i$). Even when an experimental branch optimizes one variable (such as output brevity or context caps), any high turn count $N$, large schema payload $S$, verbose tool stdout $R_i$, or prefix-cache invalidation causes $T_{\text{in}}$ to explode while $T_{\text{out}}$ still bleeds on reasoning/narration overhead.

(Note: Because the uploaded 67.6 MB archive contains 6,534 entries totaling 219.1 MB uncompressed—largely from split observation archives under `hact-paper/` and experiment bundles—only the file manifest is visible here rather than `src/` internals. The architectural blueprint below targets the exact subsystems visible in your repository tree.)

---

## 1. Six High-Leverage Upgrades (Zero Quality or Feature Loss)

| Bottleneck Layer | Root Cause of Token Waste | Architectural Fix | Expected Token Impact |
| --- | --- | --- | --- |
| **1. Prefix & KV Cache** | Dynamic state/memory updates or continuous mid-history pruning bust prefix caching every turn | **3-Zone Immutable Prefix + Epoch Masking** | **70%–85% cut** in *uncached* input cost |
| **2. Static Payload ($S$)** | Registering all domain tools & stacking all policy prompts on Turn 1 | **Core-6 Lazy Tool Registry + Phase-Gated Policies** | **60%–80% cut** in per-turn base overhead |
| **3. Loop Turn Count ($N$)** | Micro-turns (`rg` $\to$ `read` $\to$ `read" $\to$ `edit` $\to$ `test` $\to$ `verify`) | **Compound Semantic Tools (`inspect`, `edit_and_check`)** | **35%–55% fewer** turns ($N^2$ input win) |
| **4. Tool Results ($R_i$)** | Raw test logs, whole-file reads, re-reading unchanged files, raw DOMs | **Deterministic Host Distillers + Hash Deduplication** | **50%–75% cut** in history growth |
| **5. Output Burn ($T_{\text{out}}$)** | High thinking budgets on trivial turns, prose narration, full-block edits, LLM ledger writes | **Phase-Routed Reasoning Effort + Hunk Edits + Host Ledgers** | **45%–65% cut** in output tokens |
| **6. Verification & Swarm** | Passing full transcripts to sub-agents or running LLM observers per step | **Host-First Gates + Diff-Only Acceptance Review** | **3x–5x cut** in multi-agent overhead |

### A. Enforce a 3-Zone Prefix-Immutable Prompt + Epoch Observation Masking

Your architecture layers multiple stateful subsystems—including `PROJECT_KNOWLEDGE`, `EPISODIC_MEMORY`, `PROGRESS_MEMORY`, `INTERVENTION_MEMORY`, and `GOAL_LIVENESS` alongside `CONTEXT_RETIREMENT_PROTOCOL_v2`. Two subtle interactions commonly destroy token efficiency across branches:

1. **Never mutate the system prompt or mid-history per turn**: If goal-liveness scores, timestamps, `STATUS.md` snapshots, or re-ranked memories are interpolated into the system message on each step, **100% of the KV prefix cache is invalidated on every turn**. Lock the prefix into:
* **Zone 0 (Frozen Kernel)**: Byte-identical system core + deterministically sorted core tool schemas.
* **Zone 1 (Task Anchor)**: Static task contract + `PROJECT_KNOWLEDGE` pack loaded once at Turn 1 (`docs/agent-platform/PROJECT_KNOWLEDGE.md`).

* **Zone 2 (Append-Only Tail)**: Inject ephemeral state deltas (`GOAL_LIVENESS`, remaining budget, stuckness warnings) **only** as a compact `<runtime-note>` appended to the latest tool result.

2. **Switch Context Retirement from Continuous Sliding to Watermark Epochs + Receipt Stubs**: The repository already implements `CONTEXT_RETIREMENT_PROTOCOL_v1.md` and `CONTEXT_RETIREMENT_PROTOCOL_v2.md`. If retirement mutates history every turn, it breaks KV caching; if it calls an LLM to summarize, it burns output tokens and risks losing exact symbol names. Instead:

* Keep history **strictly append-only** until unretired tool outputs cross a high-water mark (e.g. +24k tokens) or hit a phase boundary (`Explore` $\to$ `Edit` $\to$ `Verify`).
* At that epoch, deterministically replace stale tool outputs ($R_i$) with **1-line content-addressed receipts** (zero LLM tokens):
`[Retired Read: adapters/surface/server.ts:1-180 | sha256:4b91 | exports: startSurfaceServer | re-read by symbol if needed]`.

3. **Normalize & Pin Sessions in `future_huanxin_future_proxy.py`**: Because traffic can route through `future_huanxin_future_proxy.py` (87 KB), enforce canonical JSON key ordering on `tools` and `messages`, inject explicit `cache_control` breakpoints where supported, and attach sticky session-routing headers so consecutive turns hit the same upstream KV-cache worker.

### B. Two-Tier Lazy Tool Discovery ("Core 6 + Capability Loader") & Phase-Scoped Policies

The repository spans diverse adapters and workflows—`chip-verification`, `surface` (Playwright), `research`, `swarm`, `foundry`, `operations`, `FALSIFICATION_DEBUGGING`, `GIT_DELIVERY_AND_EXPERIENCE`, and `RSI_LOOP`. Exposing 25–50 tool schemas and every workflow guardrail on every turn adds 8k–20k static input tokens *per step*:

* **Boot with $\le 6$ Core Tools ($< 1,200$ tokens)**: Expose only `inspect_code`, `edit_code`, `run_CheckOrShell`, `delegate_subtask`, `load_capability`, and `complete_task`.
* **On-Demand Capability Schemas**: Replace non-core tool schemas with a 120-token capability directory (`surface-playwright`, `chip-rtl-verify`, `swarm-cohort`, `experiment-pipeline`). When the agent invokes `load_capability("surface-playwright")`, append those schemas at the epoch boundary.
* **State-Gated Micro-Policies**: Keep all safety and quality guardrails (`WORKFLOW_POLICY`, `CORRECTNESS_GUARDRAILS`, `GIT_DELIVERY_AND_EXPERIENCE`), but inject only the active phase's 200-token checklist (e.g., git delivery rules load *only* after verification passes).

### C. Collapse Turn Count ($N$) via Compound Semantic Tools

The docs highlight ongoing work on `TOOL_BATCHING.md`, `SOURCE_SEARCH.md`, `PREPARED_COMMANDS.md`, `short-task-productivity-20261117.md`, and `task-loop-root-cause-20261117.md`. Cutting $N$ from 16 turns to 5 turns cuts cumulative input tokens by ~70% while improving latency:

* **Upgrade `SOURCE_SEARCH` into a Compound AST `inspect_code` Tool**: Let one call accept multiple symbols/queries and return **exact symbol bodies + type signatures + top caller snippets** in a single response—eliminating the classic 4-turn `rg` $\to$ `read lines 1-150` $\to$ `read lines 151-300` $\to$ `read types.ts` chain.
* **Fuse Edit + Fast Verification (`edit_and_check`)**: When `edit_code` applies a patch, have the host runtime automatically run tree-sitter/LSP diagnostics or the matched check from `PREPARED_COMMANDS.md` in the same tool turn, returning `[Applied hunk | tsc: 0 errors | unit: 4/4 PASS]` immediately. This removes an entire round-trip on every single edit.

* **Complexity-Tiered Fast Path**: At Turn 0, route bounded single-file/short tasks into a **Direct Execution** lane (aligned with `DIRECT_ACTION_REVIEW.md` and `DIRECT_UNATTENDED_EXECUTION.md`) that skips multi-step planning, episodic retrieval, and observer deliberation, gating completion purely on deterministic host checks.

### D. Deterministic Host-Side Tool Output Distillation (Beyond Character Caps)

While `tool-result-budget-loader.mjs` bounds worst-case blowups, raw character truncation either leaves too much noise (high cap) or slices off failure tracebacks and forces retry turns (low cap). Replace raw stdout injection with **zero-LLM host parsers**:

* **Pass = 1 Line, Fail = Focused Traceback**: If `bun test`, `pytest`, `tsc`, or RTL simulation (`adapters/chip-verification/runner.py`) exits `0`, return `EXIT 0 (84 passed, 1.1s)` (~12 tokens) and write raw stdout to `.future-code/artifacts/<cmd_id>.log`. On non-zero exit, extract only the failing test block, repo-local stack frames, and first 3 compiler errors, plus a `read_log(cmd_id, filter)` handle.

* **Session Read-Hash Deduplication**: Track `(filepath, line_span, content_sha256)` in host memory. If an agent re-reads an unchanged span still present in active context, return `[Unchanged sha256:9c1e — see Turn 2]` (10 tokens instead of 2,500). Never echo full file contents back after `edit_code`.
* **Pruned Accessibility Snapshots for Surface Tasks**: In `adapters/surface/playwright.ts`, strip non-interactive wrappers, SVGs, and hidden nodes, returning diffed ARIA/interactive trees after actions rather than full page snapshots.

### E. Slash Output Token Burn ($T_{\text{out}}$) Without Weakening Reasoning

Huge output token counts almost always come from four non-productive sources rather than actual code logic:

1. **Dynamic Per-Turn Reasoning Effort (`BOUNDED_DELIBERATION` + `ADAPTIVE_SCHEDULING`)**: Wire `BOUNDED_DELIBERATION.md` and `ADAPTIVE_SCHEDULING.md` directly to model API `reasoning_effort` / `thinking_budget` per turn type:

* *Search / Read / Command / Routine Edit turns*: `low` reasoning budget ($\le 256$ thinking tokens) + system rule: **"Output tool calls immediately with zero conversational preamble."**
* *Initial Architecture / Root-Cause Falsification / Repeated Verification Failure*: Escalate to `high` reasoning budget.

2. **Minimal Hunk / Symbol Edits over Verbatim Block Replacement**: Standard `old_string`/`new_string` JSON tool calls force the model to emit every unchanged context line twice (escaped inside JSON). Support **anchor-based unified hunks** (`@@ symbolName @@` + minimal `-`/`+` lines with host-side fuzzy indentation matching), cutting edit output tokens by **50%–70%** and reducing `MODEL_RESPONSE_REPAIR` retries (`docs/agent-platform/MODEL_RESPONSE_REPAIR.md`).

3. **100% Host-Generated Control Ledgers**: Control directories such as `experiments/direct-action-rnd-20261115/control/` maintain `STATUS.md`, `decisions.md`, `events.jsonl`, `experiments.jsonl`, and `state.json`. Ensure the LLM **never writes JSONL/status bookkeeping via text/tool generation**—emit structured state transitions from TypeScript host hooks automatically.

### F. Isolate Sub-Agent Contexts & Gate LLM Reviewers Behind Host Verifiers

You can keep **all** high-reliability features—`SWARM`, `COHORT_COORDINATION`, `VERIFIED_COMPLETION`, independent observers (`experiments/task-productivity-20261117/completion-observer-v2.mjs`), and `RSI_LOOP`—while making them **net token savers**:

* **Use Ephemeral Sub-Agents as "Context Firewalls"**: When broad codebase discovery or log archaeology is needed, dispatch a lightweight search worker with a clean 600-token prompt. It absorbs 30k tokens of noisy `rg`/file reads in an isolated cheaper session and returns **only a 250-token structured summary + file:line pointers** to the main agent—keeping the main trajectory permanently lean.
* **Diff-Only Final Observer**: Run deterministic verifiers (`VERIFICATION_PIPELINE`, HACT slice checks, test runners) first at **zero token cost**. Trigger an independent LLM completion observer **only once** after deterministic checks pass, passing strictly `{task_spec, git_diff_stat_and_patch, verifier_receipt}` (~1k tokens) rather than replaying session history.

---

## 2. Telemetry to Pinpoint Branch Regressions Immediately

Add four per-session counters directly inside `future_huanxin_future_proxy.py` (or your model client wrapper) to compare `main` vs. `experimental` on matched tasks:

1. **Uncached Input Share** $= T_{\text{in, uncached}} / T_{\text{in, total}}$ — If $> 20\%$ on multi-turn runs, a dynamic prompt or per-turn context-retirement mutation is invalidating your KV prefix cache.
2. **Schema + Policy Tax** $= (N \times S) / T_{\text{in, total}}$ — If $> 25\%$, static tool definitions and system guardrails are too large or turn count $N$ is too high.
3. **Observation Bloating Ratio** $= \sum R_i / \text{Final Diff Tokens}$ — Measures how much raw stdout/file content enters context before host distillation.
4. **Non-Payload Output Share** $= (T_{\text{out, thinking}} + T_{\text{out, prose}}) / T_{\text{out, total}}$ — Identifies over-deliberation and chatty narration on mechanical tool turns.

If you want exact code-level patches against `src/` and `future_huanxin_future_proxy.py`, create a lightweight source-only archive excluding the heavy paper/experiment datasets:

```bash
git archive --format=zip -o future-code-core.zip HEAD src future_huanxin_future_proxy.py package.json AGENTS.md
```

Upload `future-code-core.zip` (or share a sample proxy token log from one task on `main` vs. `experimental`), and we can pinpoint the exact prompt-assembly and loop-lifecycle lines driving the ratio.
