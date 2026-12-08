# Goal liveness and working context

`/goal <objective>` now creates a durable execution goal. `/goal --auto <objective>`
is an alias. A normal model end-turn continues the unfinished goal, including
when a custom output style is selected. There is no default 32-turn ceiling.
Ordinary conversations without a goal still finish normally.

Use `/goal --limit N <objective>` for a finite continuation budget (1–100000),
`/goal --pause` to stop automatic work, `/goal --resume` to restart the configured
goal, and `/goal --status` to inspect its durable state. Existing finite budgets
are preserved; reissue `/goal <objective>` to switch an old bounded goal to
continuous operation. Resuming a bounded goal explicitly authorizes another
batch and preserves its total lifetime counter. Restarting the CLI never resets
that counter or authorizes another bounded batch.

The host yields to queued user input and task notifications before adding an
autonomous continuation. A dispatcher subscribes directly to queue/guard
changes and checks readiness every second as a fallback. It never starts a
second foreground query or bypasses an active local command UI. A new user
question is no longer required to wake an idle queue.
Urgent input interrupts only the current turn, preserving the active goal for
the follow-up. An explicit operator cancellation still pauses the goal.

Queued input is acknowledged immediately. The query guard, including its
dispatch ownership epoch, is the only foreground execution lock. A cancelled
adapter or completed turn's unfinished bookkeeping promise cannot retain a
second queue lock. Late failures and cleanup are fenced from newer requests;
foreground preparation/dispatch errors appear in the conversation.

The whole human instructions `continue`, `resume`, `keep going`, `go on`,
`继续` and `继续工作` resume a paused durable goal with its existing limit and
lifetime counter. Repeated instructions do not reset an already-active batch.
Task notifications and meta messages cannot rearm the root goal. An explicit
resume acknowledges the existing goal-file report; a fresh report is still
evaluated, so a stale blocker cannot immediately park resumed work again.

SessionStart hooks run before UserPromptSubmit, under the input's guard
reservation. Their rejection is observed immediately and their original
invocation is reused after a timeout. Required hook context is never bypassed
or injected twice. Startup-hook waiting and read-only system/user context
loading have a 120-second preparation deadline. Set
`FUTURE_CODE_PREPARATION_TIMEOUT_MS` to 1000–3600000 ms to tune it. A stalled
phase displays its name and an error, releases the request and retains the
goal/checkpoints. This deadline does not govern tools, external jobs or human
permission decisions. Completion observers run after synchronous turn cleanup
and cannot keep the next queued request waiting.

While a query runs, its spinner reports preparation, compaction, model/API,
tool/job execution and stop-hook phases every 15 seconds, with elapsed time,
time since observed activity and estimated context tokens. These updates are
UI telemetry: they add no conversation messages and make no model requests.
Activity is not proof of accepted progress. Approval dialogs still identify
requests awaiting operator input.

A silent model read expires after 180 seconds without model content, even if
transport heartbeats continue. `FUTURE_CODE_MODEL_IDLE_TIMEOUT_MS` can set
1000–3600000 ms. Before tool admission the host keeps reconnecting with capped
backoff in the default unattended retry mode (`FUTURE_CODE_UNATTENDED_RETRY=0`
opts out and retains one reconnect). After tool admission it collects the
existing tool results and continues with those receipts instead of replaying
effects. Transient transport failures and retryable HTTP responses remain
visible waits and resume automatically when service returns. A terminal
provider failure retains the actual error in durable goal state and returns
an error outcome. Long-running tools/jobs are not cancelled merely for being
quiet; their own deadlines and durable supervision remain authoritative.

Active interactive goals use a window-scaled working-context target for proactive
compaction: 80% of the provider's working window, floored at 64000 tokens and
never above the existing provider/output-reserve threshold. A flat 64000-token
cap compacted large-window models far too early (e.g. ~38% of a 167000-token
window); scaling defers compaction until real headroom is consumed while keeping
small-window behavior unchanged. Set `FUTURE_CODE_WORKING_CONTEXT_TOKENS` to
16000–1000000 to pin an explicit target. Existing compaction-disable settings and
smaller thresholds take precedence. Ordinary
conversations, short contexts and noninteractive agents retain their previous
thresholds. Retirement uses the existing summary, transcript and restore
pipeline; it does not delete evidence or alter acceptance checks.

Tool result batches now have a default 32000-character aggregate budget,
enabled even without remote feature flags. The existing storage pipeline
saves full oversized outputs before replacing them with a preview and file
reference; it makes no summarization-model request. Read's self-bounded output
and non-text content retain their existing exemptions. Small outputs are not
offloaded when a reference would make them larger. Previously seen results
retain their decisions, and recorded previews are re-applied identically on
resume. A storage failure keeps the original content.

Set `FUTURE_CODE_TOOL_RESULT_BUDGET_CHARS` to 8000–1000000 to tune the batch
target; a valid local setting takes precedence over the remote override.
`FUTURE_CODE_DISABLE_TOOL_RESULT_BUDGET=1` or an explicit false remote flag
disables this optimization when provisioning a conversation. The budget is
a target, not a reason to discard evidence or alter a previously cached prefix.

Completing an operational goal requires a successful verification tool result
for the current objective. Record its tool-use ID as `Verification receipt:`
beside `Status: completed`. An open milestone, failed or background check,
or completion report without a matching receipt keeps the goal active. The
report requests REVIEW for the verified work. The terminal redirects decision dialogs
and suppresses routine authorization requests during unattended goals. After
two corrections it changes recovery strategy. A configured `--fallback-model`
can take over in the interactive CLI. Repeated handoffs keep the goal active
with retry delays that grow to 30 seconds. An operator pause or queued input
can interrupt the delay.

