import { canonical, digest, invariant } from "../kernel.ts";
import type { Store } from "../store.ts";
import type { Json, Task } from "../types.ts";
import { checkVisibility, inScope, keys, safePath, type PinnedSwarm } from "./config.ts";

export interface IntakeChoice { id: string; behavior: string; paths: string[]; check: string }
export interface IntakeDefault { ambiguity: string; choice: IntakeChoice; basis: string; invalidation: string }
export interface IntakeInput {
  mode: "interactive" | "unattended";
  gaps?: { id: string; question: string; choices: IntakeChoice[] }[];
  answers?: Record<string, string>;
}
type IntakeRecord = {
  schema: 1; goal: string; taskHash: string; mode: IntakeInput["mode"] | "direct";
  gaps: NonNullable<IntakeInput["gaps"]>; choices?: { gap: string; option: IntakeChoice; basis: string; invalidation?: string }[];
};
export function installIntake(store: Store): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS swarm_intake(
      objective TEXT PRIMARY KEY, assessment TEXT NOT NULL, resolved TEXT, cfg TEXT NOT NULL, answers TEXT);
    CREATE TABLE IF NOT EXISTS swarm_intake_revisions(
      objective TEXT NOT NULL, revision INTEGER NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY(objective,revision));
  `);
}

export function readIntake(store: Store, objective: string): Json | null {
  const row = store.db.prepare("SELECT assessment,resolved FROM swarm_intake WHERE objective=?").get(objective);
  if (!row) return null;
  const record = store.readArtifact(row.resolved ?? row.assessment) as unknown as IntakeRecord;
  return { state: row.resolved ? "READY" : "PENDING_INTAKE", promptDigest: record.goal, mode: record.mode,
    assessment: row.assessment, receipt: row.resolved, ...(record.choices ? { decisions: record.choices } : { gaps: record.gaps }) };
}

function validateChoice(choice: IntakeChoice, tasks: Task[], cfg: PinnedSwarm): void {
  keys(choice, ["id", "behavior", "paths", "check"]);
  invariant(typeof choice.id === "string" && /^[a-zA-Z0-9_.-]{1,64}$/.test(choice.id) &&
    typeof choice.behavior === "string" && choice.behavior.trim().length > 0 && Buffer.byteLength(choice.behavior) <= 512,
    "invalid observable intake choice");
  invariant(Array.isArray(choice.paths) && choice.paths.length <= 8, "invalid intake choice paths");
  choice.paths.forEach(safePath);
  invariant(tasks.some(task => {
    const agent = cfg.spec.agents[task.agent ?? cfg.spec.defaultAgent];
    return agent.checks.includes(choice.check) && checkVisibility(cfg.spec, choice.check) === "worker_visible" &&
      choice.paths.every(path => inScope(path, task.writeScope));
  }), "intake choice exceeds the order's admitted check or scope");
}

export function captureIntake(store: Store, cfg: PinnedSwarm, objective: string, goal: string, tasks: Task[],
  input?: IntakeInput, replace = false): boolean {
  installIntake(store);
  const config = digest(cfg);
  const taskHash = digest(tasks);
  const goalHash = digest(goal);
  return store.transaction(() => {
    const row = store.db.prepare("SELECT assessment,resolved,cfg,answers FROM swarm_intake WHERE objective=?").get(objective);
    if (replace) {
      const live = store.db.prepare("SELECT owner,lease,state FROM swarm_objectives WHERE id=?").get(objective);
      invariant(!live || (live.state !== "COMPLETE" && (!live.owner || live.lease <= Date.now())),
        "intake revision requires an available objective");
    }
    const old = row ? store.readArtifact(row.assessment) as unknown as IntakeRecord : null;
    invariant(!row || (row.cfg === config && (old!.taskHash === taskHash && old!.goal === goalHash || replace)),
      "objective intake binding changed");
    if (old && !replace && input?.gaps) invariant(digest(input.gaps) === digest(old.gaps),
      "an intake assessment is already recorded");
    if (row?.resolved && !replace) return true;
    const assessment = old && !replace ? old : { schema: 1 as const, goal: goalHash,
      taskHash, mode: input?.mode ?? "direct", gaps: input?.gaps ?? [] };
    if (input) invariant(["interactive", "unattended"].includes(input.mode) && assessment.mode === input.mode, "intake mode changed");
    invariant(Array.isArray(assessment.gaps) && assessment.gaps.length <= 3 &&
      new Set(assessment.gaps.map(gap => gap.id)).size === assessment.gaps.length, "intake assessment exceeds the question budget");
    for (const gap of assessment.gaps) {
      keys(gap, ["id", "question", "choices"]);
      invariant(typeof gap.id === "string" && /^[a-zA-Z0-9_.-]{1,64}$/.test(gap.id) &&
        typeof gap.question === "string" && gap.question.trim().length > 0 && Buffer.byteLength(gap.question) <= 512 &&
        Array.isArray(gap.choices) && gap.choices.length >= 2 && gap.choices.length <= 3 &&
        new Set(gap.choices.map(choice => choice.id)).size === gap.choices.length, "invalid bounded intake assessment");
      for (const choice of gap.choices) validateChoice(choice, tasks, cfg);
    }
    if (input?.answers) invariant(assessment.mode === "interactive" &&
      Object.keys(input.answers).every(key => assessment.gaps.some(gap => gap.id === key)), "unexpected intake answer");
    const answers = { ...(!replace && row?.answers ? JSON.parse(row.answers) : {}), ...(input?.answers ?? {}) };
    const decisions: NonNullable<IntakeRecord["choices"]> = [];
    for (const gap of assessment.gaps) {
      const answer = answers[gap.id];
      if (answer !== undefined) {
        const choice = gap.choices.find(option => option.id === answer);
        invariant(choice, "intake answer must name a declared interpretation");
        decisions.push({ gap: gap.id, option: choice, basis: "operator answer" });
      } else if (assessment.mode === "unattended") {
        const rule = cfg.spec.intake?.defaults.find(item => item.ambiguity === gap.id);
        if (rule && gap.choices.some(choice => digest(choice) === digest(rule.choice)))
          decisions.push({ gap: gap.id, option: rule.choice, basis: rule.basis, invalidation: rule.invalidation });
      }
    }
    const assessed = store.artifact(JSON.parse(canonical(assessment)));
    const resolved = decisions.length === assessment.gaps.length ?
      store.artifact(JSON.parse(canonical({ ...assessment, choices: decisions }))) : null;
    store.db.prepare(`INSERT INTO swarm_intake VALUES(?,?,?,?,?)
      ON CONFLICT(objective) DO UPDATE SET assessment=excluded.assessment,resolved=excluded.resolved,answers=excluded.answers`)
      .run(objective, assessed, resolved, config, canonical(answers));
    store.event("objective.intake", { objective, assessment: assessed, receipt: resolved });
    return resolved !== null;
  });
}

export function intakePlan(store: Store, cfg: PinnedSwarm, id: string, tasks: Task[]): Task[] {
  const row = store.db.prepare("SELECT resolved FROM swarm_intake WHERE objective=?").get(id);
  if (!row?.resolved) return tasks;
  const artifact = store.readArtifact(row.resolved) as unknown as IntakeRecord;
  invariant(artifact.taskHash === digest(tasks), "intake is bound to a different task plan");
  return tasks.map(task => {
    const agent = cfg.spec.agents[task.agent ?? cfg.spec.defaultAgent];
    const accepted = (artifact.choices ?? []).filter(({ option }) =>
      agent.checks.includes(option.check) && option.paths.every(path => inScope(path, task.writeScope)));
    return { ...task, acceptance: [...task.acceptance, ...accepted.map(({ option }) =>
      `Adopt the resolved requirement '${option.behavior}' with independent check ${option.check}.`)] };
  });
}
