import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, digest, identifier, invariant } from "../kernel.ts";
import { validateValue, validateValueSchema, type ValueSchema } from "../operations/contracts.ts";
import type { Store } from "../store.ts";
import type { Capsule, Json, Task } from "../types.ts";
import { inScope, isProtectedWorkspacePath, keys, safePath, validateSwarmTasks, type PinnedSwarm } from "./config.ts";
import { assertTypeScriptSlots } from "./typescriptSlots.ts";
import { runProcess } from "./process.ts";
import { checkPassed } from "./verification.ts";
import { git, LocalGitHands, readPatchArtifact } from "./workspace.ts";

type InputSlot = { name: string; kind: "input"; task: string; field: string; schema: ValueSchema };
type SourceSlot = { name: string; kind: "typescript" | "python"; task: string; path: string;
  startByte: number; endByte: number; nodeType: string; schema: ValueSchema;
  validatorCheck?: string; pythonMinor?: number };
type JobStage = { task: string; name: string; inputField: string };
export interface MilestoneTemplate {
  schema: 1;
  id: string;
  family: string;
  sourceObjective: string;
  adapterPaths: string[];
  invariantPaths: string[];
  dryCheck: string;
  slots: (InputSlot | SourceSlot)[];
  jobs?: JobStage[];
}
type Edit = { path: string; text: string };
type PreparedStage = { hash: string; edits: Edit[]; jobs?: Record<string, { inputHash: string; checks: string[] }> };
interface Variant {
  schema: 1;
  recipe: string;
  cfg: string;
  base: string;
  tasks: Record<string, PreparedStage>;
}
const toJson = (value: unknown): Json => JSON.parse(canonical(value));

