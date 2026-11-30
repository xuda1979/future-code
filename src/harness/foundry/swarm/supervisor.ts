import { randomUUID } from "node:crypto";
import { DeferredAttemptError } from "../continuation.ts";
import { ensureRunFabric } from "../evidenceFabric.ts";
import { canonical, digest, identifier, invariant, validateTasks } from "../kernel.ts";
import { runHealth, type HealthObserver } from "../health.ts";
import { Scheduler } from "../scheduler.ts";
import type { Store } from "../store.ts";
import type { Json, Task } from "../types.ts";
import { integrateSwarm, loadSwarm, runSwarm } from "./host.ts";
import { inScope, keys, validateSwarmTasks, type PinnedSwarm } from "./config.ts";
import { createApiRecoveryPlanner } from "./recovery.ts";
import { externalEffectSnapshot, objectiveJobUsage } from "./jobs.ts";
import { actionEvidenceGate } from "../operations/actions.ts";
import { buildObjectiveEpisode, installRndEpisodeTables, objectiveEpisodeStatus, persistObjectiveEpisode } from "../rndEpisodes.ts";
import { installRndReflectionTables, latestObjectiveReflection, reflectRun } from "../rndReflection.ts";
import { evaluateInterventionOutcomes, installInterventionMemoryTables, interventionMemoryForFindings } from "../interventionMemory.ts";
import { decideProposal, submitProposal } from "../proposals.ts";
import { claimGate } from "../claims.ts";
import { contextualInterventionPolicy, recoveryFeatures } from "../contextualPolicy.ts";
import { objectiveRequestTotals } from "./requestAccounting.ts";
import { SessionJournal } from "./session.ts";
import { diagnosticContext, type DiagnosticContext } from "./diagnostics.ts";
import { assertRunScientificAcceptance, assertScientificObligations, objectiveScientificObligations,
  type ScientificObligation } from "./scientificAcceptance.ts";
import { resolveRecipeVariant } from "./milestoneRecipes.ts";
import { captureIntake, installIntake, intakePlan, readIntake, type IntakeInput } from "./intake.ts";
import { inheritCrystalRecovery } from "../../long-project/crystallization/bindings.ts";

export interface ObjectiveInput { id: string; goal?: string; tasks?: Task[]; supersede?: boolean; intake?: IntakeInput; recipe?: { family: string; inputs: Record<string, Json> } }
export interface RecoveryContext {
  objectiveId: string; goal: string; runId: string; reason: string; revision: number;
  tasks: Task[]; failures: { id: string; status: string; error: string | null; diagnostics?: DiagnosticContext }[];
  scientificObligations?: ScientificObligation[];
  reflectionHash?: string;
  reflection?: Json;
  interventionMemory?: Json;
  interventionPolicy?: Json;
}
export interface RecoveryPlan { reason: string; tasks: Task[]; addressedFindings?: string[] }
export type RecoveryPlanner = (context: RecoveryContext, signal: AbortSignal) => Promise<RecoveryPlan | null>;

export interface ObjectiveEvidenceGate {
  status: "PASS" | "BLOCKED";
  taskCount: number;
  verifiedTasks: number;
  missingTaskEvidence: string[];
  openConflicts: number;
  conflictIds: string[];
  openClaimConflicts: number;
  staleClaims: number;
  externalJobs: number;
  unresolvedExternalJobs: number;
  externalJobsByTemplate: Record<string, number>;
  scientificBlocker: string | null;
  externalActions?: { unresolved: number; invalid: number; manifestHash: string };
}

/** Host-owned completion gate. External models may propose work, but they never
 * get to declare an objective complete. Every task must have durable accepted
 * artifact/evidence, and unresolved contradictory evidence blocks completion. */
