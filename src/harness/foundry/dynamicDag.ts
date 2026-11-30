import { canonical, digest, identifier, invariant, validateTasks } from "./kernel.ts";
import { accessConflicts, compilePlan } from "./productivity.ts";
import { rebuildSchedulerIndex } from "./schedulerIndex.ts";
import { refreshRunAllocations, registerTaskGoals } from "./evidenceFabric.ts";
import type { Store } from "./store.ts";
import type { Capsule, Json, Measurement, SpawnPolicy, Task } from "./types.ts";

export interface SpawnResult {
  childIds: string[];
  complete: boolean;
  parentDeferred?: boolean;
  dependencies: { taskId: string; artifactHash: string; artifact: Json }[];
}
export interface SpawnYield {
  reason: string;
  wakeAt: number;
  measurement: Measurement;
}

function within(path: string, scopes: readonly string[]): boolean {
  return scopes.some(scope => path === scope || path.startsWith(`${scope}/`));
}
function same(a: unknown, b: unknown): boolean {
  return canonical(a ?? null) === canonical(b ?? null);
}
function dependencyOrders(a: Task, b: Task, byId: Map<string, Task>): boolean {
  const reaches = (from: Task, target: string): boolean => {
    const todo = [...from.dependencies]; const seen = new Set<string>();
    for (let i = 0; i < todo.length; i++) {
      const id = todo[i]!; if (id === target) return true;
      if (seen.has(id)) continue; seen.add(id);
      const dependency = byId.get(id); if (dependency) todo.push(...dependency.dependencies);
    }
    return false;
  };
  return reaches(a, b.id) || reaches(b, a.id);
}

function validatePolicy(store: Store, policy: SpawnPolicy): void {
  const limit = store.contract().limits.tasks;
  invariant(Number.isSafeInteger(policy.maxChildrenPerTask) && policy.maxChildrenPerTask > 0 &&
    policy.maxChildrenPerTask <= 32, "invalid dynamic child limit");
  invariant(Number.isSafeInteger(policy.maxDepth) && policy.maxDepth > 0 && policy.maxDepth <= 32,
    "invalid dynamic depth limit");
  invariant(Number.isSafeInteger(policy.maxSpawnedTasks) && policy.maxSpawnedTasks > 0 &&
    policy.maxSpawnedTasks <= limit, "invalid dynamic task limit");
}

/** Admit one provider-requested child batch without giving the provider scheduler authority.
 * The parent task specification stays immutable so durable model-thread bindings survive
 * deferral/restart. Runtime edges are host-owned and independently verified. */