function install(store: Store): void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS swarm_milestone_recipes(
    id TEXT PRIMARY KEY, family TEXT NOT NULL, receipt TEXT NOT NULL, created INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS swarm_milestone_family ON swarm_milestone_recipes(family,created DESC,id);`);
}

async function tracked(cfg: PinnedSwarm, commit: string, path: string, signal: AbortSignal): Promise<string | null> {
  const row = (await git(cfg, cfg.spec.project, ["--literal-pathspecs", "ls-tree", commit, "--", path], signal)).trimEnd();
  return /^100(?:644|755) blob ([a-f0-9]{40,64})\t/.exec(row)?.[1] ?? null;
}

async function assertDeclaredSlots(cfg: PinnedSwarm, path: string, before: Buffer, after: Buffer,
  slots: (SourceSlot & { replacement: string })[], signal: AbortSignal): Promise<void> {
  if (slots.every(slot => slot.kind === "typescript")) return assertTypeScriptSlots(path, before, after, slots);
  const policy = slots[0];
  invariant(path.endsWith(".py") && policy.validatorCheck && Number.isSafeInteger(policy.pythonMinor) &&
    slots.every(slot => slot.kind === "python" && slot.validatorCheck === policy.validatorCheck &&
      slot.pythonMinor === policy.pythonMinor), "Python slots require one pinned parser contract");
  const pinned = cfg.checks[policy.validatorCheck];
  invariant(pinned && cfg.spec.checks[policy.validatorCheck].replaySafe, "Python slot validator is not pinned");
  const scratch = mkdtempSync(join(tmpdir(), "future-code-python-slots-"));
  try {
    const base = join(scratch, "base.py"), candidate = join(scratch, "candidate.py"), description = join(scratch, "slots.json");
    writeFileSync(base, before); writeFileSync(candidate, after);
    writeFileSync(description, canonical(slots.map(slot => ({ start: slot.startByte, end: slot.endByte,
      node_type: slot.nodeType, replacement: slot.replacement }))));
    const result = await runProcess(pinned, cfg.spec.project, [base, candidate, description, "--python-minor", String(policy.pythonMinor)],
      signal, cfg.spec.budget.toolTimeoutMs, 4096, undefined, cfg.writerContainment);
    invariant(result.code === 0, "Python slot structure failed");
    const report = JSON.parse(result.stdout);
    invariant(report.slot_structure === "PASS" && digest(report.grammar) === digest([3, policy.pythonMinor]),
      "Python slot witness has no pinned parser execution receipt");
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

export async function registerMilestoneRecipe(store: Store, cfg: PinnedSwarm, template: MilestoneTemplate,
  signal: AbortSignal): Promise<string> {
  install(store);
  keys(template, ["schema", "id", "family", "sourceObjective", "adapterPaths", "invariantPaths", "dryCheck", "slots"], ["jobs"]);
  invariant(template.schema === 1, "unsupported milestone template schema");
  [template.id, template.family, template.sourceObjective, template.dryCheck].forEach(identifier);
  const frozen = store.db.prepare(`SELECT o.run,c.attestation FROM swarm_objectives o JOIN swarm_objective_completions c
    ON c.objective=o.id AND c.run=o.run WHERE o.id=? AND o.state='COMPLETE'`).get(template.sourceObjective);
  invariant(frozen, "milestone template needs an independently accepted source objective");
  const source = store.readArtifact(frozen.attestation) as any;
  invariant(source.configurationHash === digest(cfg) && source.evidenceGate?.status === "PASS" &&
    typeof source.integration?.commit === "string" && /^[a-f0-9]{40,64}$/.test(source.integration.commit) &&
    cfg.spec.integrationChecks.includes(template.dryCheck), "milestone source, environment or independent dry check is unavailable");
  invariant(Array.isArray(template.slots) && template.slots.length > 0 && template.slots.length <= 16 &&
    new Set(template.slots.map(slot => slot.name)).size === template.slots.length, "invalid declared milestone slots");
  const tasks = store.db.prepare("SELECT id,spec FROM tasks WHERE run=? AND status='PASS' ORDER BY id")
    .all(frozen.run).map(row => { readPatchArtifact(store, frozen.run, row.id); return JSON.parse(row.spec) as Task; });
  const exact = new Map(tasks.map(task => [task.id, task]));
  const verifiedJobs: { task: string; name: string; receipt: string }[] = [];
  if (template.jobs !== undefined) {
    invariant(Array.isArray(template.jobs) && template.jobs.length <= 16, "invalid declared recipe job list");
    const seen = new Set<string>();
    for (const job of template.jobs) {
      keys(job, ["task", "name", "inputField"]);
      [job.task, job.name, job.inputField].forEach(identifier);
      const key = JSON.stringify([job.task, job.name]);
      invariant(!seen.has(key), "duplicate declared job stage");
      seen.add(key);
      const task = exact.get(job.task);
      const checks = cfg.spec.jobs?.[job.name]?.preflightChecks;
      invariant(task && cfg.spec.agents[task.agent ?? cfg.spec.defaultAgent]?.jobs?.includes(job.name) &&
        checks && checks.length >= 2 && task.input && typeof task.input === "object" &&
        !Array.isArray(task.input) && Object.hasOwn(task.input, job.inputField),
        "declared recipe jobs require an admitted task input field and pinned schema and smoke checks");
      const completed = store.db.prepare(`SELECT result_hash FROM research_jobs
        WHERE run=? AND task=? AND template=? AND status='SUCCEEDED' ORDER BY key LIMIT 1`).get(frozen.run, job.task, job.name);
      invariant(completed?.result_hash, "declared recipe job has no completed source-stage receipt");
      const receipt = String(completed.result_hash);
      store.readArtifact(receipt);
      verifiedJobs.push({ task: job.task, name: job.name, receipt });
    }
  }
  invariant(Array.isArray(template.invariantPaths) && Array.isArray(template.adapterPaths) &&
    template.adapterPaths.length > 0 && template.invariantPaths.length + template.adapterPaths.length <= 64,
    "milestone template needs bounded tracked adapter and spine paths");
  const material = [...new Set([...template.invariantPaths, ...template.adapterPaths])].sort();
  material.forEach(safePath);
  const spine: [string, string][] = [];
  const anchors: Record<string, string> = {};
  for (const path of material) {
    const sha = await tracked(cfg, source.integration.commit, path, signal);
    invariant(sha, "milestone adapter or invariant spine is missing");
    spine.push([path, sha]);
  }
  for (const slot of template.slots) {
    const task = exact.get(slot.task);
    invariant(task, "milestone slot has no independently verified stage");
    identifier(slot.name);
    validateValueSchema(slot.schema);
    if (slot.kind === "input") {
      keys(slot, ["name", "kind", "task", "field", "schema"]);
      identifier(slot.field);
      invariant(task.input && typeof task.input === "object" && !Array.isArray(task.input) &&
        Object.hasOwn(task.input, slot.field), "input slot must name an existing stage field");
      validateValue((task.input as Record<string, Json>)[slot.field], slot.schema);
    } else {
      keys(slot, ["name", "kind", "task", "path", "startByte", "endByte", "nodeType", "schema"], ["validatorCheck", "pythonMinor"]);
      safePath(slot.path);
      invariant(["typescript", "python"].includes(slot.kind) && slot.schema.type === "string" && !material.includes(slot.path) &&
        !isProtectedWorkspacePath(cfg.spec, slot.path) && inScope(slot.path, task.writeScope),
      "source slot is outside the verified stage's mutable authority");
      const blob = await tracked(cfg, source.integration.commit, slot.path, signal);
      invariant(blob, "milestone source slot must bind an accepted regular file");
      anchors[slot.path] = blob;
      const text = await git(cfg, cfg.spec.project, ["cat-file", "blob", blob], signal, undefined, 262144);
      const bytes = Buffer.from(text);
      await assertDeclaredSlots(cfg, slot.path, bytes, bytes, [{ ...slot,
        replacement: bytes.subarray(slot.startByte, slot.endByte).toString("utf8") }], signal);
    }
  }
  const c: Capsule = { schema: 1, runId: frozen.run, fence: 0, contractHash: digest(store.contract()),
    recipeHash: store.db.prepare("SELECT recipe FROM runs WHERE id=?").get(frozen.run)!.recipe,
    task: { id: "recipe-replay", goal: "Independently replay the accepted named check", acceptance: [template.dryCheck],
      writeScope: [], input: null, dependencies: [] }, dependencies: [] };
  const hands = new LocalGitHands(store, cfg, c, cfg.spec.agents[cfg.spec.defaultAgent], signal, null, tasks.map(task => task.id));
  let dry: string;
  try {
    const tree = await hands.tree();
    invariant(tree === source.integration.tree, "milestone dry replay tree drift");
    const reports = await hands.certifiedChecks(tree, [template.dryCheck]);
    invariant(reports.length === 1 && checkPassed(reports[0]) && await hands.tree() === tree,
      "milestone isolated dry replay failed");
    dry = store.artifact(toJson(reports));
  } finally { await hands.dispose(); }
  const receipt = store.artifact(toJson({ template, tasks, spine, anchors, dry, verifiedJobs, source: frozen.attestation,
    contract: digest(store.contract()), cfg: digest(cfg) }));
  store.transaction(() => {
    const old = store.db.prepare("SELECT receipt FROM swarm_milestone_recipes WHERE id=?").get(template.id);
    if (old) invariant(old.receipt === receipt || (store.readArtifact(old.receipt) as any).source === frozen.attestation &&
      digest((store.readArtifact(old.receipt) as any).template) === digest(template), "recipe id already binds a different accepted template");
    else store.db.prepare("INSERT INTO swarm_milestone_recipes VALUES(?,?,?,?)")
      .run(template.id, template.family, receipt, Date.now());
    store.event("swarm.recipe.approved", { id: template.id, receipt: old?.receipt ?? receipt }, frozen.run);
  });
  return store.db.prepare("SELECT receipt FROM swarm_milestone_recipes WHERE id=?").get(template.id)!.receipt;
}

export async function resolveRecipeVariant(store: Store, cfg: PinnedSwarm, family: string, values: Record<string, Json>,
  requested: Task[] | undefined, signal: AbortSignal): Promise<Task[] | null> {
  install(store);
  identifier(family);
  if (!Array.isArray(requested) || !requested.length) return null;
  const eligible = store.db.prepare("SELECT receipt FROM swarm_milestone_recipes WHERE family=? ORDER BY created DESC,id LIMIT 2").all(family);
  if (eligible.length !== 1) return null;
  const record = store.readArtifact(eligible[0].receipt) as unknown as {
    cfg: string; contract: string; template: MilestoneTemplate; tasks: Task[]; spine: [string, string][]; dry: string; source: string;
    anchors?: Record<string, string>;
  };
  if (record.cfg !== digest(cfg) || record.contract !== digest(store.contract())) return null;
  store.readArtifact(record.dry); store.readArtifact(record.source);
  for (const [path, sha] of record.spine) if (await tracked(cfg, cfg.baseCommit, path, signal) !== sha) return null;
  if (!values || typeof values !== "object" || Array.isArray(values) ||
      Object.keys(values).length !== record.template.slots.length ||
      record.template.slots.some(slot => !Object.hasOwn(values, slot.name))) return null;
  const variant = digest({ recipe: eligible[0].receipt, inputs: values, cfg: record.cfg, base: cfg.baseCommit });
  const prepared: Variant = { schema: 1, recipe: eligible[0].receipt, cfg: record.cfg, base: cfg.baseCommit, tasks: {} };
  const byTask = new Map(requested.map(task => [task.id, JSON.parse(canonical(task)) as Task]));
  const original = new Map(record.tasks.map(task => [task.id, JSON.parse(canonical(task)) as Task]));
  if (byTask.size !== requested.length || byTask.size !== original.size ||
      [...original.keys()].some(id => !byTask.has(id))) return null;
  const sources = new Map<string, { task: Task; path: string; slots: (SourceSlot & { replacement: string })[] }>();
  try {
    for (const slot of record.template.slots) {
      const value = values[slot.name];
      validateValue(value, slot.schema);
      const task = byTask.get(slot.task)!;
      if (slot.kind === "input") {
        const reference = original.get(slot.task)!.input as Record<string, Json>;
        const current = task.input as Record<string, Json>;
        if (!current || !Object.hasOwn(current, slot.field) ||
            ![digest(reference[slot.field]), digest(value)].includes(digest(current[slot.field]))) return null;
        current[slot.field] = value;
        reference[slot.field] = value;
      } else {
        const key = JSON.stringify([slot.task, slot.path]);
        const row = sources.get(key) ?? { task, path: slot.path, slots: [] };
        row.slots.push({ ...slot, replacement: value as string });
        sources.set(key, row);
      }
    }
    if ([...original].some(([id, task]) => digest(task) !== digest(byTask.get(id)))) return null;
    for (const job of record.template.jobs ?? []) {
      const input = byTask.get(job.task)!.input as Record<string, Json>;
      const checks = cfg.spec.jobs?.[job.name]?.preflightChecks;
      if (!checks || checks.length < 2 || !input || !Object.hasOwn(input, job.inputField)) return null;
      const stage = prepared.tasks[job.task] ??= { hash: "", edits: [] };
      (stage.jobs ??= Object.create(null))[job.name] = { inputHash: digest(input[job.inputField]), checks };
    }
    for (const { task, path, slots } of sources.values()) {
      const blob = record.anchors?.[path];
      if (!blob || await tracked(cfg, cfg.baseCommit, path, signal) !== blob) return null;
      const text = await git(cfg, cfg.spec.project, ["cat-file", "blob", blob], signal, undefined, 262144);
      const before = Buffer.from(text);
      const pieces: Buffer[] = [];
      let cursor = 0;
      for (const slot of slots.sort((a, b) => a.startByte - b.startByte)) {
        pieces.push(before.subarray(cursor, slot.startByte), Buffer.from(slot.replacement));
        cursor = slot.endByte;
      }
      const after = Buffer.concat([...pieces, before.subarray(cursor)]);
      await assertDeclaredSlots(cfg, path, before, after, slots, signal);
      const entry = prepared.tasks[task.id] ??= { hash: "", edits: [] };
      entry.edits.push({ path, text: after.toString("utf8") });
    }
    const tasks = [...byTask.values()];
    for (const task of tasks) {
      task.recipeVariant = variant;
      (prepared.tasks[task.id] ??= { hash: "", edits: [] }).hash = digest(task);
    }
    validateSwarmTasks(cfg.spec, tasks);
    store.setMeta("extension.swarm.variant." + variant, prepared);
    return tasks;
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

function preparedStage(store: Store, cfg: PinnedSwarm, task: Task): PreparedStage | undefined {
  const variant = task.recipeVariant;
  if (!variant) return;
  const receipt = store.getMeta<Variant>("extension.swarm.variant." + variant);
  invariant(receipt?.schema === 1 && receipt.cfg === digest(cfg) && receipt.base === cfg.baseCommit &&
    receipt.tasks[task.id]?.hash === digest(task), "unowned or stale declared recipe variant");
  return receipt.tasks[task.id];
}

export function recipeEdits(store: Store, cfg: PinnedSwarm, task: Task): Edit[] | undefined {
  return preparedStage(store, cfg, task)?.edits;
}

export function assertDeclaredRecipeJob(store: Store, cfg: PinnedSwarm, task: Task, name: string, input: Json): void {
  const stage = preparedStage(store, cfg, task);
  if (!stage) return;
  const owned = stage.jobs && Object.hasOwn(stage.jobs, name) ? stage.jobs[name] : undefined;
  const current = cfg.spec.jobs?.[name]?.preflightChecks;
  invariant(owned && current && current.length >= 2 && digest(owned.checks) === digest(current),
    "RECIPE_JOB_NOT_DECLARED: no pinned schema and smoke checks");
  invariant(owned.inputHash === digest(input), "RECIPE_JOB_INPUT_DRIFT: use the admitted variant inputs");
}
