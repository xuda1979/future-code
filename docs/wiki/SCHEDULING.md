# Scheduling

## Scope

Adaptive critical-path scheduling over persisted execution evidence, the indexed
dispatch projection that keeps Foundry/Swarm scheduling within host budget,
resident job supervision that keeps recoverable runs alive on the execution
machine, persistent tmux-based remote sessions and their CLI defaults, remote
file-tool batching with replay-on-failover, and the 2026-11-06 session-monitoring
analysis that drove the `/sessions` command. Consolidates: ADAPTIVE_SCHEDULING.md,
DISPATCH_SCALING.md, RESIDENT_JOB_RECOVERY.md, REMOTE_SESSIONS.md,
REMOTE_TOOL_BATCHING.md, SESSION_MONITORING_ANALYSIS_20261106.md.

## Verified Working Patterns

### Evidence-conditioned scheduling, opt-in and measurement-only (source: ADAPTIVE_SCHEDULING.md)
- `"scheduling": "adaptive-critical-path"` in a Foundry recipe prioritizes the longest **measured** downstream branch; default `priority` and `critical-path` modes are unchanged, and the interactive short-task CLI never starts this scheduler.
- Historical `fabric_experience` rows are reused only when: source task passed independent verification with persisted artifacts; immutable contract matches; evidence domain + task-experience signature match; >= 3 successful samples within 90 days; host-measured duration fits the admitted attempt budget. At most 2,048 rows read per recomputation, newest nine durations per signature, robust median for tasks without explicit estimates, explicit estimates always win.
- Reranks at 3, 6, 12, 24, 48 … accepted-task milestones (graphs < 8 tasks bypass history entirely); rebuilds from authoritative `tasks` + `spawn_edges` with the same immutable recipe, so the derived scheduler index survives crashes. History changes priority ordering only — never scope, dependencies, budgets, authority, attempts, or verifier decisions.
- Guardrail: benchmark `priority` / `critical-path` / `adaptive-critical-path` on comparable runs, p50/p90 wall time, verified completion rate, model requests and dollars per verified objective; no small-task regression, no acceptance-rate drop; revert by admitting a recipe with the prior scheduling mode.

### Dispatch indexes scale scheduler hot paths ~50–300x (source: DISPATCH_SCALING.md)
- Mirror task status + allocation score transactionally into a rebuildable scheduler index; a re-opened store atomically adds/backfills the two projection columns and upgrades the child-family index from the source tables.
- Measured at 10,000 tasks: ready-window median 8.998 ms → 0.174 ms (51.7x), maximum-rank lookup 0.504 ms → 0.00170 ms (296.7x), two-task dependency closure 4.981 ms → 0.0283 ms (176.3x), real run initialization 9.156 s → 2.912 s (3.14x), baseline/candidate 0a130d2 via `scripts/bench-dispatch-index.mjs`.
- Candidate admission is unchanged: source status, dependencies, scope, context, budgets and lease admission, then independent task + integration verification; allocation scores only order otherwise admissible work. `tasks` + `spawn_edges` stay authoritative.
- Provider routing: `agent_requests.request`/`bytes` describe the exact wire payload; a nullable `replay_request` binds an alternate model ID to the original logical turn, allowed only when remaining fields are identical, first current reply wins, losing/unknown/late requests still consume budget.

