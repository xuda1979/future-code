import { digest, invariant } from "../../foundry/kernel.ts";
import type { Store } from "../../foundry/store.ts";
import type { Capsule, Task } from "../../foundry/types.ts";
import type { ThreadState } from "../../foundry/swarm/session.ts";

const EMPTY_PATCH = digest("");
export function crystalInput(binding: string, s: Pick<ThreadState, "patchHash" | "feedbackHash" | "lastJobReceipt" | "lastSpawnReceipt">) {
  return digest([binding, s.patchHash ?? EMPTY_PATCH, s.feedbackHash, s.lastJobReceipt ?? null, s.lastSpawnReceipt ?? null]);
}

export interface CheckObservation {
  input: string;
  code: number | null;
  receipt: string;
  ms: number;
  fence: number;
}

export interface ScopeGrant {
  id: string;
  path: string;
  dependency: string;
  input: string;
  fence: number;
  throughTurn: number;
}

export interface CrystalState {
  schema: 1;
  binding: string;
  mark: "OPEN" | "CHECKED" | "STALE";
  grant: ScopeGrant | null;
  check: CheckObservation | null;
  autoInput: string | null;
  stableFailureInput: string | null;
  usedExpansions: string[];
  autoChecks: number;
  checks: number;
  failures: number;
  unknownChecks: number;
  invalidations: number;
  rework: number;
  verificationUnknown: number;
}

export function crystalBinding(c: Capsule): string {
  return digest({ root: c.contractHash, task: c.task,
    dependencies: c.dependencies.map(d => [d.taskId, d.artifactHash]) });
}

export function restoreCrystalState(c: Capsule, saved?: CrystalState): CrystalState {
  const binding = crystalBinding(c);
  if (saved) {
    invariant(saved.schema === 1 && saved.binding === binding, "crystallization contract binding drift");
    return saved;
  }
  return { schema: 1, binding, mark: "OPEN", grant: null, check: null, autoInput: null, stableFailureInput: null,
    usedExpansions: [], autoChecks: 0, checks: 0, failures: 0, unknownChecks: 0, invalidations: 0, rework: 0,
    verificationUnknown: 0 };
}

/** Keyed projection of the authoritative DAG. No second task graph or
 * acceptance ledger. The adjacency row is the set of nonzero A[i,j]. */
export function readCrystalNode(store: Store, run: string, task: string) {
  const row = store.db.prepare("SELECT spec,status,fence,artifact,evidence FROM tasks WHERE run=? AND id=?").get(run, task);
  if (!row) return null;
  const spec = JSON.parse(row.spec) as Task;
  const edge = store.db.prepare("SELECT parent,depth FROM spawn_edges WHERE run=? AND child=?").get(run, task);
  const journal = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_threads'").get();
  const thread = journal ? store.db.prepare("SELECT state FROM agent_threads WHERE run=? AND task=?").get(run, task) : undefined;
  const session = thread ? store.readArtifact(thread.state) as unknown as ThreadState : undefined;
  const state = session?.crystallization;
  const input = state && session ? crystalInput(state.binding, session) : null;
  const activeGrant = state?.grant && session && row.status === "RUNNING" && state.grant.fence === row.fence &&
    state.grant.input === input && session.turns <= state.grant.throughTurn ? state.grant : null;
  const mark = state?.mark === "CHECKED" && state.check?.input !== input ? "OPEN" : state?.mark ?? "OPEN";
  return { task, parent: edge?.parent ?? null, depth: edge?.depth ?? 0, dependencies: spec.dependencies,
    contract: spec, fence: row.fence, status: row.status,
    mark: row.status === "PASS" && row.evidence ? "FROZEN" : mark, activeGrant,
    artifact: row.artifact, evidence: row.evidence, state: state ?? null };
}