export function objectiveEvidenceGate(store: Store, run: string, objective?: string): ObjectiveEvidenceGate {
  ensureRunFabric(store, run);
  const counts = store.db.prepare(`SELECT COUNT(*) AS total,
    COALESCE(SUM(CASE WHEN status='PASS' AND artifact IS NOT NULL AND evidence IS NOT NULL THEN 1 ELSE 0 END),0) AS verified
    FROM tasks WHERE run=?`).get(run);
  invariant(counts && Number(counts.total) > 0, "unknown objective run");
  const missingTaskEvidence = store.db.prepare(`SELECT id FROM tasks
    WHERE run=? AND (status<>'PASS' OR artifact IS NULL OR evidence IS NULL)
    ORDER BY id LIMIT 20`).all(run).map(row => String(row.id));
  const conflictRows = store.db.prepare(`SELECT id FROM fabric_conflicts
    WHERE run=? AND status='OPEN' ORDER BY created,id LIMIT 20`).all(run);
  const openConflicts = Number(store.db.prepare(
    "SELECT COUNT(*) AS n FROM fabric_conflicts WHERE run=? AND status='OPEN'"
  ).get(run)?.n ?? 0);
  const externalEffects = externalEffectSnapshot(store, run, objective);
  const claims = claimGate(store, run);
  const actions = actionEvidenceGate(store, run, undefined, objective);
  let scientificBlocker: string | null = null;
  const cfg = store.getMeta<PinnedSwarm>("extension.swarm");
  if (cfg) {
    try { assertRunScientificAcceptance(store, cfg, run, objective); }
    catch (error) { scientificBlocker = String(error).slice(0, 1024); }
  }
  return {
    status: Number(counts.verified) === Number(counts.total) && openConflicts === 0 &&
      externalEffects.unresolved === 0 && actions.status === "PASS" && claims.openClaimConflicts === 0 && claims.staleClaims === 0 &&
      scientificBlocker === null ? "PASS" : "BLOCKED",
    taskCount: Number(counts.total),
    verifiedTasks: Number(counts.verified),
    missingTaskEvidence,
    openConflicts,
    conflictIds: conflictRows.map(row => String(row.id)),
    ...claims,
    externalJobs: externalEffects.count,
    unresolvedExternalJobs: externalEffects.unresolved,
    externalJobsByTemplate: externalEffects.byTemplate,
    scientificBlocker,
    ...(cfg?.operations ? { externalActions: { unresolved: actions.unresolved, invalid: actions.invalid,
      manifestHash: store.artifact(actions.records) } } : {}),
  };
}
export function recoveryStrategySignature(tasks: Task[], defaultAgent?: string): string {
  const remaining = new Map(tasks.map(task => [task.id, task]));
  const labels = new Map<string, string>();
  while (remaining.size) {
    let progressed = false;
    for (const [id, task] of [...remaining.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (!task.dependencies.every(dep => labels.has(dep))) continue;
      const dependencyLabels = task.dependencies.map(dep => labels.get(dep)!).sort();
      const views = task.dependencyViews
        ? task.dependencies.map(dep => task.dependencyViews?.[dep] ?? null)
        : [];
      labels.set(id, digest({
        agent: task.agent ?? defaultAgent ?? null,
        goal: task.goal.trim().replace(/\s+/g, " "),
        acceptance: task.acceptance.map(value => value.trim().replace(/\s+/g, " ")),
        input: task.input,
        writeScope: [...task.writeScope].sort(),
        readScope: [...(task.readScope ?? [])].sort(),
        dependencies: dependencyLabels,
        dependencyViews: views,
        research: [...(task.research ?? [])].sort(),
        knowledge: [...(task.knowledge ?? [])].sort((a, b) => a.id.localeCompare(b.id)),
        priority: task.priority ?? null,
        estimatedDurationMs: task.estimatedDurationMs ?? null,
        contextBudget: task.contextBudget ?? null,
      }));
      remaining.delete(id); progressed = true;
    }
    invariant(progressed, "recovery strategy graph is cyclic or references unknown dependencies");
  }
  return digest([...labels.values()].sort());
}
export function installObjectives(store: Store): void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS swarm_objectives(
    id TEXT PRIMARY KEY, goal TEXT NOT NULL, plan TEXT NOT NULL, cfg TEXT NOT NULL,
    run TEXT UNIQUE, state TEXT NOT NULL, reason TEXT, owner TEXT, lease REAL,
    updated REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS swarm_objective_revisions(
      objective TEXT NOT NULL, revision INTEGER NOT NULL, plan TEXT NOT NULL, run TEXT NOT NULL,
      reason TEXT NOT NULL, created REAL NOT NULL, PRIMARY KEY(objective,revision));
    CREATE TABLE IF NOT EXISTS swarm_recovery_attempts(
      objective TEXT NOT NULL, run TEXT NOT NULL, revision INTEGER NOT NULL,
      state TEXT NOT NULL, detail TEXT NOT NULL, new_run TEXT, retry_at REAL,
      created REAL NOT NULL, updated REAL NOT NULL, reflection_hash TEXT, addressed_findings TEXT,
      PRIMARY KEY(objective,run));
    CREATE TABLE IF NOT EXISTS swarm_objective_budgets(
      objective TEXT PRIMARY KEY, max_requests INTEGER NOT NULL, max_request_bytes INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS swarm_objective_completions(
      objective TEXT PRIMARY KEY, run TEXT NOT NULL, attestation TEXT NOT NULL,
      created REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS swarm_objective_integration_failures(
      objective TEXT NOT NULL, run TEXT NOT NULL, reason TEXT NOT NULL,
      created REAL NOT NULL, PRIMARY KEY(objective,run));`);
  store.db.exec(`CREATE INDEX IF NOT EXISTS swarm_objective_revision_run ON swarm_objective_revisions(run,objective);`);
  // Older supervisors overwrote the failure reason on pause/restart. Recover
  // it once from immutable events; never scan the event history in the loop.
  const migration = "extension.swarm.integrationFailuresMigrated";
  if (!store.getMeta(migration)) store.transaction(() => {
    store.db.exec(`INSERT OR IGNORE INTO swarm_objective_integration_failures
      SELECT id,run,reason,updated FROM swarm_objectives
      WHERE run IS NOT NULL AND reason LIKE 'Final integration failed:%';
      INSERT OR IGNORE INTO swarm_objective_integration_failures
      SELECT o.id,e.run,json_extract(e.payload,'$.reason'),e.at
      FROM events e JOIN swarm_objectives o ON o.id=json_extract(e.payload,'$.id')
      WHERE e.kind='objective.state' AND e.run IS NOT NULL
        AND json_extract(e.payload,'$.reason') LIKE 'Final integration failed:%'
      ORDER BY e.seq DESC;`);
    store.setMeta(migration, 1);
  });
  installRndEpisodeTables(store);
  installRndReflectionTables(store);
  installInterventionMemoryTables(store);
  const recoveryColumns = new Set(store.db.prepare("PRAGMA table_info(swarm_recovery_attempts)").all().map(r => String(r.name)));
  if (!recoveryColumns.has("retry_at"))
    store.db.exec("ALTER TABLE swarm_recovery_attempts ADD COLUMN retry_at REAL");
  if (!recoveryColumns.has("reflection_hash"))
    store.db.exec("ALTER TABLE swarm_recovery_attempts ADD COLUMN reflection_hash TEXT");
  if (!recoveryColumns.has("addressed_findings"))
    store.db.exec("ALTER TABLE swarm_recovery_attempts ADD COLUMN addressed_findings TEXT");
}
export function objectiveStatus(store: Store, id: string): Json {
  installObjectives(store); identifier(id); new SessionJournal(store);
  installIntake(store);
  const intake = readIntake(store, id);
  const r = store.db.prepare("SELECT id,goal,run,state,reason,updated,lease FROM swarm_objectives WHERE id=?").get(id);
  if (!r && intake) return { id, state: "PENDING_INTAKE", intake };
  invariant(r, "unknown objective");
  const revision = store.db.prepare("SELECT MAX(revision) AS n FROM swarm_objective_revisions WHERE objective=?").get(id)?.n ?? 0;
  const recoveryRow = store.db.prepare("SELECT state,detail,new_run,retry_at,updated,reflection_hash,addressed_findings FROM swarm_recovery_attempts WHERE objective=? ORDER BY revision DESC LIMIT 1").get(id);
  const recovery = recoveryRow ? {
    state: recoveryRow.state, detail: recoveryRow.detail, new_run: recoveryRow.new_run,
    retry_at: recoveryRow.retry_at, updated: recoveryRow.updated,
    reflectionHash: recoveryRow.reflection_hash ?? null,
    addressedFindings: recoveryRow.addressed_findings ? JSON.parse(String(recoveryRow.addressed_findings)) : [],
  } : null;
  const budget = store.db.prepare("SELECT max_requests,max_request_bytes FROM swarm_objective_budgets WHERE objective=?").get(id);
  const completion = store.db.prepare(
    "SELECT run,attestation,created FROM swarm_objective_completions WHERE objective=?"
  ).get(id);
  const integrationFailure = store.db.prepare(
    "SELECT run,reason,created FROM swarm_objective_integration_failures WHERE objective=? AND run=?"
  ).get(id, r.run);
  const usage = objectiveRequestTotals(store, id);
  const evidenceGate = r.run && store.db.prepare("SELECT 1 FROM runs WHERE id=?").get(r.run)
    ? objectiveEvidenceGate(store, String(r.run), id) : null;
  const cfg = loadSwarm(store);
  const jobBudget = objectiveJobUsage(store, cfg, id);
  return { ...(r as Record<string, Json>), ...(intake ? { intake } : {}), revision, recovery: (recovery ?? null) as Json,
    budget: budget ? { maxRequests: budget.max_requests, maxRequestBytes: budget.max_request_bytes,
      usedRequests: usage.requests, usedRequestBytes: usage.bytes } : null,
    evidenceGate: evidenceGate as unknown as Json,
    jobBudget: jobBudget as unknown as Json,
    episode: objectiveEpisodeStatus(store, id),
    reflection: latestObjectiveReflection(store, id),
    completion: (completion ?? null) as Json,
    integrationFailure: (integrationFailure ?? null) as Json };
}

function recordObjectiveCompletion(store: Store, objective: string, row: any,
  integration: Json, gate: ObjectiveEvidenceGate, now = Date.now()): string {
  invariant(gate.status === "PASS", "objective completion requires a passing evidence gate");
  // Completion is immutable. A restarted supervisor must replay the already
  // accepted attestation/episode instead of rebuilding it from later events.
  const persisted = store.db.prepare(
    "SELECT run,attestation FROM swarm_objective_completions WHERE objective=?"
  ).get(objective);
  if (persisted) {
    invariant(String(persisted.run) === String(row.run), "objective completion run drift");
    const attestation = store.readArtifact(String(persisted.attestation)) as any;
    invariant(attestation?.objective === objective && attestation?.run === String(row.run),
      "objective completion attestation binding drift");
    if (attestation?.episode?.episodeHash) {
      store.readArtifact(String(attestation.episode.episodeHash));
      store.readArtifact(String(attestation.episode.graphHash));
    }
    return String(persisted.attestation);
  }
  const lineage = store.db.prepare(`SELECT revision,plan,run,reason FROM swarm_objective_revisions
    WHERE objective=? ORDER BY revision`).all(objective).map(item => ({
      revision: Number(item.revision), plan: String(item.plan), run: String(item.run), reason: String(item.reason),
    }));
  const externalEffects = externalEffectSnapshot(store, String(row.run), objective);
  invariant(externalEffects.unresolved === 0, "objective completion has unresolved external effects");
  invariant(externalEffects.count === gate.externalJobs &&
    externalEffects.unresolved === gate.unresolvedExternalJobs,
    "objective external-effect gate changed before attestation");
  const externalEffectsManifest = store.artifact(externalEffects.records as unknown as Json);
  const finalReflection = reflectRun(store, objective, String(row.run), "objective-complete", now);
  evaluateInterventionOutcomes(store, objective, now);
  const episode = buildObjectiveEpisode(store, objective, integration, gate as unknown as Json);
  const attestation = JSON.parse(canonical({
    schema: 1,
    objective,
    goalHash: digest(String(row.goal)),
    configurationHash: String(row.cfg),
    run: String(row.run),
    planHash: String(row.plan),
    lineage,
    evidenceGate: gate,
    externalEffects: {
      count: externalEffects.count,
      byTemplate: externalEffects.byTemplate,
      manifestHash: externalEffectsManifest,
    },
    reflection: { reflectionHash: finalReflection.hash, sourceHash: finalReflection.sourceHash },
    episode: { episodeHash: episode.episodeHash, graphHash: episode.graphHash },
    integration,
  })) as Json;
  const hash = store.artifact(attestation);
  store.transaction(() => {
    const currentGate = objectiveEvidenceGate(store, String(row.run), objective);
    invariant(currentGate.status === "PASS", "objective scientific/evidence gate changed before completion");
    const current = store.db.prepare(
      "SELECT run,attestation FROM swarm_objective_completions WHERE objective=?"
    ).get(objective);
    if (current) {
      invariant(current.run === row.run && current.attestation === hash,
        "objective completion attestation drift");
      return;
    }
    persistObjectiveEpisode(store, objective, String(row.run), episode, now);
    store.db.prepare(
      "INSERT INTO swarm_objective_completions(objective,run,attestation,created) VALUES(?,?,?,?)"
    ).run(objective, row.run, hash, now);
    store.event("objective.completed", { id: objective, run: row.run, attestation: hash,
      episodeHash: episode.episodeHash, graphHash: episode.graphHash }, row.run);
  });
  return hash;
}

/** Persistent, single-host objective control on the SAME Foundry scheduler.
 * It never turns a turn-end or a failed run into objective completion. Recoverable
 * work resumes in runTasks; exhausted budgets or unsafe outcomes remain visible
 * NEEDS_ATTENTION instead of silently exiting or resetting resource ceilings. */
export async function superviseSwarm(store: Store, input: ObjectiveInput, signal: AbortSignal,
  onProgress?: HealthObserver, fetcher?: typeof fetch, recoveryPlanner?: RecoveryPlanner): Promise<Json> {
  identifier(input.id); const cfg = loadSwarm(store); installObjectives(store);
  if (input.recipe) {
    const tasks = await resolveRecipeVariant(store, cfg, input.recipe.family, input.recipe.inputs, input.tasks, signal);
    if (tasks) input = { ...input, tasks };
    else {
      invariant(input.tasks, "recipe is unavailable and no ordinary scoped plan was supplied");
      store.event("swarm.recipe.fallback", { objective: input.id, family: input.recipe.family });
    }
  }
  const owner = randomUUID(); const ttl = 30000;
  if (input.tasks) { validateTasks(store.contract(), input.tasks); validateSwarmTasks(cfg.spec, input.tasks); }
  if (input.goal !== undefined) invariant(input.goal.trim().length > 0 && Buffer.byteLength(input.goal) <= 16384, "invalid objective goal");
  if (cfg.spec.intake) {
    installIntake(store);
    const prior = store.db.prepare("SELECT goal,plan,run,state FROM swarm_objectives WHERE id=?").get(input.id);
    if (!prior || input.supersede) {
      const goal = input.goal ?? prior?.goal;
      const tasks = input.tasks ?? (prior ? store.readArtifact(prior.plan) as unknown as Task[] : undefined);
      invariant(goal && tasks, "objective intake requires the original goal and scoped task plan");
      if (prior) invariant(prior.state !== "COMPLETE" && (!prior.run ||
        externalEffectSnapshot(store, prior.run, input.id).unresolved === 0), "objective has effects requiring reconciliation");
      if (!captureIntake(store, cfg, input.id, goal, tasks, input.intake, !!prior && !!input.supersede))
        return { id: input.id, state: "PENDING_INTAKE", intake: readIntake(store, input.id) };
    }
  } else invariant(!input.intake, "objective intake is not configured");
  const admittedTasks = input.tasks && cfg.spec.intake ? intakePlan(store, cfg, input.id, input.tasks) : input.tasks;
  if (admittedTasks && cfg.spec.intake) validateTasks(store.contract(), admittedTasks);
  const plan = admittedTasks ? store.artifact(JSON.parse(canonical(admittedTasks))) : null;
  const supervision = cfg.spec.supervision;
  const maxObjectiveRequests = supervision?.maxObjectiveRequests ??
    Math.min(Number.MAX_SAFE_INTEGER, cfg.spec.budget.maxRequests * 64);
  const maxObjectiveRequestBytes = supervision?.maxObjectiveRequestBytes ??
    Math.min(Number.MAX_SAFE_INTEGER, cfg.spec.budget.maxRequestBytes * 64);
  store.transaction(() => {
    const row = store.db.prepare("SELECT * FROM swarm_objectives WHERE id=?").get(input.id); const now = Date.now();
    if (row) {
      invariant(row.cfg === digest(cfg), "objective configuration drift");
      invariant(!row.owner || row.lease <= now, "objective already supervised");
      const goalChanged = input.goal !== undefined && row.goal !== input.goal;
      const planChanged = plan !== null && row.plan !== plan;
      if (goalChanged || planChanged) {
        invariant(input.supersede === true, goalChanged ? "objective goal changed; create a new objective" : "objective plan changed; create a new objective");
        invariant(row.state !== "COMPLETE", "completed objective is immutable; create a new objective");
        const nextGoal = input.goal ?? row.goal;
        const nextPlan = plan ?? row.plan;
        if (row.run) {
          const effects = externalEffectSnapshot(store, String(row.run), input.id);
          invariant(effects.unresolved === 0, "cannot supersede objective with unresolved external jobs");
        }
        store.db.prepare("DELETE FROM swarm_objective_completions WHERE objective=?").run(input.id);
        store.db.prepare("UPDATE swarm_objectives SET goal=?,plan=?,run=NULL,state='RUNNING',reason=NULL,owner=?,lease=?,updated=? WHERE id=?")
          .run(nextGoal, nextPlan, owner, now + ttl, now, input.id);
        store.event("objective.superseded", { id: input.id, previousGoal: row.goal, goal: nextGoal, fromRun: row.run, plan: nextPlan }, row.run);
      } else {
        store.db.prepare("UPDATE swarm_objectives SET owner=?,lease=?,updated=? WHERE id=?").run(owner, now + ttl, now, input.id);
      }
    } else {
      invariant(input.goal && plan, "new objective requires --goal and --tasks");
      store.db.prepare("INSERT INTO swarm_objectives VALUES(?,?,?,?,NULL,'RUNNING',NULL,?,?,?)")
        .run(input.id, input.goal, plan, digest(cfg), owner, now + ttl, now);
    }
    const budget = store.db.prepare("SELECT max_requests,max_request_bytes FROM swarm_objective_budgets WHERE objective=?").get(input.id);
    if (budget) invariant(budget.max_requests === maxObjectiveRequests && budget.max_request_bytes === maxObjectiveRequestBytes,
      "objective budget drift");
    else store.db.prepare("INSERT INTO swarm_objective_budgets VALUES(?,?,?)")
      .run(input.id, maxObjectiveRequests, maxObjectiveRequestBytes);
  });
  const configuredReplans = supervision?.maxReplans;
  const recoveryEnabled = configuredReplans !== 0;
  const planner = recoveryPlanner ?? (recoveryEnabled ? createApiRecoveryPlanner(store, cfg, fetcher ?? fetch) : undefined);
  const controller = new AbortController(); const stop = () => controller.abort(signal.reason ?? new Error("operator paused"));
  signal.addEventListener("abort", stop, { once: true }); if (signal.aborted) stop();
  const assertOwner = () => {
    const row = store.db.prepare("SELECT * FROM swarm_objectives WHERE id=?").get(input.id)!;
    invariant(row.owner === owner && row.lease > Date.now(), "stale objective supervisor"); return row;
  };
  const ownedRun = <T>(run: string, action: () => T): T => store.transaction(() => {
    const check = () => invariant(assertOwner().run === run, "objective changed during recovery planning");
    check(); const result = action(); check(); return result;
  });
  const transition = (state: string, reason: string | null = null) => store.transaction(() => {
    const row = assertOwner();
    if (row.state !== state || row.reason !== reason) {
      store.db.prepare("UPDATE swarm_objectives SET state=?,reason=?,updated=? WHERE id=?").run(state, reason, Date.now(), input.id);
      store.event("objective.state", { id: input.id, state, reason }, row.run);
    }
  });
  const pulse = setInterval(() => {
    try { store.transaction(() => { assertOwner(); store.db.prepare("UPDATE swarm_objectives SET lease=?,updated=? WHERE id=?").run(Date.now() + ttl, Date.now(), input.id); }); }
    catch (e) { controller.abort(e); }
  }, ttl / 3);
  const report = () => {
    const row = assertOwner(); if (!row.run || !onProgress) return;
    const health = runHealth(store, row.run);
    const recovery = row.reason ? store.db.prepare(
      "SELECT state,detail,retry_at FROM swarm_recovery_attempts WHERE objective=? AND run=?"
    ).get(input.id, row.run) : null;
    const reason = row.reason ? String(row.reason) + (recovery ?
      ` Recovery ${recovery.state}: ${recovery.detail}.` : configuredReplans === 0 ?
      " Automatic replanning is disabled by the configured maxReplans=0 limit." : "") : null;
    // Put the objective diagnostic FIRST: formatHealth displays only eight task
    // rows. Failed workers must never hide the error preventing the whole goal.
    const tasks = reason ? [{ id: "objective", status: row.state, stage: "supervision", activityAgeMs: null,
      progressAgeMs: null, checkAgeMs: null, deadline: null, wakeAt: recovery?.retry_at ?? null, reason },
      ...health.tasks] : health.tasks;
    try { onProgress({ ...health, status: row.state, tasks }); }
    catch { store.event("observer.error", { reason: "objective observer threw" }, row.run); }
  };
  const unresolvedRemoteJobs = (run: string): number => {
    const exists = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='research_jobs'").get();
    const actions = actionEvidenceGate(store, run, undefined, input.id);
    return (exists ? Number(store.db.prepare("SELECT COUNT(*) AS n FROM research_jobs WHERE run=? AND result_hash IS NULL").get(run)!.n) : 0) + actions.unresolved + actions.invalid;
  };
  const adoptPreparedRecovery = (row: any, recovery: any, checkAdmission?: () => void): boolean => {
    invariant(recovery?.state === "PREPARED" && typeof recovery.new_run === "string", "invalid prepared recovery");
    const revision = store.db.prepare("SELECT plan,run,reason FROM swarm_objective_revisions WHERE objective=? AND revision=?")
      .get(input.id, recovery.revision);
    invariant(revision && revision.run === recovery.new_run, "prepared recovery revision missing or drifted");
    const tasks = store.readArtifact(revision.plan) as unknown as Task[];
    validateTasks(store.contract(), tasks); validateSwarmTasks(cfg.spec, tasks);
    assertScientificObligations(objectiveScientificObligations(store, cfg, input.id), tasks, cfg.spec);
    const source = store.db.prepare("SELECT recipe FROM runs WHERE id=?").get(row.run);
    invariant(source?.recipe, "recovery source run missing");
    // The run identity is durable before creation. Repeating start after a crash
    // adopts the exact same run and task graph instead of creating another run.
    new Scheduler(store).start(tasks, source.recipe, Date.now(), recovery.new_run);
    store.transaction(() => {
      const current = assertOwner(); invariant(current.run === row.run, "objective changed during recovery adoption");
      checkAdmission?.();
      const now = Date.now();
      store.db.prepare("UPDATE swarm_objectives SET plan=?,run=?,state='RUNNING',reason=NULL,updated=? WHERE id=?")
        .run(revision.plan, recovery.new_run, now, input.id);
      store.db.prepare("UPDATE swarm_recovery_attempts SET state='PLANNED',detail=?,retry_at=NULL,updated=? WHERE objective=? AND run=?")
        .run(String(revision.reason).slice(0, 2048), now, input.id, row.run);
      store.event("objective.replanned", { id: input.id, fromRun: row.run, toRun: recovery.new_run,
        revision: recovery.revision, plan: revision.plan }, recovery.new_run);
    });
    return true;
  };
  const attemptRecovery = async (reason: string, checkAdmission?: () => void): Promise<boolean> => {
    const row = assertOwner(); if (!row.run) return false;
    const existing = store.db.prepare("SELECT * FROM swarm_recovery_attempts WHERE objective=? AND run=?").get(input.id, row.run);
    if (existing?.state === "PREPARED") return adoptPreparedRecovery(row, existing, checkAdmission);
    if (existing?.state === "STARTED" && existing.retry_at != null && existing.retry_at > Date.now()) return false;
    const maxReplans = configuredReplans;
    if (!planner || maxReplans === 0) return false;
    if (existing && existing.state !== "STARTED") return false; // terminal planner decision is durable
    const used = store.db.prepare("SELECT COUNT(*) AS n FROM swarm_objective_revisions WHERE objective=? AND revision>0").get(input.id)!.n;
    if (!existing && maxReplans !== undefined && used >= maxReplans) return false;
    const revision = existing ? existing.revision : used + 1;
    const tasks = store.readArtifact(row.plan) as unknown as Task[];
    const scientificObligations = objectiveScientificObligations(store, cfg, input.id);
    const reflected = existing?.reflection_hash
      ? { hash: String(existing.reflection_hash), reflection: store.readArtifact(String(existing.reflection_hash)) as Json }
      : reflectRun(store, input.id, String(row.run), reason);
    evaluateInterventionOutcomes(store, input.id);
    const findingCodes = Array.isArray((reflected.reflection as any).findings)
      ? (reflected.reflection as any).findings.map((item: any) => String(item.code)) : [];
    const interventionMemory = interventionMemoryForFindings(store, findingCodes);
    const interventionPolicy = contextualInterventionPolicy(store, findingCodes,
      recoveryFeatures(store, String(row.run), tasks, reflected.reflection));
    let diagnosticBytes = 0;
    const failures = store.db.prepare("SELECT id,status,error FROM tasks WHERE run=? AND status<>'PASS' ORDER BY id LIMIT 200").all(row.run)
      .map(r => {
        const failure: RecoveryContext["failures"][number] = { id: String(r.id), status: String(r.status),
          error: r.error == null ? null : String(r.error).slice(0, 1024) };
        // Bounded same-objective host context. Never copy private transcripts or
        // grant a replacement worker recall access to another task's receipts.
        if (diagnosticBytes < 8192) {
          const thread = store.db.prepare("SELECT state FROM agent_threads WHERE run=? AND task=?").get(row.run, r.id);
          if (thread) {
            const state = store.readArtifact(String(thread.state)) as any;
            const context = diagnosticContext(state);
            if (context) {
              const bounded = { ...context, failures: context.failures.slice(0, 1) };
              const size = Buffer.byteLength(canonical(bounded));
              if (diagnosticBytes + size <= 8192) { failure.diagnostics = bounded; diagnosticBytes += size; }
            }
          }
        }
        return failure;
      });
    if (!existing) store.transaction(() => {
      assertOwner(); const now = Date.now();
      store.db.prepare(`INSERT INTO swarm_recovery_attempts
        (objective,run,revision,state,detail,new_run,retry_at,created,updated,reflection_hash,addressed_findings)
        VALUES(?,?,?,?,?,NULL,NULL,?,?,?,NULL)`)
        .run(input.id, row.run, revision, "STARTED", reason.slice(0, 2048), now, now, reflected.hash);
      store.event("objective.recovery.started", { id: input.id, run: row.run, revision,
        reason: reason.slice(0, 1024), reflectionHash: reflected.hash }, row.run);
    });
    let proposal: RecoveryPlan | null = null;
    try {
      // STARTED is deliberately replayable: the planner has no execution authority
      // and no replacement run has been admitted yet. A controller crash can safely
      // repeat planning under the same bounded revision.
      proposal = await planner({ objectiveId: input.id, goal: row.goal, runId: row.run, reason, revision, tasks, failures, scientificObligations,
        reflectionHash: reflected.hash, reflection: reflected.reflection, interventionMemory, interventionPolicy }, controller.signal);
      controller.signal.throwIfAborted();
      if (!proposal) {
        ownedRun(row.run, () => {
          store.db.prepare("UPDATE swarm_recovery_attempts SET state='DECLINED',detail=?,retry_at=NULL,updated=? WHERE objective=? AND run=?")
            .run("planner returned no safe recovery plan", Date.now(), input.id, row.run);
        });
        return false;
      }
      // Hold the ownership fence through proposal persistence and admission.
      // A late reply cannot write even a rejection over a successor's work.
      const decision = ownedRun(row.run, () => {
        checkAdmission?.();
        const envelope = submitProposal(store, "RECOVERY", proposal!, String(row.run), `recovery:${input.id}:${revision}`);
        let admittedTasks = envelope.payload.tasks;
        const admission = decideProposal(store, envelope, proposal => {
          keys(proposal, ["reason", "tasks"], ["addressedFindings"]);
          const current = assertOwner(); invariant(current.run === row.run, "objective changed during recovery planning");
          invariant(typeof proposal.reason === "string" && proposal.reason.trim().length > 0 && Buffer.byteLength(proposal.reason) <= 4096, "invalid recovery reason");
          validateTasks(store.contract(), proposal.tasks);
          admittedTasks = inheritCrystalRecovery(cfg.spec, tasks, proposal.tasks);
          validateSwarmTasks(cfg.spec, admittedTasks);
          assertScientificObligations(scientificObligations, admittedTasks, cfg.spec);
          const writeAuthority = tasks.flatMap(task => task.writeScope);
          const readAuthority = [...writeAuthority, ...tasks.flatMap(task => task.readScope ?? [])];
          for (const task of admittedTasks) {
            for (const path of task.writeScope)
              invariant(inScope(path, writeAuthority), "recovery plan widens write authority");
            for (const path of task.readScope ?? [])
              invariant(inScope(path, readAuthority), "recovery plan widens read authority");
          }
          const proposalStrategy = recoveryStrategySignature(admittedTasks, cfg.spec.defaultAgent);
          const priorStrategies = store.db.prepare(
            "SELECT plan FROM swarm_objective_revisions WHERE objective=? ORDER BY revision"
          ).all(input.id).map(row => recoveryStrategySignature(
            store.readArtifact(String(row.plan)) as unknown as Task[], cfg.spec.defaultAgent
          ));
          invariant(!priorStrategies.includes(proposalStrategy),
            "recovery plan repeats a previously failed execution strategy");
          const addressedFindings = [...new Set(proposal.addressedFindings ?? [])].sort();
          const knownFindings = new Set(Array.isArray((reflected.reflection as any).findings)
            ? (reflected.reflection as any).findings.map((item: any) => String(item.code)) : []);
          invariant(addressedFindings.every(code => knownFindings.has(code)),
            "recovery plan claims an unknown reflection finding");
        });
        return { admission, proposal: { ...envelope.payload, tasks: admittedTasks } };
      });
      invariant(decision.admission.verdict === "ADMIT", `proposal ${decision.admission.verdict}: ${decision.admission.reason}`);
      proposal = decision.proposal;
      const addressedFindings = [...new Set(proposal.addressedFindings ?? [])].sort();
      const newPlan = store.artifact(JSON.parse(canonical(proposal.tasks)));
      const newRun = randomUUID();
      const source = store.db.prepare("SELECT recipe FROM runs WHERE id=?").get(row.run);
      invariant(source?.recipe, "recovery source run missing");
      // Persist the exact replacement identity and graph BEFORE creating the run.
      // Any crash from this point is reconciled through adoptPreparedRecovery().
      store.transaction(() => {
        const current = assertOwner(); invariant(current.run === row.run, "objective changed during recovery planning");
        checkAdmission?.();
        const now = Date.now();
        store.db.prepare("INSERT INTO swarm_objective_revisions VALUES(?,?,?,?,?,?)")
          .run(input.id, revision, newPlan, newRun, proposal!.reason.slice(0, 2048), now);
        store.db.prepare("UPDATE swarm_recovery_attempts SET state='PREPARED',detail=?,new_run=?,retry_at=NULL,updated=?,reflection_hash=?,addressed_findings=? WHERE objective=? AND run=?")
          .run(proposal!.reason.slice(0, 2048), newRun, now, reflected.hash,
            canonical(addressedFindings), input.id, row.run);
        store.event("objective.recovery.prepared", { id: input.id, fromRun: row.run, toRun: newRun,
          revision, plan: newPlan, reflectionHash: reflected.hash, addressedFindings }, row.run);
      });
      new Scheduler(store).start(proposal.tasks, source.recipe, Date.now(), newRun);
      return adoptPreparedRecovery(row, { state: "PREPARED", new_run: newRun, revision }, checkAdmission);
    } catch (e) {
      if (controller.signal.aborted) throw e;
      const prepared = ownedRun(row.run, () => {
        const current = store.db.prepare("SELECT state FROM swarm_recovery_attempts WHERE objective=? AND run=?").get(input.id, row.run);
        if (current?.state === "PREPARED") {
          store.event("objective.recovery.pending", { id: input.id, run: row.run, revision,
            detail: e instanceof Error ? e.message.slice(0, 1024) : "prepared recovery awaiting restart" }, row.run);
          return true;
        }
        const detail = e instanceof Error ? e.message.slice(0, 2048) : "recovery planner failed";
        if (e instanceof DeferredAttemptError) {
          const retryAt = Math.max(Date.now() + (supervision?.recoveryBackoffMs ?? 2000), e.wakeAt);
          store.db.prepare("UPDATE swarm_recovery_attempts SET state='STARTED',detail=?,retry_at=?,updated=? WHERE objective=? AND run=?")
            .run(detail, retryAt, Date.now(), input.id, row.run);
          store.event("objective.recovery.deferred",
            { id: input.id, run: row.run, revision, retryAt, detail }, row.run);
        } else {
          store.db.prepare("UPDATE swarm_recovery_attempts SET state='FAILED',detail=?,retry_at=NULL,updated=? WHERE objective=? AND run=?")
            .run(detail, Date.now(), input.id, row.run);
          store.event("objective.recovery.failed", { id: input.id, run: row.run, revision, detail }, row.run);
        }
        return false;
      });
      if (prepared) throw e; // preserve PREPARED for deterministic adoption on restart
      return false;
    }
  };
  const recoverEvidenceGap = async (gate: ObjectiveEvidenceGate, reason: string): Promise<boolean> => {
    // Rebuilding missing acceptance evidence can be automated. A replacement
    // run must never erase contradictory/stale evidence or unknown effects;
    // those require adjudication/reconciliation in their authoritative ledger.
    const run = String(assertOwner().run);
    const safe = (current: ObjectiveEvidenceGate) => current.status === "BLOCKED" &&
      !current.openConflicts && !current.openClaimConflicts && !current.staleClaims &&
      !current.unresolvedExternalJobs && !current.externalActions?.unresolved && !current.externalActions?.invalid &&
      !unresolvedRemoteJobs(run);
    if (!safe(gate)) return false;
    return attemptRecovery(reason, () => invariant(safe(objectiveEvidenceGate(store, run, input.id)),
      "Acceptance evidence changed during recovery; recheck conflicts, claims and external effects before replacing this run"));
  };
  try {
    let row = assertOwner();
    if (!row.run) {
      // A crash here can leave an unstarted orphan run, never duplicated execution.
      const run = new Scheduler(store).start(store.readArtifact(row.plan) as unknown as Task[]);
      store.transaction(() => {
        const current = assertOwner();
        const maxRev = store.db.prepare("SELECT MAX(revision) AS n FROM swarm_objective_revisions WHERE objective=?").get(input.id)?.n;
        const nextRev = maxRev == null ? 0 : Number(maxRev) + 1;
        store.db.prepare("UPDATE swarm_objectives SET run=? WHERE id=?").run(run, input.id);
        store.db.prepare("INSERT OR IGNORE INTO swarm_objective_revisions VALUES(?,?,?,?,?,?)")
          .run(input.id, nextRev, current.plan, run, nextRev === 0 ? "initial admitted plan" : "superseded admitted plan", Date.now());
        if (cfg.spec.intake) {
          const item = store.db.prepare("SELECT resolved FROM swarm_intake WHERE objective=?").get(input.id);
          invariant(item?.resolved, "objective intake is unresolved");
          store.db.prepare("INSERT OR IGNORE INTO swarm_intake_revisions VALUES(?,?,?)").run(input.id, nextRev, item.resolved);
        }
      });
    }
    transition("RUNNING"); report();
    for (;;) {
      const observed = store.observeChanges();
      controller.signal.throwIfAborted(); row = assertOwner();
      const runStatus = new Scheduler(store).status(row.run);
      if (runStatus === "RUNNING") {
        transition("RUNNING");
        await runSwarm(store, [], controller.signal, row.run, fetcher, health => {
          assertOwner();
          transition(health.waiting && !(health.counts.RUNNING ?? 0) ? "WAITING" : "RUNNING");
          report();
        });
        continue;
      }
      if (runStatus === "PASS") {
        // Lifecycle status is transient (PAUSED/RUNNING); a failed verification
        // is durable. Resume its recovery deadline, not the expensive check.
        const failure = store.db.prepare(
          "SELECT reason FROM swarm_objective_integration_failures WHERE objective=? AND run=?"
        ).get(input.id, row.run);
        if (failure && !store.getMeta(`extension.swarm.integration.${row.run}`)) {
          transition("NEEDS_ATTENTION", String(failure.reason));
          if (await attemptRecovery(String(failure.reason))) { report(); continue; }
        } else {
          const preGate = objectiveEvidenceGate(store, row.run, input.id);
          if (preGate.status !== "PASS") {
            const reason = `Objective evidence gate blocked: ${preGate.verifiedTasks}/${preGate.taskCount} tasks have durable accepted evidence; ${preGate.openConflicts + preGate.openClaimConflicts} unresolved conflict(s); ${preGate.staleClaims} stale claim(s); ${preGate.unresolvedExternalJobs} unresolved external job(s).${preGate.scientificBlocker ? ` Scientific acceptance: ${preGate.scientificBlocker}.` : ""} Resolve/adjudicate evidence and reconcile external effects before completion.`;
            transition("NEEDS_ATTENTION", reason);
            if (await recoverEvidenceGap(preGate, reason)) { report(); continue; }
          } else {
            transition("VERIFYING"); report();
            try {
              assertOwner(); const receipt = await integrateSwarm(store, row.run, controller.signal);
              assertOwner();
              // Re-check after integration so evidence added while expensive checks
              // were running cannot be bypassed by an earlier PASS snapshot.
              const finalGate = objectiveEvidenceGate(store, row.run, input.id);
              if (finalGate.status !== "PASS") {
                const reason = `Objective evidence gate blocked: ${finalGate.verifiedTasks}/${finalGate.taskCount} tasks have durable accepted evidence; ${finalGate.openConflicts + finalGate.openClaimConflicts} unresolved conflict(s); ${finalGate.staleClaims} stale claim(s); ${finalGate.unresolvedExternalJobs} unresolved external job(s).${finalGate.scientificBlocker ? ` Scientific acceptance: ${finalGate.scientificBlocker}.` : ""} Resolve/adjudicate evidence and reconcile external effects before completion.`;
                transition("NEEDS_ATTENTION", reason);
                if (await recoverEvidenceGap(finalGate, reason)) { report(); continue; }
              } else {
                const integration = JSON.parse(canonical(receipt)) as Json;
                const attestation = recordObjectiveCompletion(store, input.id, assertOwner(), integration, finalGate);
                transition("COMPLETE"); report();
                return { status: "PASS", objective: objectiveStatus(store, input.id), integration,
                  completion: { attestation, episode: objectiveEpisodeStatus(store, input.id) } };
              }
            } catch (e) {
              controller.signal.throwIfAborted();
              const reason = `Final integration failed: ${e instanceof Error ? e.message.slice(0, 800) : "unknown error"}. Inspect evidence; do not weaken the acceptance checks.`;
              ownedRun(row.run, () => {
                store.db.prepare("INSERT OR IGNORE INTO swarm_objective_integration_failures VALUES(?,?,?,?)")
                  .run(input.id, row.run, reason, Date.now());
                store.event("objective.integration.failed", { id: input.id, reason }, row.run);
              });
              transition("NEEDS_ATTENTION", reason);
              if (await attemptRecovery(reason)) { report(); continue; }
            }
          }
        }
      } else if (runStatus === "FAIL") {
        const unresolved = unresolvedRemoteJobs(row.run);
        const reason = unresolved
          ? `Remote outcome requires reconciliation for ${unresolved} job(s). Inspect/adopt/cancel those jobs before replanning; replacement runs are suppressed to avoid duplicate external work.`
          : "Repair attempts or resource bounds exhausted. Saved checkpoints and diagnostics remain available; a revised execution plan is required. Acceptance checks remain immutable.";
        transition("NEEDS_ATTENTION", reason);
        if (!unresolved && await attemptRecovery(reason)) { report(); continue; }
      }
      report();
      // No model polling and no repeated failed verification. An explicit integrate
      // command can repair the last mile; revalidate its receipt before completion.
      if (runStatus === "PASS" && store.getMeta(`extension.swarm.integration.${row.run}`)) {
        const gate = objectiveEvidenceGate(store, row.run, input.id);
        if (gate.status === "PASS") {
          const receipt = await integrateSwarm(store, row.run, controller.signal);
          const finalGate = objectiveEvidenceGate(store, row.run, input.id);
          if (finalGate.status !== "PASS") { report(); continue; }
          const integration = JSON.parse(canonical(receipt)) as Json;
          const attestation = recordObjectiveCompletion(store, input.id, assertOwner(), integration, finalGate);
          transition("COMPLETE"); report();
          return { status: "PASS", objective: objectiveStatus(store, input.id), integration,
            completion: { attestation, episode: objectiveEpisodeStatus(store, input.id) } };
        }
      }
      const reportDelay = supervision?.reportEveryMs ?? 30000;
      const retry = row.run ? store.db.prepare(
        "SELECT retry_at FROM swarm_recovery_attempts WHERE objective=? AND run=? AND state='STARTED'"
      ).get(input.id, row.run)?.retry_at : null;
      const retryDelay = retry == null ? reportDelay : Math.max(1, Number(retry) - Date.now());
      await store.waitForChange(observed, Math.min(reportDelay, retryDelay), controller.signal);
    }
  } catch (e) {
    if (signal.aborted) { transition("PAUSED", "Operator paused supervision; remote jobs are not cancelled."); report(); return { status: "PAUSED", objective: objectiveStatus(store, input.id) }; }
    // Lease loss or infrastructure failure must be nonzero for a process supervisor.
    throw e;
  } finally {
    clearInterval(pulse); signal.removeEventListener("abort", stop);
    store.db.prepare("UPDATE swarm_objectives SET owner=NULL,lease=NULL WHERE id=? AND owner=?").run(input.id, owner);
  }
}