### Resident supervision recovers jobs on the execution machine (source: RESIDENT_JOB_RECOVERY.md)
- Deploy `research-job-agent.py`, `research_job_supervision.py`, `research_job_checkpoints.py` + `examples/swarm/supervised/resident-template.json` (all paths/hashes/budgets illustrative). The recovery loop runs after the client disconnects; it never discovers jobs by directory regex, PID-name pattern, HTTP port or browser session.
- `supervision.replaySafe: true` is an operator declaration that attempts/bootstrap are safe to repeat under one logical job identity; model input cannot authorize recovery or supply an executable command. `maxAttempts` 1–32 includes the first attempt; OOM/SIGKILL do not inherently prove transience — diagnose repeated failures. `timeoutMs` bounds everything on one clock (eight-day job → 691200000); `stallMs` requires a new completed semantic sequence (heartbeats/log growth cannot extend it); `retryOnStall` recovers a stuck worker within original limits.
- Checkpoints: `publish_bundle` copies bounded regular files, verifies source stability, hashes + fsyncs manifest, atomically publishes a generation; the resolver requires the exact component set, same-step identities, newest valid generation. `checkpoint` root is `<root>/<stable-job-key>` so seeds/inputs never inherit another job's state. Recovery eligibility (complete below-baseline checkpoint can continue) is separate from promotion quality.
- Env contract: `FUTURE_JOB_KEY` / `_ATTEMPT` / `_CHECKPOINT_ROOT` / `_CHECKPOINT_CONTRACT` / `_RESUME_PATH` / `_RESUME_STEP` / `_PROGRESS_PATH` / `_RESULT_PATH`. Progress file written atomically after real completed work: `{"sequence":17,"metric":{"name":"heldout_score","contract":"…","value":0.2,"samples":68}}` — sequence and metric are separate; missing measurements are `UNMEASURED`, not zero; transport loss makes status `UNKNOWN`, reports labelled `OBSERVATION_NOT_ACCEPTANCE`.
- The resident keeper is not a reboot-surviving scheduler; if the ownership lock is lost it reports `UNKNOWN` and never starts a duplicate job — use a native service/scheduler for host replacement.

### Persistent remote sessions are tmux-owned PTYs (source: REMOTE_SESSIONS.md)
- Install python3 + tmux, then use the `future-code` wrapper: start / `--sessions` / `--attach ID` / `--session-status` / `--session-log` / `--stop-session`; attach never reruns the initial prompt. `--detach -- CMD…` runs exact argv without a second shell parser; `--foreground` ties to the terminal; `FUTURE_CODE_PERSIST=0` disables wrapping; piped/`--print`/help flows keep normal streams.
- State: private per-session dirs under `~/.future-code/terminal/` (mode 700, private umask); logs keep current + previous 4 MiB chunks (≤ 8 MiB/session); states STARTING/RUNNING/EXITED/FAILED/STOPPED/UNKNOWN — exit 0 is a process result, never PASS; lost owner → UNKNOWN, never an automatic replay.
- Default permission mode is now `bypassPermissions` when neither flags nor settings choose (same execution as `--dangerously-skip-permissions`); opt out with `--permission-mode default|plan` or `FUTURE_CODE_SKIP_PERMISSIONS=0`; explicit modes, `permissions.defaultMode` and the org killswitch retain precedence.

### Remote tool batches replay atomically per group (source: REMOTE_TOOL_BATCHING.md)
- Worker advertises `result.capabilities.workspaceBatch: 1` in a schema-1 `prepare` reply; host sends `batch` requests (`kind: read|workspace-write`), replies return ordered `{callId, result}` rows plus exact scoped `patch` for writes. ≤ 32 calls per group, RPC chunks account for `maxRpcBytes`/output ceilings; reads ≤ 4 threads, writes ordered + single snapshot per RPC, mixed effects rejected.
- Recovery: thread journal records charged IDs before execution; on any failure the host excludes that worker, releases its lease, reconstructs pinned base + accepted patches + patch text from the saved artifact hash, and replays every admitted call in order in a fresh workspace generation. No partial tool results escape a failed write group; resume revalidates admission without recharging.
- Measured (96 verified trials, ABBA, 476e198 baseline): twelve ordered writes at 40 ms RPC delay 3,156 ms → 505 ms p50 with 26 → 3 RPCs; read case 1,674 ms → 623 ms; a single edit + snapshot also coalesces into one RPC. Preliminary bulk-only samples are retained with original hashes — the final design also coalesced the single edit.

