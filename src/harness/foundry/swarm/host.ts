import { ResearchProgramme } from "../researchProgramme.ts";
import { installResearch } from "./research.ts";
import { runHealth, type HealthObserver } from "../health.ts";
import { ResearchJobs } from "./jobs.ts";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { checkPins, pinCommand } from "../commands.ts";
import { canonical, digest, invariant, validateTasks } from "../kernel.ts";
import { runTasks } from "../runtime.ts";
import { executionProfile } from "../executionProfile.ts";
import { Scheduler } from "../scheduler.ts";
import { Store } from "../store.ts";
import type { Capsule, Contract, Json, Task } from "../types.ts";
import { checkVisibility, executable, validateSwarmSpec, validateSwarmTasks, type PinnedSwarm, type SwarmSpec } from "./config.ts";
import { SwarmDriver, verifierIdentity, workerIdentity } from "./driver.ts";
import { remoteWorkerFleetBackend } from "./workerFleet.ts";
import { SessionJournal } from "./session.ts";
import { CohortBoard } from "./cohorts.ts";
import { fabricStatus } from "../evidenceFabric.ts";
import { claimGate } from "../claims.ts";
import { git, LocalGitHands, orderedTasks, readPatchArtifact } from "./workspace.ts";
import { checkPassed } from "./verification.ts";
import { WorkflowPolicyAgent, workflowPolicyMetrics } from "./workflowPolicy.ts";
import { workflowObservation } from "../workflow.ts";
import { ProjectKnowledge } from "./knowledge.ts";
import { assertRunScientificAcceptance } from "./scientificAcceptance.ts";
import { assertProjectPack, registerProjectPack } from "../projectPack.ts";
import { pinOperations } from "../operations/contracts.ts";
import { Operations, actionEvidenceGate } from "../operations/actions.ts";
import { runProcess, writerNamespaceArgs, type WriterContainment } from "./process.ts";
const json = (value: unknown): Json => JSON.parse(canonical(value));
const KEY = "extension.swarm";
export async function initializeSwarm(store: Store, input: SwarmSpec, signal: AbortSignal): Promise<PinnedSwarm> {
  validateSwarmSpec(input);
  const spec: SwarmSpec = JSON.parse(canonical(input)); spec.project = realpathSync(resolve(spec.project));
  const cfg: PinnedSwarm = { version: 1, handsId: spec.workers ? remoteWorkerFleetBackend.id : "local-git-posix-v1",
    spec, baseCommit: "", git: pinCommand({ argv: [executable("git")] }, spec.project), checks: {} };
  const witnessChecks = Object.keys(spec.checks).filter(name => spec.checks[name].failToPass);
  if (spec.sharedContractPins || witnessChecks.length || Object.values(spec.agents).some(agent => agent.completionPolicy === "hard-goal-handoff")) {
    invariant(!spec.workers && process.platform === "linux", "profile requires a local contained Linux worktree");
    if (spec.verification?.writerCgroupDir) {
      try {
        const cgroup: WriterContainment = { kind: "cgroup_v2", root: realpathSync(spec.verification.writerCgroupDir),
          launcher: pinCommand({ argv: ["/bin/sh"] }, spec.project) };
        const capability = await runProcess(pinCommand({ argv: ["/bin/true"] }, spec.project), spec.project,
          [], signal, 5000, 4096, undefined, cgroup);
        if (capability.code === 0) cfg.writerContainment = cgroup;
      } catch { signal.throwIfAborted(); }
    }
    if (!cfg.writerContainment) {
      const launcher = pinCommand({ argv: [executable("unshare"), ...writerNamespaceArgs] }, spec.project);
      const capability = await runProcess(launcher, spec.project, ["/bin/sh", "-c", 'test "$$" -eq 1'], signal, 5000, 4096);
      invariant(capability.code === 0, "writer containment capability unavailable");
      cfg.writerContainment = { kind: "pid_namespace", launcher };
    }
  }
  if (Object.values(spec.agents).some(agent => agent.tools.includes("search_files"))) cfg.sourceSearchVersion = 2;
  const root = (await git(cfg, spec.project, ["rev-parse", "--show-toplevel"], signal)).trim();
  invariant(realpathSync(root) === spec.project, "project must be the Git repository root");
  cfg.baseCommit = (await git(cfg, spec.project, ["rev-parse", "--verify", `${spec.baseRef}^{commit}`], signal)).trim();
  invariant(/^[a-f0-9]{40,64}$/.test(cfg.baseCommit), "invalid base commit");
  // Pin declared implementations. Interpreter-loaded transitive dependencies must
  // be declared by the operator; this is not hermetic environment attestation.
  for (const [name, command] of Object.entries(spec.checks)) {
    cfg.checks[name] = pinCommand({ ...command, argv: [command.argv[0] === "$NODE" ? executable("node") : command.argv[0], ...command.argv.slice(1)] }, spec.project);
    for (const p of cfg.checks[name].pins) {
      const path = relative(spec.project, p.path).replaceAll("\\", "/");
      if (path && !path.startsWith("../") && !isAbsolute(path)) spec.protectedPaths.push(path);
    }
  }
  if (spec.jobs) {
    cfg.jobAdapters = {};
    if (Object.values(spec.jobs).some(j => j.research?.proofChecker)) cfg.researchCheckers = {};
    if (Object.values(spec.jobs).some(j => j.research?.validators)) cfg.experimentValidators = {};
    for (const [name, job] of Object.entries(spec.jobs)) {
      cfg.jobAdapters[name] = pinCommand({ ...job.adapter, argv: [job.adapter.argv[0] === "$NODE" ? executable("node") : job.adapter.argv[0], ...job.adapter.argv.slice(1)] }, spec.project);
      if (job.research?.proofChecker) {
        const checker = job.research.proofChecker;
        cfg.researchCheckers![name] = pinCommand({ ...checker, argv: [checker.argv[0] === "$NODE" ? executable("node") : checker.argv[0], ...checker.argv.slice(1)] }, spec.project);
      }
      if (job.research?.validators) {
        cfg.experimentValidators![name] = Object.fromEntries(Object.entries(job.research.validators).map(([id, v]) => [id, { ...v,
          command: pinCommand({ ...v.command, argv: [v.command.argv[0] === "$NODE" ? executable("node") : v.command.argv[0], ...v.command.argv.slice(1)] }, spec.project) }]));
      }
      for (const pin of [...cfg.jobAdapters[name].pins, ...(cfg.researchCheckers?.[name]?.pins ?? []),
        ...Object.values(cfg.experimentValidators?.[name] ?? {}).flatMap(v => v.command.pins)]) {
        const path = relative(spec.project, pin.path).replaceAll("\\", "/");
        if (path && !path.startsWith("../") && !isAbsolute(path)) spec.protectedPaths.push(path);
      }
    }
  }
  if (spec.workers) {
    cfg.workerAdapters = {};
    for (const [name, worker] of Object.entries(spec.workers)) {
      cfg.workerAdapters[name] = pinCommand({ ...worker.adapter,
        argv: [worker.adapter.argv[0] === "$NODE" ? executable("node") : worker.adapter.argv[0], ...worker.adapter.argv.slice(1)] }, spec.project);
      for (const pin of cfg.workerAdapters[name].pins) {
        const path = relative(spec.project, pin.path).replaceAll("\\", "/");
        if (path && !path.startsWith("../") && !isAbsolute(path)) spec.protectedPaths.push(path);
      }
    }
  }
  if (spec.operations) {
    cfg.operations = pinOperations(spec.operations, spec.project, executable("node"));
    for (const command of Object.values(cfg.operations.adapters)) for (const pin of command.pins) {
      const path = relative(spec.project, pin.path).replaceAll("\\", "/");
      if (path && !path.startsWith("../") && !isAbsolute(path)) spec.protectedPaths.push(path);
    }
    for (const tasks of Object.values(spec.operations.routes ?? {})) validateSwarmTasks(spec, tasks);
  }
  spec.protectedPaths = [...new Set([...spec.protectedPaths, ".gitignore", ".gitattributes", ".gitmodules"])].sort();
  // Pinning discovers additional protected implementations. In particular,
  // negative controls must never be allowed to mutate their own verifier.
  validateSwarmSpec(spec);
  if (witnessChecks.length) {
    cfg.redWitnesses = {};
    const reproduction: Capsule = { schema: 1, runId: "reproduction", fence: 0, contractHash: "", recipeHash: "",
      task: { id: "reproduction", goal: "Seal pinned fail-to-pass evidence", acceptance: [], dependencies: [],
        writeScope: [], input: null }, dependencies: [] };
    const hands = new LocalGitHands(store, cfg, reproduction, spec.agents[spec.defaultAgent], signal);
    for (const name of witnessChecks) cfg.redWitnesses[name] = await hands.reproduceRed(name);
  }
  const contract: Contract = { schema: 1, ...(spec.supervision?.snapshotReads ? { readIsolation: "snapshot" as const } : {}), name: spec.name, workerId: workerIdentity(cfg), verifierId: verifierIdentity(cfg),
    environmentId: digest({ project: spec.project, base: cfg.baseCommit, checks: cfg.checks }), requiredChecks: ["scope", "behavior", ...(Object.values(spec.jobs ?? {}).some(j => j.research) ? ["research"] : []), ...(spec.researchProgramme ? ["knowledge"] : [])],
    slos: [], limits: spec.limits };
  if (cfg.operations) contract.requiredChecks.push("operations");
  store.initialize(contract, spec.recipe, undefined, {
    [KEY]: json(cfg),
    "extension.evidenceDomain": registerProjectPack(store, spec.domainPack),
  });
  if (Object.values(spec.jobs ?? {}).some(j => j.research)) installResearch(store);
  if (spec.researchProgramme) new ResearchProgramme(store, spec.researchProgramme);
  if (spec.projectKnowledge) {
    const knowledge = new ProjectKnowledge(store, cfg);
    for (const pack of spec.projectKnowledge.packs ?? []) knowledge.importPack(pack);
  }
  if (cfg.operations) new Operations(store, cfg.operations);
  new SessionJournal(store); return cfg;
}
export function loadSwarm(store: Store): PinnedSwarm {
  const cfg = store.getMeta<PinnedSwarm>(KEY); invariant(cfg?.version === 1, "swarm is not initialized");
  invariant(cfg.handsId === "local-git-posix-v1" || cfg.handsId === remoteWorkerFleetBackend.id, "unsupported execution backend");
  invariant((cfg.handsId === remoteWorkerFleetBackend.id) === !!cfg.spec.workers, "execution backend drift");
  validateSwarmSpec(cfg.spec); checkPins(cfg.git); Object.values(cfg.checks).forEach(checkPins);
  for (const [name, check] of Object.entries(cfg.spec.checks)) if (check.failToPass) {
    const red = cfg.redWitnesses?.[name];
    invariant(red?.schema === 1 && red.base === cfg.baseCommit, "missing pinned fail-to-pass reproduction");
    store.readArtifact(red.report);
  }
  invariant(!!cfg.operations === !!cfg.spec.operations, "operations configuration drift");
  if (cfg.operations) {
    invariant(digest(cfg.operations.policy) === digest(cfg.spec.operations), "operations policy drift");
    Object.values(cfg.operations.adapters).forEach(checkPins);
    new Operations(store, cfg.operations);
  }
  Object.values(cfg.jobAdapters ?? {}).forEach(checkPins);
  Object.values(cfg.researchCheckers ?? {}).forEach(checkPins);
  Object.values(cfg.experimentValidators ?? {}).flatMap(v => Object.values(v)).forEach(v => checkPins(v.command));
  Object.values(cfg.workerAdapters ?? {}).forEach(checkPins);
  invariant((store.contract().readIsolation === "snapshot") === !!cfg.spec.supervision?.snapshotReads, "snapshot isolation drift");
  invariant(store.getMeta("extension.evidenceDomain") === assertProjectPack(store, cfg.spec.domainPack),
    "evidence domain drift");
  const c = store.contract();
  invariant(c.workerId === workerIdentity(cfg) && c.verifierId === verifierIdentity(cfg) &&
    c.environmentId === digest({ project: cfg.spec.project, base: cfg.baseCommit, checks: cfg.checks }), "swarm configuration drift");
  return cfg;
}
export async function runSwarm(store: Store, tasks: Task[], signal: AbortSignal, resumeRun?: string, fetcher?: typeof fetch, onProgress?: HealthObserver): Promise<Json> {
  const cfg = loadSwarm(store);
  const actual: Task[] = resumeRun ? store.db.prepare("SELECT spec FROM tasks WHERE run=?").all(resumeRun).map(r => JSON.parse(r.spec)) : tasks;
  validateTasks(store.contract(), actual); validateSwarmTasks(cfg.spec, actual);
  if (cfg.spec.researchProgramme) {
    const programme = new ResearchProgramme(store, cfg.spec.researchProgramme);
    for (const task of actual) programme.context(task.knowledge ?? []);
  }
  const backend = cfg.handsId === remoteWorkerFleetBackend.id ? remoteWorkerFleetBackend : undefined;
  const driver = new SwarmDriver(store, cfg, fetcher, backend);
  const policy = cfg.spec.supervision?.workflowPolicy ? new WorkflowPolicyAgent(store, cfg, fetcher) : undefined;
  const summary = await runTasks(store, tasks, driver, { signal, resumeRun, onProgress,
    reportEveryMs: cfg.spec.supervision?.reportEveryMs,
    ...(policy ? { beforeRefill: (run: string, signal: AbortSignal) => policy.review(run, signal) } : {}) });
  return json({ ...summary, providerUsage: driver.journal.usage(summary.id), productivity: executionProfile(store, summary.id), baseCommit: cfg.baseCommit,
    ...(policy ? { workflowPolicy: workflowPolicyMetrics(store, summary.id) } : {}),
    note: "Acceptance is per-task. Run integrate for cross-task checks. Monetary cost is unknown without a trusted price meter." });
}
export function swarmStatus(store: Store, run?: string, after = ""): Json {
  const cfg = loadSwarm(store);
  if (!run) return json({ active: store.active(), recipe: store.recipe(), baseCommit: cfg.baseCommit, agents: Object.keys(cfg.spec.agents),
    recentRuns: store.db.prepare("SELECT id,status,started,ended FROM runs ORDER BY started DESC LIMIT 20").all() });
  const tasks = store.db.prepare("SELECT id,status,fence,error FROM tasks WHERE run=? AND id>? ORDER BY id LIMIT 201").all(run, after);
  const page = tasks.slice(0, 200);
  return json({ ...new Scheduler(store).summary(run), providerUsage: new SessionJournal(store).usage(run),
    tasks: page, nextTaskAfter: tasks.length > 200 ? page.at(-1)!.id : null,
    health: runHealth(store, run), fabric: fabricStatus(store, run),
    ...(cfg.spec.coordination ? { coordination: new CohortBoard(store, cfg).status(run) } : {}),
    researchJobs: new ResearchJobs(new SessionJournal(store), cfg).list(run),
    ...(cfg.spec.supervision?.workflowPolicy ? { workflow: workflowObservation(store, run), workflowPolicy: workflowPolicyMetrics(store, run) } : {}),
    taskPageLimit: 200, integrationReceipt: store.getMeta(`extension.swarm.integration.${run}`) ?? null });
}
interface IntegrationReceipt { run: string; base: string; tree: string; commit: string; branch: string; checksHash: string; binding: string }
/** Explicit host action: test the combined tree and publish a NEW branch only.
 * No checkout, merge into main, reset, push, or force update occurs here. */
