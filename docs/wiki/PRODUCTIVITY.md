# Productivity

## Scope

Verified host-side execution-productivity controls for the Foundry harness,
Swarm scheduler, and interactive CLI: batched scheduling, dependency-view
projection, progress-aware deadlines, read/token-count recovery, short-task
latency removal, unattended execution, and the self-improvement loop. Gains are
measured on the specific host paths only; no claim is made about live-provider
or end-to-end coding productivity without the paired real-project protocol.

Consolidates: PRODUCTIVITY.md, task-productivity-20261117.md,
short-task-productivity-20261117.md, EXECUTION_PRODUCTIVITY.md,
PRODUCTIVITY_FRONTIER.md, DIRECT_UNATTENDED_EXECUTION.md, EXECUTION_LIFECYCLE_REVIEW.md,
TOOL_BATCHING.md, TOOL_COLLECTION_LATENCY.md, SOURCE_SEARCH.md

## Verified Working Patterns

### Foundry scheduler controls (source: PRODUCTIVITY.md)

`Scheduler.claimMany` checks all reservations in one SQLite transaction;
immutable spec/ranks/allocations cached per run, mutable states reread.
Critical-path rank = own estimate + longest downstream duration; explicit task
priority wins, then rank, then task ID; opt-in `scheduling: "critical-path"`;
omitted estimates count as one unit (depth ordering).

Read/write-aware reservations: a writer excludes overlapping readers/writers;
readers may share scopes (`readScope` optional). `maxInFlightContextBytes`
caps sum of running capsule budgets; a budget that can never fit is rejected
before creating a run. `Task.dependencyViews` (RFC 6901 pointers) carries
exact values from a verified dependency artifact; full artifact stays in the
content-addressed store.

Admission command flow (from repo root, initialized store):

```bash
node --experimental-strip-types src/harness/foundry/cli.ts propose \
  --root .future-code/foundry \
  --changes examples/foundry/productivity-candidate.json
node --experimental-strip-types src/harness/foundry/cli.ts evaluate \
  --root .future-code/foundry --candidate CANDIDATE_HASH \
  --protocol YOUR_FROZEN_PROTOCOL.json --allow-exec
node --experimental-strip-types src/harness/foundry/cli.ts promote \
  --root .future-code/foundry --evaluation EVALUATION_ID --confirm
node --experimental-strip-types src/harness/foundry/cli.ts run \
  --root .future-code/foundry --tasks YOUR_TASKS.json --allow-exec
```

Progress watchdog: enable only after worker AND verifier can report useful
progress, or allow above their longest legitimate silent operation. Example
recipe for `attempts: 3` / `timeoutMs: 180000`: `noProgressMs: 30000`,
`maxRepeatedFailures: 2` (30 s is an example, not a measured recommendation).
`maxRepeatedFailures` stops on persisted identical consecutive failure
fingerprints, including stage/error/candidate/checks; different candidates stay
eligible. Progress records (adapter third arg `control.progress(...)` or
subprocess stderr `FUTURE_CODE_PROGRESS` + JSON) are at most 1024 bytes,
fingerprint <= 256 UTF-8 bytes, novelty set <= 1024 distinct fingerprints per
attempt; malformed reserved records fail the invocation when parsing is
enabled; timestamps/random IDs as fingerprints are forbidden (mask stalls).
Progress never satisfies a correctness gate, publishes an artifact, extends the
absolute deadline, or unblocks a dependant. `RunSummary.progressDensity` =
verified tasks from the initially admitted graph / measured prepared capsule
bytes; runtime-spawned children do not create extra progress; deliberately
separate from provider token billing and prompt/KV-cache behavior.

