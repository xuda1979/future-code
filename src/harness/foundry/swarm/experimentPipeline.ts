import { canonical, digest, identifier, invariant } from "../kernel.ts";
import { fields } from "../research.ts";
import type { Capsule, Json } from "../types.ts";
import type { Store } from "../store.ts";
import type { PinnedSwarm, SwarmSpec } from "./config.ts";
import type { Call } from "./context.ts";
import type { ThreadState } from "./session.ts";

/** Project-owned allocation policy. Adapter metrics authorize compute only,
 * never scientific acceptance, task acceptance, or a new scheduler.
 * `bind` names project-declared input fields (for example an evaluator id, a
 * seed or a target class) whose exact values a promotion receipt records;
 * `artifacts` names input fields describing content-addressed artifacts that
 * must also participate in the declared identity so changed bytes revalidate. */
export interface ExperimentPolicy {
  reuseIdentical: boolean;
  /** Permit this policy on a research template and link its frozen assessment. */
  linkResearch?: boolean;
  promotion?: { from: string; matchInput: string[]; metric: string[];
    direction: "min" | "max"; threshold: number;
    bind?: string[]; artifacts?: string[]; requireAssessment?: boolean };
}

export function validateExperimentPipelines(s: SwarmSpec): void {
  for (const [name, job] of Object.entries(s.jobs ?? {})) {
    const p = job.experiment; if (p === undefined) continue;
    fields(p, ["reuseIdentical"], ["promotion", "linkResearch"]);
    invariant(typeof p.reuseIdentical === "boolean" &&
      (p.linkResearch === undefined || typeof p.linkResearch === "boolean") &&
      (!job.research || p.linkResearch === true),
      "experiment pipeline requires a boolean reuse policy and an ordinary job template, or linkResearch on a research template");
    const gate = p.promotion; if (gate === undefined) continue;
    fields(gate, ["from", "matchInput", "metric", "direction", "threshold"],
      ["bind", "artifacts", "requireAssessment"]); identifier(gate.from);
    invariant(gate.from !== name && s.jobs?.[gate.from]?.experiment,
      "experiment promotion requires another configured experiment stage");
    for (const list of [gate.matchInput, gate.metric]) {
      invariant(Array.isArray(list) && list.length > 0 && list.length <= 16,
        "experiment promotion identity/metric must be bounded and nonempty"); list.forEach(identifier);
    }
    invariant(new Set(gate.matchInput).size === gate.matchInput.length &&
      ["min", "max"].includes(gate.direction) && Number.isFinite(gate.threshold), "invalid experiment promotion rule");
    invariant(gate.requireAssessment === undefined || typeof gate.requireAssessment === "boolean",
      "invalid assessment requirement flag");
    const declared = [...gate.matchInput, ...(gate.bind ?? []), ...(gate.artifacts ?? [])];
    for (const list of [gate.bind, gate.artifacts]) if (list !== undefined) {
      invariant(Array.isArray(list) && list.length > 0 && list.length <= 16, "experiment receipt binding must be bounded and nonempty");
      list.forEach(identifier);
    }
    invariant(declared.length <= 48 && new Set(declared).size === declared.length,
      "experiment receipt binding fields must be distinct");
    if (gate.requireAssessment) {
      const from = s.jobs?.[gate.from];
      invariant(from?.research !== undefined && from.experiment?.linkResearch === true,
        "assessment linkage requires a research template that links its frozen assessment");
    }
    for (const a of Object.values(s.agents).filter(a => a.jobs?.includes(name)))
      invariant(a.jobs?.includes(gate.from), "experiment promotion prerequisite must be permitted to the submitting agent");
  }
  const done = new Set<string>(), visiting = new Set<string>();
  const visit = (name: string) => {
    invariant(!visiting.has(name), "cyclic experiment promotion pipeline"); if (done.has(name)) return;
    visiting.add(name); const from = s.jobs?.[name]?.experiment?.promotion?.from;
    if (from) visit(from);
    visiting.delete(name); done.add(name);
  };
  Object.keys(s.jobs ?? {}).forEach(visit);
}