export function spawnTasks(store: Store, c: Capsule, requestKey: string, requestHash: string,
  children: Task[], policy: SpawnPolicy, now = Date.now(), yieldParent?: SpawnYield,
  assertAdmission?: () => void): SpawnResult {
  validatePolicy(store, policy);
  invariant(typeof requestKey === "string" && requestKey.length > 0 && requestKey.length <= 256,
    "invalid spawn request key");
  invariant(/^[a-f0-9]{64}$/.test(requestHash), "invalid spawn request hash");

  const state = store.transaction(() => {
    const run = store.db.prepare("SELECT recipe,contract,status FROM runs WHERE id=?").get(c.runId);
    const parentRow = store.db.prepare("SELECT spec,status,fence,deadline FROM tasks WHERE run=? AND id=?")
      .get(c.runId, c.task.id);
    invariant(run?.status === "RUNNING" && run.recipe === c.recipeHash && run.contract === c.contractHash &&
      parentRow?.status === "RUNNING" && parentRow.fence === c.fence && parentRow.deadline > now,
      "stale spawn authority");
    const parent = JSON.parse(parentRow.spec) as Task;
    invariant(digest(parent) === digest(c.task), "spawn parent binding drift");
    const deferParent = () => {
      if (!yieldParent) return false;
      invariant(Number.isSafeInteger(yieldParent.wakeAt) && yieldParent.wakeAt >= 0, "invalid spawn wake time");
      invariant(typeof yieldParent.reason === "string" && yieldParent.reason.length > 0, "invalid spawn deferral reason");
      const a = store.db.prepare("SELECT started,status FROM attempts WHERE run=? AND task=? AND fence=?")
        .get(c.runId, c.task.id, c.fence);
      invariant(a?.status === "RUNNING", "spawn parent attempt is not running");
      const wake = Math.max(now, yieldParent.wakeAt);
      store.db.prepare(`UPDATE attempts SET status='DEFERRED',ended=?,duration=?,tokens=?,cost=?
        WHERE run=? AND task=? AND fence=? AND status='RUNNING'`)
        .run(now, Math.max(0, now - a.started), yieldParent.measurement.tokens,
          yieldParent.measurement.costUsd, c.runId, c.task.id, c.fence);
      store.db.prepare("UPDATE tasks SET status='READY',owner=NULL,deadline=NULL,error=? WHERE run=? AND id=? AND fence=?")
        .run(yieldParent.reason.slice(0, 1024), c.runId, c.task.id, c.fence);
      store.db.prepare(`INSERT INTO task_waits(run,task,wake,kind,reason) VALUES(?,?,?,?,?)
        ON CONFLICT(run,task) DO UPDATE SET wake=excluded.wake,kind=excluded.kind,reason=excluded.reason`)
        .run(c.runId, c.task.id, wake, "spawn", yieldParent.reason.slice(0, 1024));
      store.event("task.deferred", { fence: c.fence, wakeAt: wake, kind: "spawn",
        reason: yieldParent.reason.slice(0, 1024), atomicWithSpawn: true }, c.runId, c.task.id);
      return true;
    };

    const existing = store.db.prepare(
      "SELECT request_hash,children FROM spawn_requests WHERE run=? AND parent=? AND request_key=?"
    ).get(c.runId, c.task.id, requestKey);
    if (existing) {
      invariant(existing.request_hash === requestHash, "spawn request drift");
      const childIds = JSON.parse(existing.children) as string[];
      invariant(Array.isArray(childIds) && childIds.every(id => typeof id === "string"),
        "corrupt spawn request");
      const rows = childIds.map(id =>
        store.db.prepare("SELECT status,artifact FROM tasks WHERE run=? AND id=?").get(c.runId, id));
      const complete = rows.every(row => row?.status === "PASS" && typeof row.artifact === "string");
      const parentDeferred = !complete ? deferParent() : false;
      return {
        childIds,
        complete,
        parentDeferred,
        refs: complete ? rows.map((row, i) => ({ id: childIds[i], hash: row!.artifact as string })) : [],
      };
    }

    assertAdmission?.();
    const ids = admitChildren(store, c.runId, parent, c.recipeHash, requestKey, requestHash, children, policy, now);
    const parentDeferred = deferParent();
    return { childIds: ids, complete: false, parentDeferred,
      refs: [] as { id: string; hash: string }[] };
  });

  const dependencies = state.refs.map(ref => ({
    taskId: ref.id,
    artifactHash: ref.hash,
    artifact: store.readArtifact(ref.hash),
  }));
  return { childIds: state.childIds, complete: state.complete,
    parentDeferred: state.parentDeferred, dependencies };
}

/** Host policy admission for an untouched task, called only inside its atomic
 * policy transaction. No worker lease is fabricated, renewed or consumed. */
export function expandUnstartedTaskInTransaction(store: Store, runId: string, parentId: string,
  requestKey: string, requestHash: string, children: Task[], policy: SpawnPolicy, now = Date.now()): string[] {
  validatePolicy(store, policy);
  const run = store.db.prepare("SELECT status,recipe,contract FROM runs WHERE id=?").get(runId);
  const row = store.db.prepare("SELECT spec,status,fence FROM tasks WHERE run=? AND id=?").get(runId, parentId);
  invariant(run?.status === "RUNNING" && run.contract === digest(store.contract()), "inactive policy run");
  invariant(row?.status === "READY" && row.fence === 0, "policy expansion requires an unstarted READY task");
  invariant(!store.db.prepare("SELECT 1 FROM spawn_requests WHERE run=? AND parent=? AND request_key=?")
    .get(runId, parentId, requestKey), "duplicate policy expansion key");
  return admitChildren(store, runId, JSON.parse(row.spec), String(run.recipe), requestKey, requestHash, children, policy, now);
}

/** Shared validation and structural writes for worker- and policy-proposed
 * children. The caller owns the transaction and validates current authority. */