Context-ceiling fix: explicit and priority-weighted allocations cannot exceed
the immutable contract ceiling; invalid budgets rejected; capsule overflow
fails at preparation, not launch. `priorityContextShare: 1` no longer allocates
double budget. No hot-swap of binaries mid-run: pause, retain run ID + state,
upgrade all processes, resume. Verification: `scripts/bench-foundry-productivity.mjs`
— (1) virtual-clock scheduling of skewed 72-task DAG at 8 workers, (2) actual
serialized capsule bytes full vs selected dependency fields, (3) real-clock
1000 synthetic arithmetic workers x3 reps at 16 workers; overhead-only arm via
`--runtime-root <unmodified> --overhead-only --tasks 1000 --repetitions 3`.
Zero model calls.

### Read-result and token-count recovery (source: task-productivity-20261117.md)

Baseline main `e2344798ea34cc3f06fed54679b44b084d94f512`. StreamingToolExecutor
retains independent safe BASH peer receipts on sibling failure; cancels next
exclusive operation + suffix; framework uncertainty fails immediately;
operator cancellation and effect reconciliation enforced. FileReadTool uses
`countFileReadTokens` for text/notebook content with caller abort; content
whose UTF-8 byte count fits the per-file token budget needs no counter request;
larger content uses a provider count within one second (including init);
unavailable/invalid/late counts use the conservative byte bound; over-budget
bound requests a smaller range via existing error class. Signals reach Messages
SDK and Bedrock CountTokens; Bedrock inference-profile counts skip the
uncancellable profile-metadata lookup and use smaller ranges.

Paired task experiments (contract `experiments/task-productivity-20261117/contract.json`,
5 reps/arm, alternating order, 2.5 s counter observation window): affected
repair fixtures (config, code, 8-module, repair+commit/push) — baseline 20/20
repairs in 80 worker rounds with 65 useful reads cancelled by host, candidate
20/20 in 60 rounds, 0 cancelled (25% round reduction, 34.2% executed-tool
reduction). Counter cohort: stalled counter baseline 0/5 timely (right-censored
at 2.5 s) vs candidate 4/5 timely with strict observer (fifth at 2,734.07 ms,
outside unchanged 2,500 ms window); bounded JSON repair 5 requests → 0;
unavailable counter uses 35 validated smaller ranges total. **The predeclared
5/5-within-2.5s gate FAILS** (independent strict-observer repeat 4/5); retained
as open. Even-cohort median corrected to standard (average middle two):
independent replay median 1,199.32 ms. Corrected observer uses monotonic
completion time after checking and records late events separately; blocking-
event-loop regression proves the fix.

Reproduction (Node >=22.13, recorded Node 24.22.1, SDK 0.116.0):

```sh
git worktree add --detach ../future-code-baseline e2344798ea34cc3f06fed54679b44b084d94f512
node scripts/bench-task-read-recovery.mjs ../future-code-baseline /tmp/task-read-recovery.json
node scripts/bench-file-read-task.mjs ../future-code-baseline /tmp/file-read-task.json
node --experimental-strip-types --test --test-concurrency=1 \
  tests/correctness/streaming-tool-executor.test.ts tests/correctness/file-read-token-budget.test.ts \
  tests/correctness/file-read-token-count.test.ts tests/correctness/task-productivity-observer.test.ts
```

Portable auditors (authenticate archived bytes):

```sh
python experiments/task-productivity-20261117/verification/audit-read-results.py \
  validation/task-read-recovery-20261117.json --baseline ../future-code-baseline \
  --input-map experiments/task-productivity-20261117/verification/read-input-map.json
node experiments/task-productivity-20261117/verification/checker-tamper.mjs .
```

Audit PASS recomputes evidence; independent counter audit separately returns
`experimentResult: FAIL` for the missed timing target. Evidence: validation/
task-read-recovery-20261117.json (+ -independent-), file-read-task-20261117.json
(strict observer), -observer-v1- (original), -independent-observer-v1-,
-file-read-task-independent-strict-v2- (failed gate), task-productivity-verification/
file-read-task-independent-corrected-20261117.json, task-productivity-review-20261117.json.

### Short-task latency and shell handoff (source: short-task-productivity-20261117.md)

