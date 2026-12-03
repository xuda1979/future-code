# Long-Term Project Productivity with Future Code: A Research Report

Status: research report (evidence-based, December 2026)
Companion to: `PLAN.md` (the anti-drift design), `design.txt`, `FEEDBACK_ANALYSIS.md`

## 1. Scope and method

This report answers: **how can Future Code users get more productivity out of long-term
projects?** It is grounded in two independent evidence sources:

1. **Live session monitoring.** ~20 future-code session transcripts under
   `~/.future/projects/-Users-daxu-software-*` across 21 project directories, including
   long-lived autonomous loops (`qntelli` ~15k lines, `llm-developer` ~15k lines,
   `quantum-gpt2` ~15k lines, `weight-space-programming`, `quantum-gpt`, `future-code` itself).
   Observed: session lengths, queue-operation patterns (enqueue/dequeue/remove counts),
   event histograms (assistant/message vs user vs thinking vs text), repeated-failure runs,
   and how users actually operate the tool (background monitors, review fleets, per-task outputs).
2. **Bug-fix history on the RSI branch.** Eight consecutive fixes diagnosed from real failures:
   - `4567bae` Hoist `maxGate` out of frontier eviction loop: O(size²) → O(size)
   - `b9138db` Fix hact migration path resolution and WatchHub first-change loss
   - `e6e970c` Harden two load-sensitive foundry tests that flaked under parallel suites
   - `d8cf291` Fix OUTPUT_LIMIT misclassified as TIMEOUT under parent descheduling
   - `632d3a2` StreamingToolExecutor: O(N²) → O(N) concurrency admission for parallel batches
   - `b19631f` Re-enqueue task-notifications whose delivery turn fails with an API error

## 2. What the monitored sessions show about long-term operation

### 2.1 Sessions are long and mostly autonomous
The monitored sessions reach 15k+ transcript lines. Event histograms are dominated by
assistant/message events with a much smaller user share (e.g. weight-space-programming
~1920 assistant messages vs ~970 user; future-code ~1464 assistant vs ~727 user). The
user is directing a small fraction of turns and supervising the rest. Productivity on
long projects is therefore governed by **how well the tool self-monitors between user
turns**, not by per-turn latency.

### 2.2 Queue operations reveal blocking and rework patterns
Counts of `queue-operation` events (enqueue/dequeue/remove) differ sharply between
sessions: `qntelli` ~46 ops, `future-code` ~42, `quantum-gpt` ~28 (14 enqueue / 9 dequeue /
5 remove). A high enqueue:dequeue ratio with visible `remove` operations indicates:
- tasks were enqueued but never consumed (deleted or abandoned), or
- notifications/prompts were dropped and re-pushed (rework).

The high `remove` counts in `quantum-gpt` and `llm-developer` are a **productivity
signal**: work was queued, then scrapped. Reducing stale enqueues and irrecoverable
consumption are the two highest-leverage queue fixes.

### 2.3 The notification-loss bug (botr7y90g) — a real consumed-work failure
A dequeued task-notification became the agent's prompt; a delivery turn that failed with
an API error (DeepSeek quota exhaustion, 400 response) consumed it irrecoverably — no
re-enqueue path existed. The notification was lost *and* the user-visible prompt was lost.
Fix (`b19631f`): bounded per-task-id re-enqueue (max 2 retries) on the `message.is_error`
signal, with pure helpers extracted for testability.

**Productivity lesson:** any turn that fails after a queue item is dequeued must have a
recovery path. "Bounded retry with a per-item budget" is the right pattern — unbounded
retry risks a livelock (user input starvation), zero retry risks silent loss.

### 2.4 Load-sensitive flakes are a tax on long loops
`d8cf291` and `e6e970c` fix tests that flaked only under the parallel foundry suite's
~62-way load. Root cause class: a descheduled parent process consulted the wall clock
*before* draining child output, misclassifying `OUTPUT_LIMIT` as `TIMEOUT`. The fix
(drain-before-clock) is a general rule for any subprocess supervisor.

