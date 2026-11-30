import { attachPinRecovery, type PinOwnerRecovery } from "../dynamicDag.ts";
import { canonical, digest, invariant } from "../kernel.ts";
import { rebuildSchedulerIndex } from "../schedulerIndex.ts";
import type { Store } from "../store.ts";
import type { Capsule, Json, Task } from "../types.ts";
import { inScope, validateSwarmTasks, type PinnedSwarm } from "./config.ts";
import { recordPinFloor, type PinFloor } from "./sharedPins.ts";
import type { ThreadState } from "./session.ts";
import { LocalGitHands } from "./workspace.ts";

type Owner = Parameters<typeof attachPinRecovery>[3][number];
const asJson = (value: unknown): Json => JSON.parse(canonical(value));

export async function stageSharedPinRecovery(store: Store, cfg: PinnedSwarm, run: string, version: number,
  floor: PinFloor, signal: AbortSignal, sponsor?: string): Promise<{ owners: Owner[]; recoveries: PinOwnerRecovery[] }> {
  const authority = cfg.spec.sharedContractPins;
  invariant(authority && cfg.writerContainment && floor.schema === 1, "unavailable shared pin revision authority");
  const current = store.db.prepare("SELECT contract,recipe,graph_version FROM runs WHERE id=?").get(run);
  invariant(current?.graph_version === version, "stale shared pin revision");
  const existing = store.db.prepare("SELECT 1 FROM shared_pin_paths WHERE run=? AND path=?");
  const newPins = floor.pins.filter(pin => !existing.get(run, pin.path));
  const owners = new Map<string, { rule: NonNullable<typeof authority.owners>[number]; deps: string[]; witnesses: Json[] }>();
  const recoveries: PinOwnerRecovery[] = [];
  if (!newPins.length) return { owners: [], recoveries };
  const tracked = store.db.prepare(`SELECT t.spec,t.fence,t.status,a.state FROM tasks t
    LEFT JOIN agent_threads a ON a.run=t.run AND a.task=t.id
    WHERE t.run=? AND t.status IN ('READY','RUNNING') ORDER BY t.id`).all(run);
  for (const row of tracked) {
    const task = JSON.parse(row.spec) as Task;
    const affected = newPins.filter(pin => inScope(pin.path, task.writeScope));
    if (!affected.length || (!row.state && row.status !== "RUNNING")) continue;
    const state = row.state ? store.readArtifact(row.state) as unknown as ThreadState : undefined;
    const capsule: Capsule = { schema: 1, task, runId: run, fence: row.fence,
      contractHash: current.contract, recipeHash: current.recipe, dependencies: [] };
    const profile = cfg.spec.agents[task.agent ?? cfg.spec.defaultAgent];
    const hands = new LocalGitHands(store, cfg, capsule, profile, signal, state?.patchHash ?? null);
    try {
      const staged = await hands.partition(affected.map(pin => pin.path));
      if (task.id === sponsor) {
        invariant(staged.evicted.length === 0, "shared pin owner is required before the spawning worker edits that interface");
        continue;
      }
      // No prior patch is republished from the live writer. All material here
      // came from the checked-in durable checkpoint and a private Git index.
      const consumerOwners = new Set<string>();
      for (const change of staged.evicted) {
        const targets = affected.filter(pin => change.paths.includes(pin.path));
        invariant(targets.length === 1, "shared pin rename has competing owner targets");
        const target = targets[0];
        const agent = task.agent ?? cfg.spec.defaultAgent;
        const check = task.closure?.hardGoalPredicateId ?? profile.checks[0];
        const rule = authority.owners?.find(owner => owner.path === target.path) ??
          (check && cfg.spec.checks[check]?.replaySafe ? { path: target.path, agent, check } : undefined);
        invariant(rule && !inScope(target.path, cfg.spec.protectedPaths) &&
          target.consumers.length >= 2 && target.blob !== null && staged.fork === floor.tree,
        "shared pin eviction needs a declared owner and a resolved fork edge");
        const witness = store.artifact(asJson({ schema: 1, run, version, target: target.path, consumer: task.id,
          edge: target.consumers[0], fork: floor.tree, blob: target.blob, patch: change.patch, paths: change.paths }));
        const owner = owners.get(target.path) ?? { rule, deps: task.dependencies, witnesses: [] };
        invariant(digest(owner.deps) === digest(task.dependencies) && digest(owner.rule) === digest(rule),
          "shared pin candidates have incompatible prerequisite closures or checks");
        owner.witnesses.push({ consumer: task.id, witness });
        owners.set(target.path, owner);
        consumerOwners.add(ownerTaskId(run, version + 1, target.path));
      }
      const receipt = store.artifact(asJson({ schema: 1, run, version, task: task.id, priorFence: row.fence,
        priorState: row.state, floor: digest(floor), retained: staged.kept, evicted: staged.evicted }));
      recoveries.push({ task, state: row.state ?? null, fence: row.fence, delta: staged.kept, receipt,
        owners: [...consumerOwners].sort() });
    } finally { await hands.dispose(); }
  }
  return {
    owners: [...owners].map(([path, { rule, deps, witnesses }]) => {
      const receipt = store.artifact(asJson({ schema: 1, run, revision: version + 1, target: path, witnesses }));
      const task: Task = { id: ownerTaskId(run, version + 1, path), agent: rule.agent,
        goal: `Repair the shared contract at ${path} using the verified dependency witness.`,
        acceptance: [`Independently pass ${rule.check} on the changed contract.`], dependencies: deps,
        writeScope: [path], readScope: [path], input: { pin: path, witnesses, receipt },
        ...(cfg.spec.agents[rule.agent].completionPolicy === "hard-goal-handoff" ? {
          closure: { hardGoalPredicateId: rule.check },
        } : {}) };
      validateSwarmTasks(cfg.spec, [task], new Map([[task.id, path]]));
      return { task, target: path, receipt };
    }),
    recoveries,
  };
}

function ownerTaskId(run: string, revision: number, path: string): string {
  return `pin.${digest({ run, revision, path }).slice(0, 32)}`;
}

export function applySharedPinRecovery(store: Store, run: string, family: string, version: number, floor: PinFloor,
  staged: Awaited<ReturnType<typeof stageSharedPinRecovery>>, standalone = false): string {
  const row = store.db.prepare("SELECT recipe,graph_version FROM runs WHERE id=?").get(run);
  invariant(row?.graph_version === version, "parallel graph changed during shared pin staging");
  const receipt = recordPinFloor(store, run, family, version + 1, floor);
  if (staged.owners.length || staged.recoveries.length) attachPinRecovery(store, run, version + 1, staged.owners, staged.recoveries);
  if (standalone) {
    store.db.prepare("UPDATE runs SET graph_version=graph_version+1 WHERE id=?").run(run);
    rebuildSchedulerIndex(store, run, store.recipe(row.recipe));
  }
  return receipt;
}