export async function integrateSwarm(store: Store, run: string, signal: AbortSignal): Promise<IntegrationReceipt> {
  const cfg = loadSwarm(store); const summary = new Scheduler(store).summary(run);
  invariant(summary.status === "PASS", "all tasks must pass before integration");
  const assertKnowledgeGate = () => {
    if (cfg.operations) invariant(actionEvidenceGate(store, run).status === "PASS", "integration blocked by external action evidence");
    const claims = claimGate(store, run);
    const open = Number(store.db.prepare("SELECT COUNT(*) AS n FROM fabric_conflicts WHERE run=? AND status='OPEN'").get(run)?.n ?? 0);
    invariant(open === 0 && claims.openClaimConflicts === 0 && claims.staleClaims === 0,
      "integration blocked by unresolved conflicts or stale claims");
    assertRunScientificAcceptance(store, cfg, run);
  };
  assertKnowledgeGate();
  // Race-cancelled losers never integrate: their FAIL is the racing mode's
  // normal resolution, so only accepted patches join the integration order.
  // orderedTasks(rooted at PASS tasks) enforces verified ancestors; filter
  // losers AFTER ordering so their cancelled patches are never applied.
  const passedRoots = store.db.prepare(
    "SELECT id FROM tasks WHERE run=? AND status='PASS' ORDER BY id").all(run).map(r => String(r.id));
  const ordered = orderedTasks(store, run, passedRoots);
  const binding = digest({ run, cfg, recipe: summary.recipeHash,
    artifacts: store.db.prepare("SELECT id,artifact,evidence FROM tasks WHERE run=? ORDER BY id").all(run) });
  const key = `extension.swarm.integration.${run}`;
  let receipt = store.getMeta<IntegrationReceipt>(key);
  const publish = async (value: IntegrationReceipt) => {
    invariant(value.binding === binding, "integration input drift");
    // Revalidate stored evidence and commit object before publishing after a crash.
    store.readArtifact(value.checksHash);
    invariant((await git(cfg, cfg.spec.project, ["rev-parse", `${value.commit}^{tree}`], signal)).trim() === value.tree, "integration commit drift");
    const refs = (await git(cfg, cfg.spec.project, ["for-each-ref", "--format=%(objectname)", value.branch], signal)).trim();
    assertKnowledgeGate();
    if (!refs) await git(cfg, cfg.spec.project, ["update-ref", value.branch, value.commit, "0".repeat(value.commit.length)], signal);
    else invariant(refs === value.commit, "integration branch already points elsewhere; never overwrite it");
    store.transaction(() => store.event("swarm.integrated", value, run)); return value;
  };
  if (receipt) {
    // Hashing DB pointers alone does not detect corrupted proof/patch files.
    // Reuse expensive integration checks, never skip acceptance revalidation.
    for (const task of ordered) readPatchArtifact(store, run, task.id);
    return publish(receipt);
  }
  const c: Capsule = { schema: 1, runId: run, task: { id: "integration", goal: "Integrate accepted patches", acceptance: ["all integration checks"],
    dependencies: [], writeScope: [], input: null }, fence: 0, recipeHash: summary.recipeHash, contractHash: summary.contractHash, dependencies: [] };
  const hands = new LocalGitHands(store, cfg, c, cfg.spec.agents[cfg.spec.defaultAgent], signal, null, ordered.map(t => t.id));
  try {
    const path = await hands.ready(); const tree = await hands.tree();
    const reports = await hands.verificationChecks(cfg.spec.integrationChecks, true);
    const failed = reports.find(report => !checkPassed(report));
    if (failed) {
      const receipt = store.artifact(json(reports.filter(report => checkVisibility(cfg.spec, report.name) === "worker_visible")));
      invariant(checkVisibility(cfg.spec, failed.name) !== "holdout_control", "private integration requirement is unresolved");
      throw new Error(`integration check failed: ${failed.name}; receipt=${receipt}`);
    }
    invariant(await hands.tree() === tree, "integration verifier mutated tracked source");
    const checksHash = store.artifact(json(reports));
    const commit = (await git(cfg, path, ["-c", "user.name=Future Code Swarm", "-c", "user.email=swarm@localhost",
      "commit-tree", tree, "-p", cfg.baseCommit, "-m", `Verified swarm ${run}`], signal)).trim();
    const proposed: IntegrationReceipt = { run, base: cfg.baseCommit, tree, commit, branch: `refs/heads/swarm/${run}`, checksHash, binding };
    receipt = store.transaction(() => {
      const previous = store.getMeta<IntegrationReceipt>(key);
      if (previous) { invariant(previous.binding === binding && previous.tree === tree, "concurrent integration mismatch"); return previous; }
      store.setMeta(key, proposed); store.event("swarm.integration.prepared", proposed, run); return proposed;
    });
    return await publish(receipt);
  } finally { await hands.dispose(); }
}