Baseline main `ccd9aabaf060893359599f82417f457d8cb87ed7`. Four host stalls:
(1) `getNewDiagnostics()` queried IDE then discarded results on missing
baseline → return immediately when no baseline; (2) advisory RPC inherited
100,000,000 ms (≈27.8 h) MCP timeout → one-second advisory deadline + caller
cancellation + matching inner MCP timeout (actual MCP tools keep their
timeout); (3) late IDE responses after reset/disconnect ← invalidate
outstanding requests, discard late results, refresh connected client at query
start; (4) backgrounded shell command without output polling ← ShellCommand
publishes successful background transitions; Bash collector wakes directly,
including between waits. `interrupt` signal transfers execution through the
existing task-registration path once, preserving partial output; when
backgrounding is disabled, kill and collect the actual interrupted result.
Task-list guidance: treat routine read/edit/verify sequence as one small task;
plan for substantive dependencies or explicit user request.

Measured (5 samples/arm, alternating, Node 24.22.1, Linux x64): Git status →
read settings → diff check 177.7 ms (baseline) → 18.6 ms (candidate), 9.55x for
this host path, unnecessary IDE requests 3 → 0. IDE error collection 112.0 →
117.7 ms (no demonstrated speedup). Unresponsive-IDE baseline capture: 5/5
still waiting at 1,500 ms limit vs candidate released at 1,004.7 ms 5/5.
Bash lifecycle probes (timeout handoff, manual backgrounding, interrupt):
baseline blocked through 250 ms window 5/5; candidate released foreground 5/5,
median event handling <1 ms, exactly-once command execution. 29 new focused
tests (8 diagnostic service, 3 inner MCP, 18 Bash/ShellCommand). First
concurrent full correctness run hit an existing 400 ms subprocess startup
deadline; serial rerun passed; recorded in validation/short-task-validation-20261117.json.

### Execution productivity and accounting (source: EXECUTION_PRODUCTIVITY.md)

Six runtime gaps closed: commit-driven notifications + generation checks before
waiting + cross-process SQLite `data_version` checks interrupt idle supervision;
monotonic prepare/execute/verify timings + nested tool/RPC time + provider
admission/reply timestamps; exact UTF-8 preview envelopes with receipt fallback
(`recall(receipt, offset, length)` retrieves exact output; mandatory
instructions/tool defs/args must still fit the envelope or task fails visibly
with `CONTEXT_OVERFLOW`); trigger-maintained `agent_request_totals` projection
(rebuildable in-transaction; includes unknown outcomes, late replies,
fallback/control-plane requests, every objective revision exactly once;
missing run-total row blocks admission; `rebuildRequestAccounting(store)`
reconstructs without resetting spend); bounded RPCs for non-cooperating
adapters with terminal reconciliation waking waiters; provider input pressure +
measured bottlenecks feed recovery/reflection (frozen acceptance stays
independent).

Exploratory checkpoints default to **on-change** when `checkpointEveryMs`
configured (input key includes patch, exact verification feedback, completed
remote-job evidence); `checkpointCadence: "periodic"` for time/unobserved-state
checks. Phase sums measure **worker time**, not critical-path wall time; tools
nested in execution, remote RPCs nested in tool time; must not be summed.
Crashed/unmeasured attempts get no fabricated durations; report exposes
measurement coverage. No model call for status/timing/polling. Cross-process
idle waits check SQLite generation at most every 250 ms. Evidence:
validation/execution-productivity-20261010.json (SQL aggregate vs indexed total
lookup at 100/10,000/100,000 rows; no live model calls). Reproduce:

```sh
node --experimental-strip-types --test tests/foundry/execution-loop.test.ts tests/foundry/context-envelope.test.ts
node --experimental-strip-types scripts/bench-request-accounting.mjs
node --experimental-strip-types scripts/bench-foundry-productivity.mjs --tasks 1 --repetitions 10 --overhead-only
```

### Productivity frontier model (source: PRODUCTIVITY_FRONTIER.md)

