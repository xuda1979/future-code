/** File patterns in the structural floor also cover additions on the fork. */
const rootPins = new Set(["package.json", "bun.lock", "bunfig.toml", ".rgignore", ".gitignore",
  "build.sh", "future-code.sh"]);

export function structuralPin(path: string): boolean {
  if (path.split("/").at(-1) === "conftest.py") return true;
  return !path.includes("/") && (rootPins.has(path) || /^tsconfig[^/]*\.json$/.test(path));
}

import { digest, invariant } from "../kernel.ts";
import type { Store } from "../store.ts";
import type { Capsule, Json, Task } from "../types.ts";
import { ForkSourceGraph, type GitRead } from "./sourceGraph.ts";

const contains = (scope: string, path: string) => scope === "" || path === scope || path.startsWith(scope + "/");
export interface PinFloor {
  schema: 1;
  tree: string;
  pins: { path: string; blob: string | null; consumers: { task: string; from: string }[] }[];
  serial: [string, string][];
}

export async function discoverPinFloor(git: GitRead, tree: string, tasks: Task[], policy: {
  paths: string[]; includeRoots?: string[];
}): Promise<PinFloor> {
  const graph = await ForkSourceGraph.open(git, tree, policy.includeRoots);
  const fixed = [...graph.inventory.keys()].filter(path => structuralPin(path) ||
    /\/(package\.json|tsconfig[^/]*\.json|bunfig\.toml|\.rgignore)$/.test(path) &&
    tasks.some(task => [...task.writeScope, ...(task.readScope ?? [])].some(scope =>
      contains(scope, path) || contains(path.slice(0, path.lastIndexOf("/")), scope))));
  const sources = new Map<string, Map<string, string>>();
  const taskGraphs = [];
  // The graph's bounded blob cache is shared between siblings.
  for (const task of tasks) {
    const result = await graph.scope(task);
    taskGraphs.push(result);
    for (const edge of result.edges) {
      const consumers = sources.get(edge.to) ?? new Map<string, string>();
      if (!consumers.has(task.id)) consumers.set(task.id, edge.from);
      sources.set(edge.to, consumers);
    }
  }
  const paths = new Set([...fixed, ...policy.paths,
    ...[...sources.entries()].filter(([, readers]) => readers.size > 1).map(([path]) => path)]);
  const pins = [...paths].sort().map(path => ({ path, blob: graph.inventory.get(path)?.oid ?? null,
    consumers: [...(sources.get(path) ?? [])].sort(([a], [b]) => a.localeCompare(b))
      .map(([task, from]) => ({ task, from })) }));
  const serial = new Map<string, [string, string]>();
  const tasksById = new Map(tasks.map(task => [task.id, task]));
  for (const result of taskGraphs) {
    const owner = tasksById.get(result.task)!;
    if (!owner.writeScope.length) continue;
    for (const other of tasks) {
      if (owner.id === other.id || !other.writeScope.length) continue;
      if (!result.gaps.some(gap => gap.roots.some(root =>
        other.writeScope.some(scope => contains(root, scope) || contains(scope, root))))) continue;
      const pair = [owner.id, other.id].sort() as [string, string];
      serial.set(JSON.stringify(pair), pair);
    }
  }
  return { schema: 1, tree, pins, serial: [...serial.values()].sort(([a, b], [x, y]) => a.localeCompare(x) || b.localeCompare(y)) };
}

export function installPinTables(store: Store): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS shared_pin_floors(
      run TEXT NOT NULL, family TEXT NOT NULL, version INTEGER NOT NULL, receipt TEXT NOT NULL,
      PRIMARY KEY(run,family,version));
    CREATE TABLE IF NOT EXISTS shared_pin_paths(
      run TEXT NOT NULL, path TEXT NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY(run,path));
    CREATE TABLE IF NOT EXISTS shared_pin_owners(
      run TEXT NOT NULL, revision INTEGER NOT NULL, path TEXT NOT NULL, owner TEXT NOT NULL,
      receipt TEXT NOT NULL, evidence TEXT, PRIMARY KEY(run,revision,path), UNIQUE(run,owner));
    CREATE TABLE IF NOT EXISTS shared_pin_rebind(
      run TEXT NOT NULL, task TEXT NOT NULL, revision INTEGER NOT NULL, prior_state TEXT,
      prior_fence INTEGER NOT NULL, task_hash TEXT NOT NULL, delta TEXT NOT NULL, receipt TEXT NOT NULL, applied INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(run,task));
    CREATE TABLE IF NOT EXISTS shared_pin_serial(
      run TEXT NOT NULL, first TEXT NOT NULL, second TEXT NOT NULL, PRIMARY KEY(run,first,second));
  `);
}

/** Called in the transaction that admits or revises the task graph. */
export function recordPinFloor(store: Store, run: string, family: string, version: number, floor: PinFloor): string {
  const receipt = store.artifact(floor as unknown as Json);
  const inserted = store.db.prepare("INSERT OR IGNORE INTO shared_pin_floors VALUES(?,?,?,?)").run(run, family, version, receipt);
  if (!inserted.changes) {
    const old = store.db.prepare("SELECT receipt FROM shared_pin_floors WHERE run=? AND family=? AND version=?").get(run, family, version);
    invariant(old?.receipt === receipt, "shared pin floor replay drift");
    return receipt;
  }
  const pin = store.db.prepare("INSERT OR IGNORE INTO shared_pin_paths VALUES(?,?,?)");
  for (const item of floor.pins) pin.run(run, item.path, receipt);
  const serial = store.db.prepare("INSERT OR IGNORE INTO shared_pin_serial VALUES(?,?,?)");
  for (const [a, b] of floor.serial) serial.run(run, a, b);
  store.event("swarm.pins.discovered", { family, graphVersion: version, receipt, pins: floor.pins.length,
    serializedPairs: floor.serial.length, tree: floor.tree }, run);
  return receipt;
}

export function discoveredPin(store: Store, c: Capsule, path: string): boolean {
  return !!store.db.prepare("SELECT 1 FROM shared_pin_paths WHERE run=? AND path=?").get(c.runId, path);
}

export function pinOwner(store: Store, run: string, task: string): string | undefined {
  return store.db.prepare("SELECT path FROM shared_pin_owners WHERE run=? AND owner=?").get(run, task)?.path;
}

export function knownPinOwners(store: Store, run: string): Map<string, string> {
  return new Map(store.db.prepare("SELECT owner,path FROM shared_pin_owners WHERE run=?").all(run)
    .map(row => [row.owner, row.path]));
}