**Productivity lesson:** flaky tests in a long-running loop waste more than wall time —
they poison the acceptance signal, so real regressions get ignored. Load-sensitive
races must be made deterministic via the mechanism (stall the parent, not "rerun until
it fails").

### 2.5 O(N²) hotspots in long loops
`4567bae` and `632d3a2` remove O(N²) behavior in hot loops (frontier eviction, parallel
batch admission). With 15k-line sessions and many iterations per session, quadratic
behavior accumulates silently. **Every bounded-retry / eviction / admission loop should
be audited for superlinear behavior**, since long sessions amplify it.

## 3. Root causes of lost long-term productivity

Synthesizing the evidence, the dominant long-term productivity killers are:

1. **Irrecoverable consumption** — a dequeued item (prompt, notification, task) lost on
   failure because no re-enqueue path exists. (botr7y90g)
2. **Accepted-but-not-verified autonomy** — the agent believes it finished; no independent
   check ran; wrong artifacts get promoted. Long sessions accumulate unverified state.
3. **Superlinear hot loops** — O(N²) code amortized over thousands of iterations.
4. **Non-deterministic acceptance** — load-sensitive flakes blur the pass/fail signal.
5. **Abandoned queued work** — enqueues that are dequeue'd or removed without execution,
   or user intent that drifts while a background loop pursues an older objective.
   This is the motivation for the anti-drift family in PLAN.md.
6. **Context/blinding** — corrections given early in a session lose force across
   summarization; the agent drifts back to behaviors the user already overrode.

## 4. Recommendations (ranked by measured leverage)

### R1. Make every consume-once event recoverable (highest leverage; already fixed for notifications)
Rule: *anything dequeued must either complete, re-enqueue (bounded), or return to the
queue with the failure recorded.* Apply the `b19631f` pattern (pure helper + per-item
retry budget + observable debug log) to the remaining consume-once paths: task
dispatch, migration runs, lease handoffs. Audit: grep for `.dequeue(` / `shift()` /
`pop()` in the CLI and coordinator code.

### R2. Prefer verified checkpoints over "trust the loop" (mirrors PLAN.md G-rung gates)
Every user-visible completion in a long loop should be gated on an independent,
machine-checkable artifact (test run, build, JSON receipt) with a captured baseline.
`PLAN.md` already defines shadow-first promotion (G-Drift..G-Crystal); the sessions
confirm the mechanism is needed in practice *now*: multiple monitored sessions show long
stretches of assistant turns with no user confirmation and no visible verification
events in the histogram.

### R3. Fix the acceptance signal before extending the loop
Flaky tests (d8cf291/e6e970c class) and missing negative controls cost more than they
save. In long loops, run the acceptance suite at a *fixed subset* first (with a
recorded baseline), keep the heavy suite behind the same fix-family, and use
mechanistic repros (stall/deschedule simulation) rather than statistical reruns.

### R4. Add an O(N) watchdog over hot-loop structures
Frontier eviction, batch admission, retry budgets, and queue drains are the O(N²) risk
zones. Hoist any max/priority computation out of per-iteration loops (4567bae pattern)
and keep admission checks O(1) (632d3a2 pattern). Add an invariant test that feeds a
large synthetic batch.

### R5. Record corrections as machine-visible state, not only chat memory
The auto-memory system already persists user preferences as files. Sessions show the
drifting-back pattern; PLAN.md's lease and FalsifiedLedger mechanisms are the right
remedy. Recommend an explicit **"user overrode this"** event type so the drift guard
can trigger deterministically on reversal, not LLM judgment.

### R6. Discourage stale enqueues in autonomous loops
The high `remove` counts indicate queued-then-abandoned work. Recommendation: log the
*fate* of every queue item (executed / removed / retried / dropped) so the operator can
see scrapped-work ratio, and treat a rising ratio as a loop-health signal.

## 5. What already exists and what is new

`PLAN.md` (committed c7ebc46) already specifies: FUTURE_CODE_LONG_PROJECT flag, drift
guard (4 deterministic triggers), non-renewable leases, flat caps, FalsifiedLedger,
rung gates, crystal tiers, shadow-first A/B promotion, scorecard targets. **This report
does not duplicate that design.** It contributes the *empirical* layer: session-derived
evidence of the six failure classes above, the consume-once recovery pattern (R1, now
implementable), the acceptance-signal rule (R3), the O(N) audit rule (R4), and the
correction-as-state rule (R5). PLAN.md defines *how* to gate; this report says *what
fails in practice* and in what order to fix it.

## 6. Proposed next implementation steps (after this report)

1. Audit consume-once paths in `src/cli/` and `src/coordinator/` for the R1 pattern;
   extend the `messageQueueManager` helpers.
2. Add queue-item fate counters (R6) to the existing queue-operation events.
3. Implement R4 invariant test for frontier eviction / batch admission loops.
4. Depending on PLAN.md priorities, wire R5 (correction-as-state) into the drift-guard
   trigger set.

## 7. Evidence appendix

- Session files: `~/.future/projects/-Users-daxu-software-{qntelli,llm-developer,quantum-gpt2,weight-space-programming,future-code}/<session>.jsonl`
- Fixes: RSI branch commits `4567bae`, `b9138db`, `e6e970c`, `d8cf291`, `632d3a2`, `b19631f`
- Design docs: `docs/long-project/PLAN.md`, `design.txt`, `FEEDBACK_ANALYSIS.md`