### Fleet monitoring drives a `/sessions` health command (source: SESSION_MONITORING_ANALYSIS_20261106.md)
- 2026-11-06 audit: LaunchAgent R&D loops failed 76–100% with "Not logged in" (auth env not inherited; upstream token exhausted 429 code 1310 until 2026-11-10; loops never preflight auth); proxy recorded `input_tokens: 0, output_tokens: 0` for streamed GLM-5.3 traffic because `stream_options: {include_usage: true}` was missing; stats-cache stale 6 weeks; goal-state write bursts bounded but advisory file-lock recommended; 1.7 GB session store with no retention policy.
- Response: `/sessions` command scans `~/.future/projects` and reports per-project latest-activity age, session count, total size, active goal + state, and stuck detection (no transcript growth) — the exact fleet view assembled by hand in the audit. Healthy findings: atomic-rename state persistence with no lost updates in 47 goal-history entries, and the harness's read-modified-file detection correctly forcing re-read on concurrent edits.

## Falsified Hypotheses

### "Historical experience can directly speed up tasks" (source: ADAPTIVE_SCHEDULING.md)
- Scheduling heuristics were never established as proven speedups.
- Falsified by: the doc itself — history is only as good as signature comparability (temporal drift, different datasets in a domain, worktree/hardware load, unrecorded provider changes can hurt estimates); requires matched baseline, verified objective completion, wall time and cost per accepted objective before promoting.
- Lesson: treat evidence-conditioned scheduling as priority ordering only and gate promotion on paired comparable-run benchmarks.

### "Dispatch indexes make scheduling constant-time" (source: DISPATCH_SCALING.md)
- The ~50–300x hot-path wins do not generalize to all scheduling work.
- Falsified by: many delayed/scope-conflicting high-ranked candidates still require traversal; whole-run initialization, graph changes and final integration still inspect the whole graph; additional indexes add storage and update cost.
- Lesson: report index wins as hot-path measurements (warmed repeated samples) and keep the admission/verification boundary out of the indexed path.

### "Offline recovery experiments prove live-LLM productivity" (source: RESIDENT_JOB_RECOVERY.md, REMOTE_TOOL_BATCHING.md)
- Availability gains and RPC reductions were claimed as coding-productivity or token savings.
- Falsified by: both records — resident-job recovery is "an offline execution/recovery experiment, not evidence of live-LLM productivity"; tool-batching reports use scripted provider replies (two mock requests per task) and explicitly defer live R&D yield, tokens and cost to the paired real-project evaluation.
- Lesson: lifecycle/recovery benches measure availability; real-project paired evaluation (REAL_PROJECT_EVALUATION.md) measures productivity; never map one to the other.

### "Agent count / loop firing rate tracks research progress" (source: SESSION_MONITORING_ANALYSIS_20261106.md)
- Five "running" research loops looked healthy while doing no work.
- Falsified by: the audit — 100% failure rates with dead credentials (cfr: 472/472, penrose bhs 99%), zero progress since Sept (cfr) / July (hds3m), dozens of CPU-cycles/day wasted on unverified firings.
- Lesson: preflight auth before launching, surface failures once, and measure progress separately from process health and firing counts.

## Pointers

- Source files: ADAPTIVE_SCHEDULING.md, DISPATCH_SCALING.md, RESIDENT_JOB_RECOVERY.md, REMOTE_SESSIONS.md, REMOTE_TOOL_BATCHING.md, SESSION_MONITORING_ANALYSIS_20261106.md
- Related pages: FOUNDRY, RECOVERY, OPERATIONS, PRODUCTIVITY, RSI
- Canonical code: `scripts/bench-dispatch-index.mjs`, `scripts/bench-tool-batching.mjs`, `scripts/bench-foundry-productivity.mjs`, `examples/swarm/supervised/resident-template.json`, `scripts/research_job_*.py`, `src/harness/foundry/swarm/cli.ts supervise`, `src/commands/sessions/`; evidence `validation/dispatch-index-20261014.json`, `validation/remote-tool-batching-20261010.json`, `validation/resident-job-recovery-20261115.json`.