function admitChildren(store: Store, runId: string, parent: Task, recipeHash: string,
  requestKey: string, requestHash: string, children: Task[], policy: SpawnPolicy, now: number): string[] {
  invariant(Array.isArray(children) && children.length > 0 &&
    children.length <= policy.maxChildrenPerTask, "spawn child batch exceeds limit");
  const parentEdge = store.db.prepare("SELECT depth FROM spawn_edges WHERE run=? AND child=?")
    .get(runId, parent.id);
  const depth = (parentEdge?.depth ?? 0) + 1;
  invariant(depth <= policy.maxDepth, "spawn depth exceeds limit");

  const priorEdges = store.db.prepare(
    "SELECT child FROM spawn_edges WHERE run=? AND parent=? ORDER BY child"
  ).all(runId, parent.id);
  invariant(priorEdges.length + children.length <= policy.maxChildrenPerTask,
    "parent dynamic child limit exceeded");
  const totalSpawned = store.db.prepare("SELECT COUNT(*) AS n FROM spawn_edges WHERE run=?")
    .get(runId)!.n as number;
  invariant(totalSpawned + children.length <= policy.maxSpawnedTasks,
    "run dynamic task limit exceeded");
  const totalTasks = store.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE run=?")
    .get(runId)!.n as number;
  invariant(totalTasks + children.length <= store.contract().limits.tasks,
    "contract task limit exceeded");

  const readable = [...parent.writeScope, ...(parent.readScope ?? [])];
  const childIds = new Set<string>();
  for (const child of children) {
    identifier(child.id);
    invariant(child.id.startsWith(`${parent.id}.`) && child.id.length > parent.id.length + 1,
      "spawned child id must be parent-namespaced");
    invariant(!childIds.has(child.id), "duplicate spawned child id");
    childIds.add(child.id);
    invariant(!store.db.prepare("SELECT 1 FROM tasks WHERE run=? AND id=?")
      .get(runId, child.id), "spawned child id already exists");
  }
  for (const child of children) {
    const inherited = child.dependencies.filter(id => parent.dependencies.includes(id));
    const siblingDependencies = child.dependencies.filter(id => !parent.dependencies.includes(id));
    invariant(same(inherited, parent.dependencies),
      "spawned child must preserve parent dependencies");
    invariant(siblingDependencies.every(id => childIds.has(id) && id !== child.id),
      "spawned child dependency must name a sibling in this batch");
    invariant(same(child.dependencyViews, parent.dependencyViews),
      "spawned child dependency views must match parent inputs");
    for (const path of child.writeScope)
      invariant(within(path, parent.writeScope),
        "spawned child write scope exceeds parent authority");
    for (const path of child.readScope ?? [])
      invariant(within(path, readable),
        "spawned child read scope exceeds parent authority");
  }

  const priorTasks = priorEdges.map(edge => {
    const row = store.db.prepare("SELECT spec FROM tasks WHERE run=? AND id=?")
      .get(runId, edge.child);
    invariant(row?.spec, "missing prior spawned child");
    return JSON.parse(row.spec) as Task;
  });
  const peers = [...priorTasks, ...children];
  const peerById = new Map(peers.map(task => [task.id, task]));
  for (let i = 0; i < peers.length; i++) for (let j = i + 1; j < peers.length; j++) {
    invariant(!accessConflicts(peers[i], peers[j]) || dependencyOrders(peers[i], peers[j], peerById),
      "spawned sibling access conflict; order conflicting work with dependsOn or use narrower scopes");
  }

  const graph: Task[] = store.db.prepare("SELECT spec FROM tasks WHERE run=?")
    .all(runId).map(row => JSON.parse(row.spec));
  graph.push(...children);
  validateTasks(store.contract(), graph);
  compilePlan(graph, store.recipe(recipeHash), store.contract().limits.contextBytes);

  const insert = store.db.prepare("INSERT INTO tasks(run,id,spec,status) VALUES(?,?,?,'READY')");
  for (const child of children) insert.run(runId, child.id, canonical(child));
  const ids = children.map(child => child.id);
  store.db.prepare("INSERT INTO spawn_requests VALUES(?,?,?,?,?,?,?)")
    .run(runId, parent.id, requestKey, requestHash, canonical(ids), depth, now);
  const edgeInsert = store.db.prepare("INSERT INTO spawn_edges VALUES(?,?,?,?,?,?)");
  for (const child of children)
    edgeInsert.run(runId, parent.id, child.id, requestKey, depth, now);
  store.db.prepare("UPDATE runs SET graph_version=graph_version+1 WHERE id=?").run(runId);
  // Dynamic expansion is the uncommon structural operation. Pay O(V+E) here
  // once so subsequent claims remain bounded to ready/running work.
  rebuildSchedulerIndex(store, runId, store.recipe(recipeHash), now);
  registerTaskGoals(store, runId, children, parent.id, undefined, now);
  refreshRunAllocations(store, runId, now);
  store.event("task.expanded",
    { parent: parent.id, requestKey, depth, children: ids }, runId, parent.id);
  return ids;
}