Falsifiable engineering target, not a published comparative result. Path
selection: quick question → interactive/bare CLI (no Foundry for trivial
queries); one bounded local task → `swarm run` + `swarm integrate`; multi-file
DAG/experiments/remote/uncertain → `swarm supervise`. `swarm recommend --tasks
TASKS.json` = conservative advisory classification (no tool execution, no
recipe rewrite, no check weakening, no performance certification).

Model: T = W*[s + (1-s)/k] + O + L; verified-objectives/hour = q/T;
quality-adjusted speedup = (q_F/T_F)/(q_B/T_B) where W = productive sequential
hours, s = serial fraction, k = effective workers, O = coordination/verification
overhead, L = lost work (failed attempts + restart/context reconstruction),
q = P(independent verified completion). Gain condition:
W(1-s)(1/k_B - 1/k_F) + (L_B - L_F) > O_F - O_B. Reproduce:

```sh
node --experimental-strip-types scripts/model-productivity-frontier.mjs
node --experimental-strip-types --test tests/foundry/productivity-theory.test.mjs
```

Manifest `examples/productivity/` labelled `UNMEASURED_HYPOTHESES`, output
`FORECAST_ONLY_NOT_BENCHMARK`. Empirical acceptance targets (not achieved
claims): small tasks p50/p90 <= 110% of best matched comparator with no lower
independent acceptance rate; long R&D >=2x verified objectives/hour with no
higher cost against both strong baselines; same model/access terms; freeze
commits/verifiers/hardware/datasets/budget and retain failures; missing
provider tokens, altered checks, contaminated data = unknown/void.

### Unattended execution and delivery policy (source: DIRECT_UNATTENDED_EXECUTION.md)

Delivery phase detection eligible only after an explicit delivery hint in the
latest trusted human request; tool output/child messages/host reminders cannot
supply it; Git research fixtures alone do not enable it. A successful paired
simple Git stage/commit/push effect enters delivery; missing/duplicate/failed/
interrupted/backgrounded/ambiguous batch receipts release it; further
implementation or test/experiment command releases it; fresh human steering
clears phase + old intent. Default remains **120 s per model request / 240 s
cumulative model-stream time per foreground query**; thinking/retry heartbeats
cannot extend; not a token cap on the goal; uncertain effects reconciled before
another attempt.

Unattended default: question/plan validation and terminal/print/prompt-tool/SDK
permission adapters suppress dialogs; forced hook requests pass through the
same final suppression; remaining `ask` decision becomes a visible denial with
original prerequisite and reason. `FUTURE_CODE_INTERACTIVE_PROMPTS=1` re-enables
legacy interactive workflow (active-goal trusted interaction preference still
required). Child shells default `GIT_TERMINAL_PROMPT=0` + empty `GIT_ASKPASS`;
configured noninteractive credential helpers remain available. Default `/goal`
has no lifetime total-token or continuation-count ceiling (regressions for >1M
continuations and `Number.MAX_SAFE_INTEGER` cumulative output); provider context
windows and per-response limits still apply; explicit caller limits, operator
pauses, failed acceptance still enforced. Validation:

```sh
node --experimental-strip-types --test --test-concurrency=1 \
  tests/correctness/direct-execution.test.ts tests/correctness/git-delivery-policy.test.ts \
  tests/correctness/goal-decision-flow.test.ts
node --experimental-strip-types scripts/bench-direct-execution.mjs 0a73ff09cfab31e8694871f2d59a52aee9806514
```

Component comparison validation/direct-execution-measurements-20261116.json
(30 ms scaled deadline; cancelled thinking stream is not a completed task);
validation/direct-execution-validation-20261116.json binds checks to source
hashes.

### Execution lifecycle and self-improvement isolation (source: EXECUTION_LIFECYCLE_REVIEW.md)

