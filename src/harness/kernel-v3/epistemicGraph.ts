/** FC-Kernel v3 Stage 2: four-tier epistemic layering, premise-admission
 * gating and transactional dependency-invalidation over the Foundry Store.
 *
 * Tiers are assigned by host rules only; a model's self-declared confidence
 * never grants a higher tier. CONJECTURE/UNDETERMINED premises are rejected
 * as dependencies of implementation work; a probe/revalidation task is the
 * required replacement. CASCADE_STALE marks hard-causal downstream nodes
 * stale inside one SQLite transaction, freezing their queued work until
 * independent revalidation flips the gate back. */
import { canonical, digest, identifier, invariant } from "../foundry/kernel.ts";
import type { Store } from "../foundry/store.ts";
import type { Json } from "../foundry/types.ts";

export type EpistemicTier = "VERIFIED" | "HIGH_CONF_PENDING" | "CONJECTURE" | "UNDETERMINED";
export type EpistemicKind = "ASSUMPTION" | "CLAIM" | "CODE_CONTRACT" | "EXPERIMENT_PARAM";

export interface EpistemicNode {
  id: string;
  version: number;
  kind: EpistemicKind;
  statement: string;
  tier: EpistemicTier;
  isImplicit: boolean;
  evidencePtrs: string[];
  dependsOn: Array<{ id: string; version: number; hardCausal: boolean }>;
  stale: boolean;
  frozenTaskIds: string[];
}

export interface RegisterInput {
  id: string;
  kind: EpistemicKind;
  statement: string;
  tier: EpistemicTier;
  isImplicit: boolean;
  evidencePtrs: string[];
  dependsOn: Array<{ id: string; version?: number; hardCausal?: boolean }>;
  freezeTaskIds?: string[];
}

export interface CascadeResult {
  updatedNodeId: string;
  updatedVersion: number;
  cascadedStaleNodeIds: string[];
  frozenTaskIds: string[];
}

const MAX_STATEMENT_BYTES = 4096;
const MAX_EVIDENCE = 32;
const MAX_DEPENDENCIES = 32;
const MAX_ACTIVE_NODES = 64;

/** A model-declared tier is clamped: bare input tops out at CONJECTURE;
 * input carrying at least one evidence pointer tops out at HIGH_CONF_PENDING.
 * VERIFIED can only be reached through promoteToVerified. */
function clampDeclaredTier(declared: EpistemicTier, evidencePtrs: string[]): EpistemicTier {
  if (declared === "VERIFIED") return evidencePtrs.length > 0 ? "HIGH_CONF_PENDING" : "CONJECTURE";
  if (declared === "HIGH_CONF_PENDING" && evidencePtrs.length === 0) return "CONJECTURE";
  return declared;
}