export interface PinOwnerRecovery {
  task: Task;
  state: string | null;
  fence: number;
  delta: string;
  receipt: string;
  owners: string[];
}

/** Host-only, inside the same transaction that admits the structural floor.
 * Tasks contain all executable dependencies; the ledger carries provenance. */
export function attachPinRecovery(store: Store, run: string, revision: number,
  owners: { task: Task; target: string; receipt: string }[], recoveries: PinOwnerRecovery[], now = Date.now()): void {
  const active = store.db.prepare("SELECT recipe,status FROM runs WHERE id=?").get(run);
  invariant(active?.status === "RUNNING", "pin recovery requires an active run");
  const already = store.db.prepare("SELECT owner,receipt FROM shared_pin_owners WHERE run=? AND revision=? AND path=?");
  for (const entry of owners) {
    const prior = already.get(run, revision, entry.target);
    if (prior) {
      invariant(prior.owner === entry.task.id && prior.receipt === entry.receipt, "pin-owner replay drift");
      continue;
    }
    invariant(entry.task.writeScope.length === 1 && entry.task.writeScope[0] === entry.target,
      "pin owner requires one exact write target");
    store.db.prepare("INSERT INTO tasks(run,id,spec,status) VALUES(?,?,?,'READY')")
      .run(run, entry.task.id, canonical(entry.task));
    store.db.prepare("INSERT INTO shared_pin_owners VALUES(?,?,?,?,?,NULL)")
      .run(run, revision, entry.target, entry.task.id, entry.receipt);
    store.event("swarm.pin.owner", { revision, path: entry.target, task: entry.task.id, witness: entry.receipt }, run, entry.task.id);
  }
  for (const recovery of recoveries) {
    const row = store.db.prepare("SELECT spec,fence,status FROM tasks WHERE run=? AND id=?").get(run, recovery.task.id);
    const current = store.db.prepare("SELECT state FROM agent_threads WHERE run=? AND task=?").get(run, recovery.task.id);
    invariant(row?.fence === recovery.fence && (current?.state ?? null) === recovery.state &&
      digest(JSON.parse(row.spec)) === digest(recovery.task) && ["READY", "RUNNING"].includes(row.status),
    "pin revision collided with a new sibling checkpoint");
    const task = { ...recovery.task, dependencies: [...new Set([...recovery.task.dependencies, ...recovery.owners])] };
    store.db.prepare(`UPDATE attempts SET status='DEFERRED',ended=?,duration=MAX(0,?-started)
      WHERE run=? AND task=? AND fence=? AND status='RUNNING'`).run(now, now, run, task.id, recovery.fence);
    store.db.prepare(`UPDATE tasks SET spec=?,fence=fence+1,status='READY',owner=NULL,deadline=NULL,error=?
      WHERE run=? AND id=?`).run(canonical(task), recovery.owners.length ? "pin_eviction_pending" : null, run, task.id);
    store.db.prepare("DELETE FROM task_waits WHERE run=? AND task=?").run(run, task.id);
    store.db.prepare(`INSERT INTO shared_pin_rebind VALUES(?,?,?,?,?,?,?,?,0)
      ON CONFLICT(run,task) DO UPDATE SET revision=excluded.revision,prior_state=excluded.prior_state,
      prior_fence=excluded.prior_fence,task_hash=excluded.task_hash,delta=excluded.delta,receipt=excluded.receipt,applied=0`)
      .run(run, task.id, revision, recovery.state, recovery.fence, digest(task), recovery.delta, recovery.receipt);
    store.event("swarm.pin.rebound", { revision, priorFence: recovery.fence, delta: recovery.delta,
      witness: recovery.receipt, owners: recovery.owners }, run, task.id);
  }
  const tasks = store.db.prepare("SELECT spec FROM tasks WHERE run=?").all(run).map(row => JSON.parse(row.spec) as Task);
  validateTasks(store.contract(), tasks);
  compilePlan(tasks, store.recipe(active.recipe), store.contract().limits.contextBytes);
  if (owners.length) registerTaskGoals(store, run, owners.map(entry => entry.task), null, undefined, now);
}