export function installExperimentPipelines(store: Store): void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS experiment_job_calls(
    run TEXT NOT NULL, task TEXT NOT NULL, call_id TEXT NOT NULL, template TEXT NOT NULL,
    job_key TEXT NOT NULL, source_hash TEXT NOT NULL, PRIMARY KEY(run,task,call_id,template));
    CREATE TABLE IF NOT EXISTS experiment_stage_inputs(
      job_key TEXT NOT NULL, run TEXT NOT NULL, task TEXT NOT NULL, template TEXT NOT NULL,
      source_hash TEXT NOT NULL, policy_hash TEXT NOT NULL, identity_hash TEXT NOT NULL,
      PRIMARY KEY(job_key,policy_hash));
    CREATE INDEX IF NOT EXISTS experiment_stage_lookup ON experiment_stage_inputs(
      run,task,template,source_hash,policy_hash,identity_hash);`);
}

export interface ExperimentBinding {
  key: string; binding: string; sourceHash: string | null;
  /** Uncommitted workspace digest at admission; null for ordinary jobs. */
  dirtyHash: string | null;
  /** Digest of the dependency artifacts and base the staged source rests on. */
  dependencyHash: string;
}

/** A call alias freezes its original source even if later edits occur before
 * reconciliation. New IDs reuse work only on the exact same source and input. */
export function experimentBinding(store: Store, cfg: PinnedSwarm, c: Capsule, call: Call): ExperimentBinding {
  const name = String(call.arguments.name), template = cfg.spec.jobs![name], input = call.arguments.input;
  const command = cfg.jobAdapters![name]; let sourceHash: string | null = null;
  let dirtyHash: string | null = null;
  const dependencyHash = digest({ base: cfg.baseCommit,
    dependencies: c.dependencies.map(d => ({ task: d.taskId, artifact: d.artifactHash })) });
  const alias = template.experiment ? store.db.prepare(`SELECT job_key,source_hash FROM experiment_job_calls
    WHERE run=? AND task=? AND call_id=? AND template=?`).get(c.runId, c.task.id, call.id, name) : null;
  if (template.experiment) {
    const thread = store.db.prepare("SELECT state,fence FROM agent_threads WHERE run=? AND task=?").get(c.runId, c.task.id);
    invariant(thread && thread.fence === c.fence, "experiment requires current durable source observations");
    const state = store.readArtifact(String(thread.state)) as unknown as ThreadState;
    dirtyHash = state.patchHash ?? digest("");
    const dependencies = c.dependencies.map(d => ({ task: d.taskId, artifact: d.artifactHash }));
    sourceHash = alias ? String(alias.source_hash)
      : digest({ base: cfg.baseCommit, dependencies, patch: dirtyHash });
  }
  const binding = digest({ command, template, input, base: cfg.baseCommit, ...(sourceHash ? { sourceHash } : {}) });
  const key = template.research || template.experiment?.reuseIdentical
    ? digest({ run: c.runId, task: c.task.id, name, binding })
    : digest({ run: c.runId, task: c.task.id, call: call.id, name });
  invariant(!alias || alias.job_key === key, "experiment call replay input drift");
  return { key, binding, sourceHash, dirtyHash, dependencyHash };
}

export interface PromotionInputs {
  /** Declared identity fields plus optional receipt-binding and artifact fields. */
  fields: string[];
  identityHash: string;
  /** Digest per declared receipt-binding field; artifacts keep their hashes. */
  bindings: Record<string, string>;
  artifacts: Record<string, string | string[]>;
}

/** Promote only a stage whose declared identity, receipt bindings and input
 * artifact hashes all match. Mutable artifact references therefore revalidate:
 * changed bytes yield a new hash and miss the prior promotion. */
export function promotionInputs(gate: NonNullable<ExperimentPolicy["promotion"]>, input: Json): PromotionInputs {
  const bind = gate.bind ?? [], artifacts = gate.artifacts ?? [];
  const fields = [...gate.matchInput, ...bind, ...artifacts];
  const bindings: Record<string, string> = {}, referenced: Record<string, string | string[]> = {};
  for (const name of bind) {
    invariant(Object.hasOwn(input, name) && input[name] !== null, `experiment identity missing '${name}'`);
    bindings[name] = digest(input[name]);
  }
  for (const name of artifacts) {
    invariant(Object.hasOwn(input, name) && input[name] !== null, `experiment artifact missing '${name}'`);
    const value = input[name];
    const list = Array.isArray(value) ? value : [value];
    invariant(list.length > 0 && list.length <= 64 && list.every(x => typeof x === "string" && /^[a-f0-9]{64}$/.test(x)),
      `experiment artifact '${name}' must be a content digest or a bounded list of digests`);
    referenced[name] = Array.isArray(value) ? list as string[] : list[0] as string;
  }
  return { fields, identityHash: identity(input, fields), bindings, artifacts: referenced };
}

function identity(input: Json, names: string[]): string {
  invariant(input && typeof input === "object" && !Array.isArray(input), "experiment input must be an object");
  return digest(names.map(name => {
    invariant(Object.hasOwn(input, name) && input[name] !== null, `experiment identity missing '${name}'`);
    return [name, input[name]];
  }));
}

/** Materialize configured downstream projections at submission. Promotion
 * uses an indexed lookup instead of scanning tasks, transcripts or job history. */
export function recordExperimentInput(store: Store, cfg: PinnedSwarm, c: Capsule, call: Call, b: ExperimentBinding): void {
  if (!b.sourceHash) return;
  const name = String(call.arguments.name);
  store.db.prepare("INSERT OR IGNORE INTO experiment_job_calls VALUES(?,?,?,?,?,?)")
    .run(c.runId, c.task.id, call.id, name, b.key, b.sourceHash);
  for (const job of Object.values(cfg.spec.jobs!)) {
    const gate = job.experiment?.promotion; if (gate?.from !== name) continue;
    store.db.prepare("INSERT OR IGNORE INTO experiment_stage_inputs VALUES(?,?,?,?,?,?,?)")
      .run(b.key, c.runId, c.task.id, name, b.sourceHash, digest(gate), promotionInputs(gate, call.arguments.input).identityHash);
  }
}

/** Called inside the job-intent transaction. Existing remote identities bypass
 * new gates so a missing prerequisite cannot prevent reconciliation. */
export function experimentPromotion(store: Store, cfg: PinnedSwarm, c: Capsule, call: Call, b: ExperimentBinding): Json | null {
  const name = String(call.arguments.name);
  const gate = cfg.spec.jobs![name].experiment?.promotion; if (!gate) return null;
  const declared = promotionInputs(gate, call.arguments.input), policyHash = digest(gate);
  const row = store.db.prepare(`SELECT j.* FROM experiment_stage_inputs i JOIN research_jobs j ON j.key=i.job_key
    WHERE i.run=? AND i.task=? AND i.template=? AND i.source_hash=? AND i.policy_hash=? AND i.identity_hash=?
    ORDER BY j.created DESC,j.rowid DESC LIMIT 1`)
    .get(c.runId, c.task.id, gate.from, b.sourceHash, policyHash, declared.identityHash);
  const hint = `EXPERIMENT_PROMOTION_REQUIRED: run '${gate.from}' for the same source and declared input identity; its latest reconciled result must satisfy the configured metric threshold`;
  invariant(row?.status === "SUCCEEDED" && row.result_hash && row.reconciliation_hash, hint);
  const reply = store.readArtifact(String(row.result_hash)) as any;
  const reconciliation = store.readArtifact(String(row.reconciliation_hash)) as any;
  const predecessor = store.db.prepare("SELECT * FROM experiment_job_calls WHERE run=? AND task=? AND job_key=?")
    .get(c.runId, c.task.id, row.key);
  invariant(reply.key === row.key && reply.jobId === row.job_id && reply.status === "SUCCEEDED" &&
    reconciliation.key === row.key && reconciliation.jobId === row.job_id && reconciliation.status === row.status &&
    reconciliation.template === gate.from && reconciliation.inputHash === row.input_hash &&
    reconciliation.baseCommit === cfg.baseCommit && reconciliation.replyHash === row.result_hash &&
    sourceOf(predecessor) === b.sourceHash,
    "experiment promotion receipt binding changed");
  let metric: any = reply.result;
  for (const part of gate.metric) {
    invariant(metric && typeof metric === "object" && Object.hasOwn(metric, part), hint); metric = metric[part];
  }
  invariant(typeof metric === "number" && Number.isFinite(metric) &&
    (gate.direction === "max" ? metric >= gate.threshold : metric <= gate.threshold), hint);
  // A frozen independent assessment is evidence, never an allocation shortcut.
  let assessment: Json | null = null;
  if (gate.requireAssessment) {
    const installed = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='research_assessments'").get();
    const record = installed ? store.db.prepare(`SELECT assessment_hash,outcome FROM research_assessments
      WHERE run=? AND task=? AND template=? AND job_key=?`).get(c.runId, c.task.id, gate.from, row.key) : null;
    invariant(record, `EXPERIMENT_ASSESSMENT_REQUIRED: '${gate.from}' job ${row.key} has no frozen research assessment`);
    store.readArtifact(String(record.assessment_hash));
    assessment = JSON.parse(canonical({ template: gate.from,
      assessmentHash: String((record as any).assessment_hash), outcome: String((record as any).outcome) }));
  }
  return JSON.parse(canonical({ schema: 1, kind: "experiment-promotion", trust: "COMPUTE_ALLOCATION_NOT_ACCEPTANCE",
    from: gate.from, jobKey: row.key, resultHash: row.result_hash, reconciliationHash: row.reconciliation_hash,
    sourceHash: b.sourceHash, dirtyHash: b.dirtyHash, dependencyHash: b.dependencyHash,
    commandHash: digest(cfg.jobAdapters![gate.from]), inputHash: row.input_hash,
    policyHash, identityHash: declared.identityHash, bindings: declared.bindings, artifacts: declared.artifacts,
    metric, threshold: gate.threshold, direction: gate.direction,
    ...(assessment ? { assessment } : {}) }));
}

const sourceOf = (alias: any): string | null => alias ? String(alias.source_hash) : null;

/** Policy projection in the worker context; no extra model request. */
export function experimentPipelineContext(cfg: PinnedSwarm, names: string[] = []): Json {
  return Object.fromEntries(names.filter(name => cfg.spec.jobs?.[name]?.experiment)
    .map(name => [name, cfg.spec.jobs![name].experiment!])) as unknown as Json;
}