Follows goal-continuity/compact-continuation changes. Corrected: fallback flag
left set → consume each fallback event once, collect admitted tools before
replacement; fallback after tool admission → preserve calls/receipts/executor,
collect outcomes before next request; sanitized history → rebuild actual request
view incl. fresh objective anchor; detached-promise tool failure → convert to
paired error results, retain partial evidence, finish queue bookkeeping; empty
tool stream → explicit failure, never invented success; branch-switch
self-improvement → managed checkout, unique proposal branches, private
analysis/change worktrees; build/tests in proposer's workspace → verify
committed candidate in a fresh worktree, reject source mutation; candidate
changing its own checks → freeze baseline validation inputs, retain proposals
for independent review; child exit/timeout/output errors → separate
stdout/stderr, enforce byte/deadline budgets, preserve exit status, drain POSIX
process groups; background read errors/crash markers → catch scheduler errors,
reconcile only kernel-confirmed dead owners, record recovery as failure.

Execution contracts preserved: concurrent-safe reads overlap; exclusive writes
ordering barriers; context modifiers finish before next exclusive tool;
Bash failures retain sibling cancellation without cancelling the root goal;
collected partial result visible with "effects may already exist — reconcile
before retry" diagnostic; executor discard permitted only before tool
admission. Self-improvement: opt-in, source repo cloned into managed state (not
foreground directory layout); candidate cannot certify edits to existing tests/
validation scripts/dependency/build/CI config (new regression test files
allowed); trusted lane runs the repository's five Node gates (not Bun), stops
at first failure; automatic promotion limited to clean managed main matching
admitted base with fast-forward to exact verified commit; push separately
opt-in. Ledger is advisory history, not a quota scheduler; closes dead-owner
markers as errors. Private worktrees/process groups are not an OS sandbox.

Focused verification:

```sh
node --experimental-strip-types --test tests/correctness/model-fallback-effects.test.ts \
  tests/correctness/streaming-tool-executor.test.ts tests/correctness/self-improve-isolation.test.ts \
  tests/correctness/self-improve-scheduler.test.ts tests/correctness/goal-context.test.ts
```

Regression evidence and five gates: validation/execution-lifecycle-20261109.json.

### Bounded tool batches (source: TOOL_BATCHING.md)

`Hands` batches tool calls: `read_file`/`list_files`/`search_files` up to 4
concurrent reads; identical name+args share a single execution; `write`, `edit`,
`delete` run in caller order then produce one canonical scoped snapshot;
`run_job` supports up to 8 concurrent control RPCs in the adjacent job group.
`checks`, `spawning`, `claims`, `findings`, `progress`, `recall` remain
individual boundaries (each its own batch boundary); `invoke_capability`
stays an individual boundary; the surface microbatch is guarded. A failed
transaction leaves all calls undispatched; restart replays outstanding calls
without re-charging; a private workspace is discarded on cancel/crash. Optional
host capability `Hands.batchPolicy = { reads: 4, writes: true }`; remote host
groups are bounded to 32 calls. No cross-turn read cache. Budget exhaustion
rejects an oversized group before any effect. Benchmark:
`node --experimental-strip-types scripts/bench-tool-batching.mjs --runtime-root /path/to/baseline --repetitions 10`
with scripted provider replies and 40 ms service delay, baseline/candidate/
candidate/baseline order. Tests: tests/foundry/tool-batching.test.ts.

### Tool collection latency (source: TOOL_COLLECTION_LATENCY.md)

Baseline d1a574b9369e49659ce4bb306e07d009bfde50af. Three defects fixed: (1) an
exclusive tool froze the event loop — readiness now respects the exclusive
barrier; (2) progress accumulated observers on unfinished siblings — 502 → 0
observers, existing progress/completion notifications reused, rejection wakes
the collector; (3) optional labels blocked work when
`FUTURE_CODE_EMIT_TOOL_USE_SUMMARIES=1` — feature off by default, take the label
only if ready, cancel late display work, reject late output. Measured (5
samples/arm, scripted provider, 40 ms service delay): healthy two-tool batch
1.95 → 2.09 ms (**no demonstrated speedup**, 0.14 ms difference); exclusive
tool + unknown: 5/5 timed out at 3 s → 5/5 finished median 32.22 ms; operator
cancellation 5/5 → 32.34 ms; 500 progress + unfinished sibling observers
502 → 0, median 22.58 → 19.62 ms; one 250 ms label delay 250.53 → 1.33 ms;
twelve 75 ms labels 915.03 → 1.79 ms. 30 ms completion/cancellation trigger
fixtures; 3 s parent watchdog; zero live model requests; 21 focused tests
(streaming-tool-executor.test.ts, opportunistic-task.test.ts); freeze cases run
in a child process; Bun 1.4.4 smoke check. Reproduce:
`node --experimental-strip-types scripts/bench-tool-collection.mjs --baseline ../future-code-baseline --samples 5`.
Evidence: validation/tool-collection-20261115.json +
tool-collection-validation-20261115.json.