Ordinary `future-code --print` commands run actionable objectives through the
same goal loop. Empty replies from an available model trigger automatic
recovery. Reopening an interactive session restarts its saved active goal
after queued input is handled. A configured pause or turn limit takes priority.

For model-reported hardware, network, or model API failures, the terminal
can pause an objective when the current goal report cites a matching tool
failure observed for that goal and describes the attempted recovery:

```text
Status: blocked
Blocker: Required executor is offline: device unavailable
Blocker type: hardware
Recovery attempted: Reconnected and checked device health; executor still offline
External action required: Restore power to the executor
Failure receipt: toolu_failed_executor_probe
```

The recognized types are `hardware`, `network` and `provider`. An ordinary
test failure or a denied tool route still leaves the agent responsible for
diagnosis and alternate permitted work. The host reports the device or service
failure and the required restoration. After restoring it, `/goal --resume`
rechecks the objective.

Caller limits, state corruption, API failure, tool cancellation and stop-hook
prevention are also reported before pausing. Child/SDK failures cannot pause
the main thread's goal.

Supervised Swarm objectives automatically replan missing acceptance evidence
before or after integration, within their existing authority, scientific
obligations and request/replan budgets. Replacement runs cannot hide unresolved
conflicts, stale claims or unreconciled external effects. Those remain explicit
until their ledger is reconciled/adjudicated. Objective-level errors and durable
recovery failures appear first in progress reports, even when many workers have
failed. Deferred provider recovery retains its retry deadline and remains
attached; reporting activity alone never counts as progress or completion.

Run `node scripts/test-correctness.mjs` and `node scripts/test-commands.mjs` for
the liveness regressions, plus the standard resilience/Foundry/Swarm gates.
These offline checks cover runtime policy and recovery, not live-provider R&D
speed or a packaged CLI certification.

Source changes do not update an already-running executable. Rebuild the CLI
in a dependency-complete checkout (`./build.sh`), then restart the updated
executable and resume the saved session in the same project. Preserve the
project's `.future-code` state and session transcript when doing so.

## Objective drift prevention, automatic objective execution, and dual-horizon adaptation

An unfinished root objective survives follow-up subtasks and corrections, even when they share no vocabulary with it. Only `/goal [--horizon short|long] <objective>` or an explicit transition (`New objective: ...`, `New task: ...`, `Switch goal to ...`, `Instead of X, do Y`, `新目标：...`) replaces it. An actionable request, including `Could you fix ...?`, arms a new goal when none is unfinished. The host:

1. **Supersedes the prior objective** in `.future-code/goal-autonomy.json`, increments the monotonic `revision` counter, records the superseded objective in `previousGoal` and `supersededGoals` (up to 8 entries), and appends an audit record to `.future-code/goal-history.jsonl`.
2. **Synchronizes `.future-code/goal.md` on disk** with the new active objective (`Status: in_progress`, `Supersedes: <previousGoal>`). Before replacing a mismatched report, it preserves the old contents in `.future-code/goal-report-<id>.md` and records the archive path in goal history. Unsafe/unwritable reports produce a visible error.
3. **Binds reports and milestones to the objective**: the report H1 must identify the active objective; a mention in its body or `Supersedes` field is insufficient. A different report cannot request completion/review or supply the next milestone. At continuation, any mismatched report is archived and repaired, including entirely unrelated objectives.
4. **Preserves mid-flight steering constraints**: follow-up instructions, ordinary corrections and negative constraints are persisted without replacing the root objective or resetting an active continuation budget. Up to 64 distinct notes are retained; exceeding the count or serialized-state bound raises an error before changing durable state instead of silently evicting earlier instructions.
5. **Anchors each model request after compaction**: an ephemeral `[Host Current Objective]` includes current root authority, steering, pause/review state and the matching unverified milestone frontier. It is read from durable state outside cached system/user context and is never appended to the saved transcript. Compaction summaries separately preserve the active objective and distinguish superseded history.
6. **Audits self-recoverable blocker reports**. `goalFileOutcome` requires observed hardware, network, or model API failure evidence. A successful retry retires the earlier failure receipt for that operation. Active goals also keep persistent stream-stall recovery enabled.
7. **Adapts across short- and long-term projects**: `classifyGoalHorizon` selects sprint or milestone guidance. Checkpoint-change detection hashes contents, while blocker acknowledgment retains write identity so a fresh identical failure is still considered. An unchanged checkpoint is advisory: it cannot justify interrupting useful reasoning or a healthy running job. Repeating the same failed action without evidence still calls for diagnosis and a changed approach.
8. **Supports supervised Swarm objective supersession**: `superviseSwarm` and `swarm/cli.ts supervise --supersede` allow replacing an unfinished objective's goal and task plan in-place once external jobs are reconciled, recording a new revision and `objective.superseded` event while keeping completed objectives immutable.

The main-thread request view keeps the historical message prefix unchanged. Invariant execution guidance is supplied once in a stable prefix, and routine continuations append short deltas. The fresh tail anchor carries current authority, steering and horizon. The policy and anchor both participate in the normal context-limit estimate. Older full-form reminders may be retired only at an explicit context-retirement boundary; deleting them in steady-state requests can invalidate provider prefix reuse. Full-form guidance remains the default for callers that have not installed the invariant policy. Human messages, assistant/tool pairs, check results and the durable transcript remain intact. See [objective focus and context efficiency](OBJECTIVE_FOCUS_AND_CONTEXT_EFFICIENCY.md) for measured scope and limitations.
