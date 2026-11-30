import { DeferredAttemptError, persistContinuation } from "./continuation.ts";
import { randomUUID } from "node:crypto";
import { shouldRerankAfter } from "./adaptiveScheduling.ts";
import { Store } from "./store.ts";
import { conflicts, digest, encodeCapsule, invariant, validMeasurement, validateTasks, validateEvidence, progressDensity } from "./kernel.ts";
import { accessConflicts, compilePlan, projectDependency } from "./productivity.ts";
import { ensureRunFabric, recordTaskAccepted, recordTaskFailure, refreshRunAllocations,
  registerTaskGoals } from "./evidenceFabric.ts";
import { blockDependents, ensureSchedulerIndex, readyCandidates, rebuildSchedulerIndex,
  releaseDependents, schedulerNode } from "./schedulerIndex.ts";
import type { Capsule, FailureOptions, Json, Lease, Measurement, Recipe, RunSummary, Task } from "./types.ts";

export class Scheduler {
  readonly store: Store;
  constructor(store: Store) { this.store = store; }
  start(tasks: Task[], recipeHash = this.store.active(), now = Date.now(), id = randomUUID()): string {
    const contract = this.store.contract(); validateTasks(contract, tasks);
    // Reject an impossible reservation before creating a permanently idle run.
    compilePlan(tasks, this.store.recipe(recipeHash), contract.limits.contextBytes);
    return this.store.transaction(() => {
      const existing = this.store.db.prepare("SELECT recipe,contract FROM runs WHERE id=?").get(id);
      if (existing) {
        invariant(existing.recipe === recipeHash && existing.contract === digest(contract), "run id binding drift");
        const actual = this.store.db.prepare(`SELECT t.spec FROM tasks t
          WHERE t.run=? AND NOT EXISTS (
            SELECT 1 FROM spawn_edges e WHERE e.run=t.run AND e.child=t.id
          ) ORDER BY t.id`).all(id).map(t => JSON.parse(t.spec));
        const expected = [...tasks].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        invariant(digest(actual) === digest(expected), "run id task graph drift");
        ensureRunFabric(this.store, id, now);
        return id;
      }
      this.store.db.prepare("INSERT INTO runs(id,recipe,contract,started,status) VALUES(?,?,?,?, 'RUNNING')").run(id, recipeHash, digest(contract), now);
      const insert = this.store.db.prepare("INSERT INTO tasks(run,id,spec,status) VALUES(?,?,?,'READY')");
      for (const task of tasks) insert.run(id, task.id, JSON.stringify(task));
      this.store.db.prepare("UPDATE runs SET graph_version=1 WHERE id=?").run(id);
      rebuildSchedulerIndex(this.store, id, this.store.recipe(recipeHash), now);
      registerTaskGoals(this.store, id, tasks, null, undefined, now);
      refreshRunAllocations(this.store, id, now);
      this.store.event("run.started", { recipeHash, contractHash: digest(contract), taskCount: tasks.length, taskHash: digest(tasks) }, id);
      return id;
    });
  }
  /** Backward-compatible single claim; all reservations share the batch path. */
  claim(runId: string, owner: string, now = Date.now()): Lease | null {
    return this.claimMany(runId, owner, 1, now)[0] ?? null;
  }
  /** One durable transaction per refill. Readiness and ordering come from the
   * durable scheduler index, so the hot path scales with running/candidate work
   * instead of reparsing the entire DAG. */
  claimMany(runId: string, owner: string, limit: number, now = Date.now()): Lease[] {
    invariant(typeof owner === "string" && owner.length > 0, "missing owner");
    invariant(Number.isSafeInteger(limit) && limit > 0 && limit <= 256, "invalid claim batch size");
    return this.store.transaction(() => {
      const run = this.store.db.prepare("SELECT * FROM runs WHERE id=?").get(runId); invariant(run, "unknown run");
      if (run.status !== "RUNNING") return [];
      const contract = this.store.contract();
      invariant(run.contract === digest(contract), "run contract drift");
      const recipe = this.store.recipe(run.recipe);
      ensureSchedulerIndex(this.store, runId, recipe, now);
      ensureRunFabric(this.store, runId, now);

      // Reclaim only actually expired leases; do not scan unrelated tasks.
      const expired = this.store.db.prepare(
        "SELECT id,fence,deadline FROM tasks WHERE run=? AND status='RUNNING' AND deadline<=? ORDER BY deadline LIMIT 256"
      ).all(runId, now);
      for (const t of expired) {
        const attempt = this.store.db.prepare("SELECT started FROM attempts WHERE run=? AND task=? AND fence=?")
          .get(runId, t.id, t.fence);
        if (!attempt) continue;
        this.store.db.prepare(`UPDATE attempts SET status='EXPIRED',ended=?,duration=?
          WHERE run=? AND task=? AND fence=? AND status='RUNNING'`)
          .run(now, Math.max(0, now - attempt.started), runId, t.id, t.fence);
        const status = this.failureCount(runId, t.id) >= recipe.attempts ? "FAIL" : "READY";
        this.store.db.prepare("UPDATE tasks SET status=?,owner=NULL,deadline=NULL,error='lease expired' WHERE run=? AND id=?")
          .run(status, runId, t.id);
        this.store.event("lease.expired", { fence: t.fence, retry: status === "READY" }, runId, t.id);
        if (status === "FAIL") {
          blockDependents(this.store, runId, String(t.id));
          const task = JSON.parse(this.store.db.prepare("SELECT spec FROM tasks WHERE run=? AND id=?").get(runId, t.id)!.spec) as Task;
          recordTaskFailure(this.store, runId, task, true, digest("lease expired"), now);
        }
      }

      // Indexed existence probes avoid a completed-task scan on every refill.
      const hasReady = !!this.store.db.prepare(
        "SELECT 1 FROM tasks WHERE run=? AND status='READY' LIMIT 1"
      ).get(runId);
      const hasRunning = !!this.store.db.prepare(
        "SELECT 1 FROM tasks WHERE run=? AND status='RUNNING' LIMIT 1"
      ).get(runId);
      if (!hasReady && !hasRunning) {
        // A speculative-race loser is a cancelled duplicate, not a run
        // failure: its error message marks it, and the winning hypothesis
        // carries the run. All other FAIL/BLOCKED tasks still fail the run.
        const failed = !!this.store.db.prepare(
          `SELECT 1 FROM tasks WHERE run=? AND status IN ('FAIL','BLOCKED')
           AND (status <> 'FAIL' OR error IS NULL OR error NOT LIKE 'speculative race lost:%') LIMIT 1`
        ).get(runId);
        const status = failed ? "FAIL" : "PASS";
        this.store.db.prepare("UPDATE runs SET status=?,ended=? WHERE id=?").run(status, now, runId);
        this.store.event("run.finished", { status }, runId);
        return [];
      }

      const runningRows = this.store.db.prepare(
        "SELECT id,spec FROM tasks WHERE run=? AND status='RUNNING' ORDER BY id"
      ).all(runId);
      const policy = this.store.db.prepare("SELECT revision,parallelism FROM workflow_run_policy WHERE run=?").get(runId);
      const parallelism = Math.min(recipe.parallelism, Number(policy?.parallelism ?? recipe.parallelism));
      invariant(Number.isSafeInteger(parallelism) && parallelism > 0, "invalid workflow parallelism policy");
      const capacity = Math.min(limit, parallelism - runningRows.length);
      if (capacity <= 0) return [];
      const active = runningRows.map(row => JSON.parse(row.spec) as Task);
      let reserved = runningRows.reduce((sum, row) =>
        sum + (schedulerNode(this.store, runId, String(row.id))?.budget ?? recipe.contextBytes), 0);
      const snapshotReads = this.store.contract().readIsolation === "snapshot";
      // Speculative racing (rnd R5): with scheduling === "speculative-race",
      // write-scope conflicts no longer serialize admission — each task runs
      // in its own isolated worktree, so conflicting hypotheses race and the
      // first accepted PASS cancels its still-running peers in finish().
      // Physical isolation is per-task (LocalGitHands worktree); the conflict
      // check below is the only serialization point being relaxed.
      const racing = recipe.scheduling === "speculative-race";
      const hasUnresolvedPins = !!this.store.db.prepare("SELECT 1 FROM shared_pin_serial WHERE run=? LIMIT 1").get(runId);
      const pinConflict = hasUnresolvedPins ? this.store.db.prepare(
        "SELECT 1 FROM shared_pin_serial WHERE run=? AND first=? AND second=?") : null;
      const leases: Lease[] = [];
      let derivedDrift = false;
      const authoritativeReady = (task: Task): boolean => {
        for (const dependency of task.dependencies) {
          const row = this.store.db.prepare("SELECT status FROM tasks WHERE run=? AND id=?")
            .get(runId, dependency);
          if (row?.status !== "PASS") return false;
        }
        return !this.store.db.prepare(`SELECT 1 FROM spawn_edges e
          JOIN tasks t ON t.run=e.run AND t.id=e.child
          WHERE e.run=? AND e.parent=? AND t.status<>'PASS' LIMIT 1`).get(runId, task.id);
      };

      // Overscan the highest-ranked ready work first, then page deeper only
      // when scope/context conflicts make that window inadmissible. This keeps
      // the common path bounded while preventing a fixed 4096-row prefix from
      // starving feasible lower-ranked work in large swarms.
      const window = Math.min(4096, Math.max(64, capacity * 16));
      let offset = 0;
      while (leases.length < capacity) {
        const candidates = readyCandidates(this.store, runId, now, window, offset);
        if (!candidates.length) break;
        const claimedBeforePage = leases.length;
        for (const candidate of candidates) {
          const task = JSON.parse(candidate.spec) as Task;
          if (!authoritativeReady(task)) { derivedDrift = true; continue; }
          if (pinConflict && active.some(other => {
            const [first, second] = [task.id, other.id].sort();
            return !!pinConflict.get(runId, first, second);
          })) continue;
          if (!racing && active.some(other => snapshotReads
            ? conflicts(task.writeScope, other.writeScope)
            : accessConflicts(task, other))) continue;
          if (recipe.maxInFlightContextBytes !== undefined &&
              reserved + candidate.budget > recipe.maxInFlightContextBytes) continue;

          const timeout = policy ? this.store.db.prepare("SELECT timeout_ms FROM workflow_task_policy WHERE run=? AND task=?")
            .get(runId, candidate.id) : undefined;
          const timeoutMs = Math.min(contract.limits.timeoutMs, Number(timeout?.timeout_ms ?? recipe.timeoutMs));
          invariant(Number.isSafeInteger(timeoutMs) && timeoutMs > 0, "invalid task timeout policy");
          const fence = candidate.fence + 1; const deadline = now + timeoutMs;
          const updated = this.store.db.prepare(`UPDATE tasks SET status='RUNNING',fence=?,owner=?,deadline=?,error=NULL
            WHERE run=? AND id=? AND status='READY' AND fence=?`)
            .run(fence, owner, deadline, runId, candidate.id, candidate.fence);
          if (!updated.changes) continue;
          this.store.db.prepare("INSERT INTO attempts(run,task,fence,started,status) VALUES(?,?,?,?,'RUNNING')")
            .run(runId, candidate.id, fence, now);
          this.store.db.prepare("DELETE FROM task_waits WHERE run=? AND task=?").run(runId, candidate.id);
          this.store.db.prepare("INSERT INTO attempt_health VALUES(?,?,?,?,?,NULL,NULL)")
            .run(runId, candidate.id, fence, "prepare", now);
          this.store.event("task.claimed", { owner, fence, deadline, reservedContextBytes: candidate.budget,
            criticalPathEstimate: candidate.rank }, runId, candidate.id);
          leases.push({ runId, taskId: candidate.id, owner, fence, deadline,
            recipeHash: run.recipe, contractHash: run.contract });
          active.push(task); reserved += candidate.budget;
          if (leases.length >= capacity) break;
        }
        // Claimed rows leave the READY result set before the next page query.
        // Advance only past rows that remain READY, otherwise OFFSET would skip
        // candidates that shifted left after successful claims.
        offset += candidates.length - (leases.length - claimedBeforePage);
        if (candidates.length < window) break;
      }
      if (derivedDrift) {
        this.store.event("scheduler.index.unsafe_candidate",
          { reason: "derived readiness disagreed with authoritative dependencies" }, runId);
        rebuildSchedulerIndex(this.store, runId, recipe, now);
      } else if (!leases.length && active.length === 0 && hasReady) {
        const delayed = this.store.db.prepare(`SELECT 1 FROM task_waits w
          JOIN tasks t ON t.run=w.run AND t.id=w.task
          WHERE w.run=? AND t.status='READY' AND w.wake>? LIMIT 1`).get(runId, now);
        if (!delayed) {
          this.store.event("scheduler.index.starvation",
            { reason: "READY work exists but no indexed candidate or running/delayed root" }, runId);
          rebuildSchedulerIndex(this.store, runId, recipe, now);
        }
      }
      return leases;
    });
  }
  /** Avoid repeatedly scanning a remotely delayed DAG. Never sleep past the
   * earliest durable wake; active/runnable tasks keep the existing fast path.
   * The caller can interrupt this wait on cancellation. */
  suggestIdleWaitMs(runId: string, fallbackMs: number, now = Date.now()): number {
    const active = this.store.db.prepare(
      "SELECT 1 FROM tasks WHERE run=? AND status='RUNNING' LIMIT 1").get(runId);
    if (active) return fallbackMs;
    const runnable = this.store.db.prepare(`SELECT 1 FROM tasks t
      JOIN scheduler_nodes n ON n.run=t.run AND n.task=t.id
      LEFT JOIN task_waits w ON w.run=t.run AND w.task=t.id
      WHERE t.run=? AND n.remaining=0 AND t.status='READY' AND (w.wake IS NULL OR w.wake<=?) LIMIT 1`).get(runId, now);
    if (runnable) return fallbackMs;
    const wake = this.store.db.prepare(`SELECT MIN(w.wake) AS next FROM task_waits w
      JOIN tasks t ON t.run=w.run AND t.id=w.task
      WHERE w.run=? AND t.status='READY' AND w.wake>?`).get(runId, now)?.next;
    if (wake == null) return fallbackMs;
    return Math.max(fallbackMs, Math.min(30000, Math.ceil(Number(wake) - now)));
  }
  private failureCount(run: string, task: string): number {
    return this.store.db.prepare("SELECT COUNT(*) AS n FROM attempts WHERE run=? AND task=? AND status IN ('FAIL','EXPIRED')").get(run, task)!.n;
  }
  defer(lease: Lease, error: DeferredAttemptError, measurement: Measurement = { tokens: null, costUsd: null }, now = Date.now()): boolean {
    validMeasurement(measurement);
    return this.store.transaction(() => {
      if (!this.current(lease, now)) return false;
      persistContinuation(this.store, lease, error, measurement, now); return true;
    });
  }
  activity(lease: Lease, stage: string, checked = false, now = Date.now()): boolean {
    invariant(typeof stage === "string" && stage.length > 0 && stage.length <= 128, "invalid stage");
    return this.store.transaction(() => {
      if (!this.current(lease, now)) return false;
      this.store.db.prepare("UPDATE attempt_health SET stage=?,activity_at=?,check_at=CASE WHEN ? THEN ? ELSE check_at END WHERE run=? AND task=? AND fence=?")
        .run(stage, now, checked ? 1 : 0, now, lease.runId, lease.taskId, lease.fence); return true;
    });
  }
  status(runId: string): RunSummary["status"] {
    const row = this.store.db.prepare("SELECT status FROM runs WHERE id=?").get(runId);
    invariant(row, "unknown run"); return row.status;
  }
  private current(lease: Lease, now: number): boolean {
    const t = this.store.db.prepare("SELECT * FROM tasks WHERE run=? AND id=?").get(lease.runId, lease.taskId);
    const run = this.store.db.prepare("SELECT * FROM runs WHERE id=?").get(lease.runId);
    return !!t && !!run && run.recipe === lease.recipeHash && run.contract === lease.contractHash &&
      t.status === "RUNNING" && t.owner === lease.owner && t.fence === lease.fence && t.deadline === lease.deadline && t.deadline > now;
  }
  capsule(lease: Lease): Capsule {
    invariant(this.current(lease, Date.now()), "stale lease");
    const row = this.store.db.prepare("SELECT spec FROM tasks WHERE run=? AND id=?").get(lease.runId, lease.taskId)!;
    const task: Task = JSON.parse(row.spec);
    const dependencies = task.dependencies.map(id => {
      const dep = this.store.db.prepare("SELECT status,artifact FROM tasks WHERE run=? AND id=?").get(lease.runId, id);
      invariant(dep?.status === "PASS" && dep.artifact, "unverified dependency");
      const source = this.store.readArtifact(dep.artifact);
      const pointers = task.dependencyViews && Object.hasOwn(task.dependencyViews, id) ? task.dependencyViews[id] : undefined;
      if (!pointers) return { taskId: id, artifactHash: dep.artifact as string, artifact: source };
      const artifact = projectDependency(source, pointers);
      return { taskId: id, artifactHash: dep.artifact as string, artifact, view: { pointers, hash: digest(artifact) } };
    });
    const capsule: Capsule = { schema: 1, runId: lease.runId, task, contractHash: lease.contractHash, recipeHash: lease.recipeHash, fence: lease.fence, dependencies };
    // Context allocation is persisted in the scheduler index at admission or
    // DAG expansion, avoiding a full graph compile on every capsule.
    const recipe = this.store.recipe(lease.recipeHash);
    const node = schedulerNode(this.store, lease.runId, lease.taskId);
    if (!node) this.store.transaction(() => rebuildSchedulerIndex(this.store, lease.runId, recipe));
    const taskBudget = schedulerNode(this.store, lease.runId, lease.taskId)?.budget ?? recipe.contextBytes;
    const text = encodeCapsule(capsule, Math.min(taskBudget, this.store.contract().limits.contextBytes));
    this.store.transaction(() => {
      invariant(this.current(lease, Date.now()), "stale lease");
      this.store.db.prepare(`INSERT INTO attempt_telemetry(run,task,fence,context_bytes) VALUES(?,?,?,?)
        ON CONFLICT(run,task,fence) DO UPDATE SET context_bytes=excluded.context_bytes`)
        .run(lease.runId, lease.taskId, lease.fence, Buffer.byteLength(text, "utf8"));
    });
    return capsule;
  }
  /** Progress changes liveness only; it can never release dependencies. */
  progress(lease: Lease, fingerprint: string, now = Date.now()): boolean {
    return this.store.transaction(() => {
      if (!this.current(lease, now)) return false;
      this.store.db.prepare(`INSERT INTO attempt_telemetry(run,task,fence,progress_count,last_progress_at) VALUES(?,?,?,1,?)
        ON CONFLICT(run,task,fence) DO UPDATE SET progress_count=progress_count+1,last_progress_at=excluded.last_progress_at`)
        .run(lease.runId, lease.taskId, lease.fence, now);
      this.store.db.prepare("UPDATE attempt_health SET progress_at=? WHERE run=? AND task=? AND fence=?").run(now, lease.runId, lease.taskId, lease.fence);
      this.store.event("attempt.progress", { fence: lease.fence, fingerprint: digest(fingerprint) }, lease.runId, lease.taskId);
      return true;
    });
  }
  /** Only the trusted runtime calls finish after independent verification. */
  finish(lease: Lease, artifact: Json, evidence: Json, measurement: Measurement, now = Date.now(),
    onAccepted?: (artifactHash: string, evidenceHash: string) => void): boolean {
    validMeasurement(measurement);
    // Materialize first. A crash can leave an orphan artifact, never a dangling PASS.
    const artifactHash = this.store.artifact(artifact); const evidenceHash = this.store.artifact(evidence);
    return this.store.transaction(() => {
      if (!this.current(lease, now)) {
        this.store.event("result.stale", { fence: lease.fence, artifactHash, evidenceHash }, lease.runId, lease.taskId); return false;
      }
      const task: Task = JSON.parse(this.store.db.prepare("SELECT spec FROM tasks WHERE run=? AND id=?").get(lease.runId, lease.taskId)!.spec);
      validateEvidence(this.store.contract(), lease.recipeHash, task, artifact, evidence);
      const e = evidence as any;
      invariant(e.metrics.tokens === measurement.tokens && e.metrics.costUsd === measurement.costUsd, "measurement binding mismatch");
      const a = this.store.db.prepare("SELECT started FROM attempts WHERE run=? AND task=? AND fence=?").get(lease.runId, lease.taskId, lease.fence)!;
      this.store.db.prepare("UPDATE attempts SET status='PASS',ended=?,duration=?,tokens=?,cost=? WHERE run=? AND task=? AND fence=?").run(now, Math.max(0, now - a.started), measurement.tokens, measurement.costUsd, lease.runId, lease.taskId, lease.fence);
      this.store.db.prepare("UPDATE tasks SET status='PASS',artifact=?,evidence=?,owner=NULL,deadline=NULL WHERE run=? AND id=?").run(artifactHash, evidenceHash, lease.runId, lease.taskId);
      releaseDependents(this.store, lease.runId, lease.taskId);
      recordTaskAccepted(this.store, lease.runId, task, artifactHash, evidenceHash, measurement, now);
      // Speculative racing: the first accepted PASS wins its conflict group.
      // Cancel every still-running task whose access scope conflicts with the
      // winner — their patches must never reach integration. This is atomic
      // with acceptance: a peer cannot slip a second PASS into the same group.
      if (this.store.recipe(lease.recipeHash).scheduling === "speculative-race") {
        const losers = this.store.db.prepare(
          `SELECT id,spec,fence,owner,deadline FROM tasks WHERE run=? AND id<>? AND status='RUNNING'`
        ).all(lease.runId, lease.taskId);
        for (const loser of losers) {
          const loserTask: Task = JSON.parse(loser.spec);
          if (!accessConflicts(task, loserTask)) continue;
          const a = this.store.db.prepare("SELECT started FROM attempts WHERE run=? AND task=? AND fence=?")
            .get(lease.runId, loser.id, loser.fence);
          this.store.db.prepare("UPDATE attempts SET status='FAIL',ended=? WHERE run=? AND task=? AND fence=? AND status='RUNNING'")
            .run(now, lease.runId, loser.id, loser.fence);
          this.store.db.prepare("UPDATE tasks SET status='FAIL',owner=NULL,deadline=NULL,error=? WHERE run=? AND id=? AND status='RUNNING'")
            .run("speculative race lost: a conflicting hypothesis was accepted first", lease.runId, loser.id);
          if (a) this.store.db.prepare("UPDATE attempts SET duration=? WHERE run=? AND task=? AND fence=?")
            .run(Math.max(0, now - a.started), lease.runId, loser.id, loser.fence);
          this.store.event("race.lost", { winner: lease.taskId, fence: loser.fence }, lease.runId, String(loser.id));
        }
      }
      // Adapt only at exponentially spaced milestones on sufficiently large DAGs.
      // No history read or index rebuild is added to the default/short path.
      if (this.store.recipe(lease.recipeHash).scheduling === "adaptive-critical-path") {
        const count = this.store.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE run=? AND status='PASS'")
          .get(lease.runId)!.n as number;
        if (shouldRerankAfter(count)) {
          const total = this.store.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE run=?")
            .get(lease.runId)!.n as number;
          if (total >= 8) {
            rebuildSchedulerIndex(this.store, lease.runId, this.store.recipe(lease.recipeHash), now);
            refreshRunAllocations(this.store, lease.runId, now);
          }
        }
      }
      onAccepted?.(artifactHash, evidenceHash);
      this.store.event("task.accepted", { fence: lease.fence, artifactHash, evidenceHash }, lease.runId, lease.taskId); return true;
    });
  }
  fail(lease: Lease, reason: string, measurement: Measurement = { tokens: null, costUsd: null }, now = Date.now(), options: FailureOptions = {}): boolean {
    validMeasurement(measurement);
    return this.store.transaction(() => {
      // An expired lease is reclaimed by claim(); do not overwrite a new owner.
      if (!this.current(lease, now)) { this.store.event("failure.stale", { fence: lease.fence, reason }, lease.runId, lease.taskId); return false; }
      const recipe = this.store.recipe(lease.recipeHash);
      const task: Task = JSON.parse(this.store.db.prepare("SELECT spec FROM tasks WHERE run=? AND id=?").get(lease.runId, lease.taskId)!.spec);
      const a = this.store.db.prepare("SELECT started FROM attempts WHERE run=? AND task=? AND fence=?").get(lease.runId, lease.taskId, lease.fence)!;
      const fingerprint = digest(options.fingerprint ?? reason.slice(0, 4096));
      this.store.db.prepare(`INSERT INTO attempt_telemetry(run,task,fence,failure_fingerprint) VALUES(?,?,?,?)
        ON CONFLICT(run,task,fence) DO UPDATE SET failure_fingerprint=excluded.failure_fingerprint`)
        .run(lease.runId, lease.taskId, lease.fence, fingerprint);
      let repeated = 0;
      const previous = this.store.db.prepare(`SELECT m.failure_fingerprint FROM attempts a LEFT JOIN attempt_telemetry m
        ON a.run=m.run AND a.task=m.task AND a.fence=m.fence WHERE a.run=? AND a.task=? AND a.status<>'DEFERRED' ORDER BY a.fence DESC`)
        .all(lease.runId, lease.taskId);
      for (const prior of previous) { if (prior.failure_fingerprint !== fingerprint) break; repeated++; }
      const exhausted = recipe.maxRepeatedFailures !== undefined && repeated >= recipe.maxRepeatedFailures;
      const status = options.retryable === false || exhausted || this.failureCount(lease.runId, lease.taskId) + 1 >= recipe.attempts ? "FAIL" : "READY";
      this.store.db.prepare("UPDATE attempts SET status='FAIL',ended=?,duration=?,tokens=?,cost=? WHERE run=? AND task=? AND fence=?").run(now, Math.max(0, now - a.started), measurement.tokens, measurement.costUsd, lease.runId, lease.taskId, lease.fence);
      this.store.db.prepare("UPDATE tasks SET status=?,owner=NULL,deadline=NULL,error=? WHERE run=? AND id=?").run(status, reason.slice(0, 4096), lease.runId, lease.taskId);
      if (status === "FAIL") blockDependents(this.store, lease.runId, lease.taskId);
      recordTaskFailure(this.store, lease.runId, task, status === "FAIL", fingerprint, now);
      this.store.event("task.failed", { fence: lease.fence, reason: reason.slice(0, 4096), retry: status === "READY", repeated, fingerprint }, lease.runId, lease.taskId); return true;
    });
  }
  summary(id: string, now = Date.now()): RunSummary {
    const r = this.store.db.prepare("SELECT * FROM runs WHERE id=?").get(id); invariant(r, "unknown run");
    const tasks = this.store.db.prepare("SELECT id,status FROM tasks WHERE run=?").all(id);
    const attempts = this.store.db.prepare("SELECT tokens,cost FROM attempts WHERE run=?").all(id);
    const sum = (key: string): number | null => attempts.length && attempts.every(a => a[key] !== null && Number.isFinite(a[key])) ? attempts.reduce((n, a) => n + a[key], 0) : null;
    const accepted = tasks.filter(t => t.status === "PASS").length;
    // Dynamic children are implementation work, not additional objective progress.
    // Keep the numerator bound to the admitted task graph so a provider cannot
    // improve progressDensity merely by splitting one task into many verified
    // subtasks. Child attempts still contribute to the measured input denominator.
    const spawnedChildren = new Set(this.store.db.prepare(
      "SELECT child FROM spawn_edges WHERE run=?"
    ).all(id).map(row => String(row.child)));
    const verifiedProgress = tasks.filter(t =>
      t.status === "PASS" && !spawnedChildren.has(String(t.id))).length;
    // Progress density uses actual encoded capsule bytes recorded by the trusted
    // host for prepared attempts. It is not a recipe allocation, token bill, or
    // provider KV/prompt-cache metric.
    const contexts = this.store.db.prepare(
      "SELECT context_bytes FROM attempt_telemetry WHERE run=? AND context_bytes IS NOT NULL"
    ).all(id);
    const validContexts = contexts.every(x =>
      Number.isSafeInteger(x.context_bytes) && x.context_bytes > 0);
    const totalContext = contexts.length && validContexts
      ? contexts.reduce((n, x) => n + x.context_bytes, 0) : null;
    const pd = totalContext === null ? null : progressDensity(verifiedProgress, totalContext);
    return { id, recipeHash: r.recipe, contractHash: r.contract, status: r.status,
      accepted, failed: tasks.filter(t => t.status === "FAIL").length,
      blocked: tasks.filter(t => t.status === "BLOCKED").length, attempts: attempts.length,
      durationMs: Math.max(0, (r.ended ?? now) - r.started), tokens: sum("tokens"), costUsd: sum("cost"),
      progressDensity: pd };
  }
}