### Source search (source: SOURCE_SEARCH.md)

Review baseline main `bf7c34461793bb7ef8e422c5fefdffd72d89d996`. Added bounded
`search_files` to local and remote Swarm workers. Request JSON:
`{"query":"reserveRequest","path":"src/runtime","limit":20,"contextLines":3}` —
case-sensitive single-line literal 1-256 UTF-8 bytes, no regex/glob/shell
interpolation/external `rg`; up to 7 `additionalQueries`; zero-based
`matchedQueryIndices`; `contextLines` up to 20 lines/side, context bounded to
8 KiB; results carry matches (file path, 1-based line, excerpt, truncated
flag), inclusive `nextCursor {"path":"…","line":123}`, and page-local
scannedFiles/skippedFiles/bytesRead. The cursor is a location, not a snapshot
certificate (stale after edits/checks/worker replacement). Bounds: inventory cap
16 MiB fails visibly; at most 256 files/page; per-file limit min(
maxToolOutputBytes, 1 MiB); reads stop at the first 16 KiB chunk containing a
NUL byte; scan reserves min(8 MiB, 64*file-size-limit)/page; default 20
matching lines, configurable 1-100; excerpts <= 40 chars before / 80 after;
scan loops observe the tool deadline and return a continuation. Read-only and
replay-safe; shares the 4-slot batch and duplicate-call dedup; edits/checks/
jobs/control remain ordering barriers. Benchmark `--mode browse` vs `--mode
search` (listing + 32-file read batches vs bounded literal search): scripted
provider requests 16 → 3, tool calls 263 → 2, encoded request bytes
527,866 → 16,340, median host time 3,088 ms → 797 ms; known-file edit two
requests/one tool call both arms, 512 → 697 ms median. Evidence:
validation/source-search-20261015.json (10 reps/arm, 50 trials all pass).
Tests: tests/foundry/source-search.test.ts, tool-batching.test.ts,
remote-tool-batching.test.ts.

## Falsified Hypotheses

### Activity or repeated successful Bash results imply completed work

The Git latency policy recognized only complete short Git requests; repeated
`rg`/`cat`/`ls`/`git status` calls looked like implementation. Falsified by:
Diligence-20261116 direct-action fixes and the delivery-policy tests show the
host only treats a small bounded set of simple shell observations as
observations (never as completed work), and delivery entry requires an explicit
human delivery hint. Lesson: activity and observation receipts are not proof;
a model completion claim still requires independent verification.

### A single 5/5 timely counter cohort is a stable performance guarantee

The predeclared independent gate was "5/5 candidate repairs within 2.5 s".
Falsified by: the independent strict-observer repeat measured 4/5 timely with
the fifth candidate at 2,734.07 ms, correctly recorded outside the window; the
gate FAILS and stays open. Lesson: one cohort result is not a guarantee across
repetitions; retain unfavorable observations and report failed gates separately
from mechanism verification.

### Token counting via a remote endpoint is required before every large file read

A 20 KB JSON read crossed the rough-estimate threshold and requested API token
counting, inheriting the inference client's 600,000 ms timeout. Falsified by:
the counter experiment shows a conservative UTF-8 content-byte bound serves
when within the file budget (bounded JSON repair: 5 counter requests → 0), and
a one-second counted fallback with smaller-range recovery handles everything
else. Lesson: avoid remote work for a local operation when a sufficient local
bound exists; an uncertain count must never be treated as permission to emit a
large result.