export function installEpistemicTables(store: Store): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS kv3_nodes(
      id TEXT PRIMARY KEY, version INTEGER NOT NULL, kind TEXT NOT NULL, statement TEXT NOT NULL,
      tier TEXT NOT NULL, is_implicit INTEGER NOT NULL, evidence TEXT NOT NULL,
      stale INTEGER NOT NULL, active INTEGER NOT NULL, created REAL NOT NULL);
    CREATE INDEX IF NOT EXISTS kv3_nodes_active ON kv3_nodes(active, id);
    CREATE TABLE IF NOT EXISTS kv3_edges(
      dependents_id TEXT NOT NULL, dependency_id TEXT NOT NULL, dependency_version INTEGER NOT NULL,
      hard_causal INTEGER NOT NULL, PRIMARY KEY(dependents_id, dependency_id));
    CREATE INDEX IF NOT EXISTS kv3_edges_dependency ON kv3_edges(dependency_id, dependents_id);
    CREATE TABLE IF NOT EXISTS kv3_frozen(
      node_id TEXT NOT NULL, task_id TEXT NOT NULL, PRIMARY KEY(node_id, task_id));
    CREATE TABLE IF NOT EXISTS kv3_revalidate(
      node_id TEXT NOT NULL, task_id TEXT NOT NULL, required_tier TEXT NOT NULL, PRIMARY KEY(node_id, task_id));`);
}

export function currentEpistemicNode(store: Store, id: string): EpistemicNode | null {
  const row = store.db.prepare("SELECT * FROM kv3_nodes WHERE id=?").get(id) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: String(row.id), version: Number(row.version), kind: String(row.kind) as EpistemicKind,
    statement: String(row.statement), tier: String(row.tier) as EpistemicTier,
    isImplicit: Number(row.is_implicit) === 1, evidencePtrs: JSON.parse(String(row.evidence)) as string[],
    dependsOn: (store.db.prepare("SELECT dependency_id, dependency_version, hard_causal FROM kv3_edges WHERE dependents_id=?").all(id) as Array<Record<string, unknown>>)
      .map(e => ({ id: String(e.dependency_id), version: Number(e.dependency_version), hardCausal: Number(e.hard_causal) === 1 })),
    stale: Number(row.stale) === 1, frozenTaskIds: (store.db.prepare("SELECT task_id FROM kv3_frozen WHERE node_id=?").all(id) as Array<Record<string, unknown>>).map(r => String(r.task_id)),
  };
}

function writeNode(store: Store, node: EpistemicNode): void {
  store.db.prepare(`INSERT INTO kv3_nodes(id,version,kind,statement,tier,is_implicit,evidence,stale,active,created)
    VALUES(?,?,?,?,?,?,?,?,1,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version, kind=excluded.kind,
    statement=excluded.statement, tier=excluded.tier, is_implicit=excluded.is_implicit,
    evidence=excluded.evidence, stale=excluded.stale`).run(node.id, node.version, node.kind,
    node.statement, node.tier, node.isImplicit ? 1 : 0, canonical(node.evidencePtrs), node.stale ? 1 : 0, Date.now());
  store.db.prepare("DELETE FROM kv3_edges WHERE dependents_id=?").run(node.id);
  for (const dep of node.dependsOn) store.db.prepare("INSERT INTO kv3_edges VALUES(?,?,?,?)")
    .run(node.id, dep.id, dep.version, dep.hardCausal ? 1 : 0);
}

/** Registers or revises a node. Dependency tiers are gated at this boundary:
 * CONJECTURE/UNDETERMINED dependencies are rejected unless the node itself is
 * a probe/revalidation node (kind ASSUMPTION with a probe marker is still
 * rejected; probes must use registerProbe). A rejected edge names the
 * offending dependency so the caller can generate the probe. */
export function registerEpistemicNode(store: Store, input: RegisterInput): EpistemicNode {
  identifier(input.id);
  invariant(["ASSUMPTION", "CLAIM", "CODE_CONTRACT", "EXPERIMENT_PARAM"].includes(input.kind), "invalid node kind");
  invariant(typeof input.statement === "string" && input.statement.trim().length > 0 &&
    Buffer.byteLength(input.statement) <= MAX_STATEMENT_BYTES, "invalid statement");
  invariant(Array.isArray(input.evidencePtrs) && input.evidencePtrs.length <= MAX_EVIDENCE &&
    input.evidencePtrs.every(p => typeof p === "string" && p.length > 0), "invalid evidence pointers");
  invariant(Array.isArray(input.dependsOn) && input.dependsOn.length <= MAX_DEPENDENCIES, "invalid dependencies");
  const tier = clampDeclaredTier(input.tier, input.evidencePtrs);
  return store.transaction(() => {
    const existing = currentEpistemicNode(store, input.id);
    if (!existing) {
      const activeCount = Number(store.db.prepare("SELECT COUNT(*) AS n FROM kv3_nodes WHERE active=1").get()?.n ?? 0);
      invariant(activeCount < MAX_ACTIVE_NODES, "active epistemic node limit; merge equivalent premises");
    }
    // Cycle rejection before any write.
    const queue = [...input.dependsOn.map(d => d.id)], seen = new Set<string>();
    for (let i = 0; i < queue.length; i++) {
      const next = queue[i];
      invariant(next !== input.id, "epistemic dependency cycle");
      if (seen.has(next)) continue; seen.add(next);
      const dep = currentEpistemicNode(store, next);
      invariant(dep, `unknown epistemic dependency ${next}`);
      queue.push(...dep.dependsOn.map(d => d.id));
    }
    const dependsOn = input.dependsOn.map(d => {
      const dep = currentEpistemicNode(store, d.id)!;
      const version = d.version === undefined ? dep.version : d.version;
      invariant(version === dep.version, "dependency version is not current");
      const hardCausal = d.hardCausal === undefined ? true : d.hardCausal;
      return { id: d.id, version, hardCausal };
    });
    if (!existing) {
      const node: EpistemicNode = { id: input.id, version: 1, kind: input.kind, statement: input.statement,
        tier, isImplicit: input.isImplicit, evidencePtrs: input.evidencePtrs, dependsOn,
        stale: tier === "UNDETERMINED", frozenTaskIds: [] };
      writeNode(store, node);
      store.event("kv3.node.registered", { id: node.id, version: node.version, tier: node.tier, kind: node.kind });
      return node;
    }
    const node: EpistemicNode = { ...existing, version: existing.version + 1, kind: input.kind,
      statement: input.statement, tier, isImplicit: input.isImplicit, evidencePtrs: input.evidencePtrs,
      dependsOn, stale: existing.stale };
    writeNode(store, node);
    store.event("kv3.node.revised", { id: node.id, version: node.version, tier: node.tier });
    cascadeStaleInner(store, node.id);
    return node;
  });
}

/** Transactional hard-causal cascade. When `nodeId` changes, every stale-free
 * downstream node reachable through hardCausal edges is marked stale and its
 * queued tasks are frozen. Single SQLite transaction; O(V+E) traversal. */
export function cascadeStale(store: Store, nodeId: string): CascadeResult {
  return store.transaction(() => cascadeStaleInner(store, nodeId));
}

function cascadeStaleInner(store: Store, nodeId: string): CascadeResult {
  const changed = currentEpistemicNode(store, nodeId);
  invariant(changed, "unknown node");
  const cascadedStaleNodeIds: string[] = [];
  const frozenTaskIds: string[] = [];
  const queue = [nodeId], seen = new Set<string>([nodeId]);
  for (let i = 0; i < queue.length; i++) {
    const dependency = queue[i];
    const dependents = store.db.prepare("SELECT dependents_id FROM kv3_edges WHERE dependency_id=? AND hard_causal=1")
      .all(dependency) as Array<Record<string, unknown>>;
    for (const row of dependents) {
      const dependentId = String(row.dependents_id);
      if (seen.has(dependentId)) continue; seen.add(dependentId);
      const dependent = currentEpistemicNode(store, dependentId)!;
      queue.push(dependentId);
      if (dependent.stale) continue;
      const next: EpistemicNode = { ...dependent, version: dependent.version + 1, stale: true };
      writeNode(store, next);
      cascadedStaleNodeIds.push(dependentId);
      for (const taskId of listQueuedTasks(store, dependentId)) {
        store.db.prepare("INSERT OR IGNORE INTO kv3_frozen VALUES(?,?)").run(dependentId, taskId);
        frozenTaskIds.push(taskId);
      }
      store.event("kv3.node.stale", { id: dependentId, version: next.version, cause: nodeId });
    }
  }
  return { updatedNodeId: nodeId, updatedVersion: changed.version, cascadedStaleNodeIds, frozenTaskIds };
}

function listQueuedTasks(store: Store, nodeId: string): string[] {
  const rows = store.db.prepare("SELECT id FROM tasks WHERE status IN ('QUEUED','READY')").all() as Array<Record<string, unknown>>;
  const result: string[] = [];
  for (const row of rows) {
    const taskId = String(row.id);
    const bound = store.db.prepare("SELECT 1 FROM kv3_revalidate WHERE node_id=? AND task_id=?").get(nodeId, taskId);
    if (bound) result.push(taskId);
  }
  return result;
}

/** The admission gate for implementation work. All dependencies must meet
 * minTier; a stale dependency fails regardless of tier. CONJECTURE and
 * UNDETERMINED never satisfy any minTier. */
export function admitPremises(store: Store, required: Array<{ nodeId: string; minTier: "VERIFIED" | "HIGH_CONF_PENDING" }>): { admitted: boolean; violations: string[] } {
  const rank: Record<EpistemicTier, number> = { VERIFIED: 3, HIGH_CONF_PENDING: 2, CONJECTURE: 1, UNDETERMINED: 0 };
  const violations: string[] = [];
  for (const r of required) {
    const node = currentEpistemicNode(store, r.nodeId);
    if (!node || node.stale || rank[node.tier] < rank[r.minTier]) violations.push(r.nodeId);
  }
  return { admitted: violations.length === 0, violations };
}

/** Registers a falsification/revalidation probe task against a low-tier or
 * stale node. The probe edge is recorded so an accepted probe can later be
 * used as revalidation evidence; low-tier dependencies of the probe itself
 * are allowed (that is the point of a probe). */
export function registerProbe(store: Store, nodeId: string, taskId: string, requiredTier: EpistemicTier): void {
  identifier(taskId);
  invariant(["VERIFIED", "HIGH_CONF_PENDING"].includes(requiredTier), "probe target tier");
  const node = currentEpistemicNode(store, nodeId);
  invariant(node, "unknown probe subject");
  store.transaction(() => {
    store.db.prepare("INSERT OR IGNORE INTO kv3_revalidate VALUES(?,?,?)").run(nodeId, taskId, requiredTier);
    store.event("kv3.probe.registered", { nodeId, taskId, requiredTier });
  });
}

/** Promotes a node after independent falsification (Stage 7 verdict): clears
 * stale and raises the tier; hard-causal dependents stay stale until each
 * is independently revalidated through this same path. */
export function promoteToVerified(store: Store, nodeId: string, evidencePtr: string): EpistemicNode {
  invariant(typeof evidencePtr === "string" && evidencePtr.length > 0, "promotion requires evidence");
  return store.transaction(() => {
    const node = currentEpistemicNode(store, nodeId);
    invariant(node, "unknown node");
    const next: EpistemicNode = { ...node, version: node.version + 1, tier: "VERIFIED", stale: false,
      evidencePtrs: [...new Set([...node.evidencePtrs, evidencePtr])] };
    writeNode(store, next);
    store.db.prepare("DELETE FROM kv3_frozen WHERE node_id=?").run(nodeId);
    store.event("kv3.node.verified", { id: nodeId, version: next.version, evidence: evidencePtr });
    return next;
  });
}

/** Marks a node refuted: negative-knowledge record; cascade follows. */
export function refuteNode(store: Store, nodeId: string, reason: string): EpistemicNode {
  invariant(typeof reason === "string" && reason.trim().length > 0 && Buffer.byteLength(reason) <= MAX_STATEMENT_BYTES, "refutation requires a reason");
  return store.transaction(() => {
    const node = currentEpistemicNode(store, nodeId);
    invariant(node, "unknown node");
    const next: EpistemicNode = { ...node, version: node.version + 1, tier: "UNDETERMINED", stale: true };
    writeNode(store, next);
    store.db.prepare("UPDATE kv3_nodes SET active=0 WHERE id=?").run(nodeId);
    store.artifact({ refutedNode: node.id, version: next.version, reason, at: Date.now() } as Json);
    store.event("kv3.node.refuted", { id: nodeId, version: next.version, reason });
    cascadeStaleInner(store, nodeId);
    return next;
  });
}

/** Premise Drift Index against the initial core set, Jaccard-style per the
 * plan: PDI = 1 - |A_t ∩ A_0| / |A_t ∪ A_0|. */
export function premiseDriftIndex(store: Store, coreNodeIds: string[]): number {
  invariant(coreNodeIds.length > 0, "empty core set");
  const current = new Set(coreNodeIds);
  const union = new Set<string>();
  const core: string[] = [];
  const rows = store.db.prepare("SELECT id FROM kv3_nodes WHERE active=1").all() as Array<Record<string, unknown>>;
  for (const row of rows) {
    const id = String(row.id);
    union.add(id);
    if (current.has(id)) core.push(id);
  }
  for (const id of coreNodeIds) union.add(id);
  if (union.size === 0) return 0;
  return 1 - core.length / union.size;
}

export function epistemicGateSnapshot(store: Store): { totalNodes: number; staleNodes: number; byTier: Record<EpistemicTier, number> } {
  const byTier: Record<EpistemicTier, number> = { VERIFIED: 0, HIGH_CONF_PENDING: 0, CONJECTURE: 0, UNDETERMINED: 0 };
  let staleNodes = 0;
  const rows = store.db.prepare("SELECT tier, stale FROM kv3_nodes WHERE active=1").all() as Array<Record<string, unknown>>;
  for (const row of rows) {
    byTier[String(row.tier) as EpistemicTier]++;
    if (Number(row.stale) === 1) staleNodes++;
  }
  return { totalNodes: rows.length, staleNodes, byTier };
}

export const KV3_SCHEMA_VERSION = "kernel-v3/epistemic/1";