### A cancellation/timeout path that appears to release foreground work is delivering

Baseline Bash lifecycle probes stayed blocked through 250 ms in 5/5 runs;
the "old behavior" of `interrupt` deliberately kept the process alive without
transferring it to a background task. Falsified by: shell-handoff probes show
the candidate publishes background transitions and wakes the collector in 5/5
runs, exactly once — but these measure handoff responsiveness, not shell
execution time, and a cancelled thinking stream is never a completed task.
Lesson: bounded waiting is not a productivity speedup; measure the specific
path and label its scope precisely.

### Tool batching or collection speedup is measurable on a healthy short batch

Two independent candidates each target a latency-reclaiming mechanism: bounded
read batching (up to 4 concurrent reads) and collector stall removal.
Falsified by: the healthy two-tool batch measured 1.95 → 2.09 ms
(TOOL_COLLECTION_LATENCY.md) — no demonstrated speedup, 0.14 ms difference —
while the real defects only showed up under exclusive/unknown tools, operator
cancellation, and label-bearing configs. Lesson: on an already-healthy path the
batching machinery is neutral; measure degraded configurations before claiming
a productivity win, and keep the mechanism because it bounds worst-case
latency, not because it accelerates the common case.

## Pointers

- Tests: tests/foundry/productivity.test.ts (scheduler controls), tests/foundry/kernel.test.ts, tests/foundry/commands.test.ts, tests/foundry/lifecycle.test.ts (run via `node --experimental-strip-types --test`); tests/foundry/execution-loop.test.ts, tests/foundry/context-envelope.test.ts; tests/foundry/productivity-theory.test.mjs; tests/foundry/tool-batching.test.ts, tests/foundry/source-search.test.ts, tests/foundry/remote-tool-batching.test.ts; tests/correctness/streaming-tool-executor.test.ts, file-read-token-budget.test.ts, file-read-token-count.test.ts, task-productivity-observer.test.ts, direct-execution.test.ts, git-delivery-policy.test.ts, goal-decision-flow.test.ts, model-fallback-effects.test.ts, self-improve-isolation.test.ts, self-improve-scheduler.test.ts, goal-context.test.ts.
- Scripts: scripts/bench-foundry-productivity.mjs, scripts/bench-request-accounting.mjs, scripts/bench-task-read-recovery.mjs, scripts/bench-file-read-task.mjs, scripts/bench-short-task-latency.mjs, scripts/bench-shell-handoff.mjs, scripts/bench-direct-execution.mjs, scripts/bench-tool-batching.mjs, scripts/bench-tool-collection.mjs, scripts/model-productivity-frontier.mjs, scripts/compare-agent-productivity.mjs (live paired harness).
- Experiments/contracts: examples/foundry/productivity-candidate.json, examples/foundry/spec.json, examples/productivity/ (UNMEASURED_HYPOTHESES manifest), experiments/task-productivity-20261117/contract.json + verification/ audit scripts.
- Validations: validation/task-read-recovery-20261117.json, task-read-recovery-independent-20261117.json, file-read-task-20261117.json, file-read-task-observer-v1-20261117.json, file-read-task-independent-observer-v1-20261117.json, file-read-task-independent-strict-v2-20261117.json, task-productivity-verification/file-read-task-independent-corrected-20261117.json, task-productivity-review-20261117.json, short-task-latency-20261117.json, shell-handoff-20261117.json, short-task-validation-20261117.json, execution-productivity-20261010.json, direct-execution-measurements-20261116.json, direct-execution-validation-20261116.json, execution-lifecycle-20261109.json, tool-collection-20261115.json, tool-collection-validation-20261115.json, source-search-20261015.json.
- Related: [SCHEDULING](SCHEDULING.md), [FOUNDRY](FOUNDRY.md), [VERIFICATION](VERIFICATION.md), [EVIDENCE](EVIDENCE.md), [OPERATIONS](OPERATIONS.md), [RECOVERY](RECOVERY.md).
