/** Resource-typed shadow DAG: reserve the primary, spend only spare capacity.
 *
 * Gap: `compilePlan` orders nodes by critical path and `allocateContext`
 * divides bytes, but nothing named physical resources. There was no record of
 * what a node predicted it would use, no way to say "this evaluation fixture
 * may run only on capacity the primary job does not need", and no recorded
 * reason when that fixture was stopped. The plan asks for four separate
 * behaviours that were conflated:
 *
 *   1. every dependency-ready evaluation fixture or ablation records its
 *      predicted CPU/memory/IO/accelerator/model use before it starts;
 *   2. it runs only on capacity left after the primary job's reservation, in
 *      an isolated worktree, so the primary is never slowed;
 *   3. it is preempted when the primary needs that capacity back;
 *   4. it is discarded when the premise it was admitted against changed;
 *   5. with nothing eligible, the planner subscribes to the next event and
 *      waits instead of polling.
 *
 * All five are recorded in the durable store, because "which decision
 * advanced the frozen objective" needs an auditable answer later.
 *
 * Default OFF and observation-first: `resourcePlanEnabled()` gates call
 * sites, and a planner constructed in the default "observe" mode only reports
 * what it would admit, preempt or discard. Admission is a compute decision,
 * never acceptance, and a shadow never writes into the primary's worktree.
 */
import { invariant } from "../../kernel.ts";
import { RESOURCE_CLASSES, RESOURCE_LIMITS, type ResourceClass, type ResourceLimit, type Task } from "../../types.ts";
import { StateStore } from "./stateStore.ts";

export const RESOURCE_PLAN_SCHEMA = 1;
export const RESOURCE_PLAN_ENV = "FUTURE_CODE_RESOURCE_PLAN";

export function resourcePlanEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[RESOURCE_PLAN_ENV] === "1";
}

/** Everything the planner reasons about. Missing kinds are zero, never
 *  unlimited: an undeclared limit must not silently admit more work. */
export type ResourceUse = Record<ResourceLimit, number>;

export function emptyUse(): ResourceUse {
  return { cpuMs: 0, memoryBytes: 0, ioOps: 0, acceleratorSlots: 0, modelCalls: 0 };
}

/** Normalise a declaration into a full record. A task may omit kinds it does
 *  not consume; it may not declare a negative or fractional amount. */
export function useOf(resources: { [K in ResourceLimit]?: number } | undefined): ResourceUse {
  const use = emptyUse();
  if (resources === undefined) return use;
  for (const kind of RESOURCE_LIMITS) {
    const value = resources[kind];
    if (value === undefined) continue;
    invariant(Number.isSafeInteger(value) && value > 0, `invalid predicted ${kind}`);
    use[kind] = value;
  }
  return use;
}

export function addUse(a: ResourceUse, b: ResourceUse): ResourceUse {
  const total = emptyUse();
  for (const kind of RESOURCE_LIMITS) total[kind] = a[kind] + b[kind];
  return total;
}

export function fits(need: ResourceUse, spare: ResourceUse): boolean {
  return RESOURCE_LIMITS.every(kind => need[kind] <= spare[kind]);
}

/** What remains after committed reservations. Never negative: an overcommit
 *  yields zero spare, which reads as "nothing may be admitted". */
export function spareCapacity(capacity: ResourceUse, committed: ResourceUse): ResourceUse {
  const spare = emptyUse();
  for (const kind of RESOURCE_LIMITS) spare[kind] = Math.max(0, capacity[kind] - committed[kind]);
  return spare;
}

export interface PrimaryReservation {
  schema: 1;
  jobId: string;
  taskId: string;
  class: ResourceClass;
  /** The primary's declared use, reserved before any shadow is considered. */
  use: ResourceUse;
  at: string;
}

export type ShadowStatus = "admitted" | "preempted" | "discarded";

export interface ShadowRecord {
  schema: 1;
  jobId: string;
  shadowId: string;
  taskId: string;
  class: ResourceClass;
  /** Predictions recorded before the shadow started, never overwritten by
   *  measurement afterwards. */
  predicted: ResourceUse;
  /** Digest of the premise (inputs/dependency artifacts) it was admitted on. */
  premiseDigest: string;
  /** Shadows only ever run in an isolated worktree; the marker is recorded so
   *  a reviewer can see the isolation was claimed, not assumed. */
  worktree: string;
  at: string;
  status: ShadowStatus;
  endedAt?: string;
  reason?: string;
}

export interface WaitRecord {
  schema: 1;
  jobId: string;
  sequence: number;
  since: string;
  wakeOn: string[];
}

export type PlannerMode = "observe" | "act";

export interface PlannerOptions {
  capacity: { [K in ResourceLimit]?: number };
  mode?: PlannerMode;
}

export type ShadowAction = "admit" | "none" | "preempt" | "discard" | "wait";

export interface ShadowDecision {
  action: ShadowAction;
  /** In observe mode a decision is a recommendation, so `blocked` names the
   *  gate that stopped it from taking effect. */
  blocked?: "observation-mode" | "dependency" | "capacity" | "accelerator-exclusive" | "premise" | "no-primary";
  /** Predicted use of the candidate, recorded whether or not it is admitted. */
  predicted: ResourceUse;
  spare: ResourceUse;
  reason: string;
}

/** Durable shadow-DAG planner for one job at a time.
 *
 * Ordering is fixed and cheap: the primary reservation is written first and
 * is never preempted by a shadow; shadows take spare capacity only; and a
 * shadow whose premise digest changed is discarded before any capacity
 * question is asked. Every transition is an append to the StateStore, so a
 * restarted planner sees the same reservations and the same reasons. */
export class ShadowPlanner {
  private readonly store: StateStore;
  private readonly capacity: ResourceUse;
  private readonly mode: PlannerMode;

  constructor(directory: string, options: PlannerOptions) {
    invariant(options !== null && typeof options === "object", "missing planner options");
    invariant(options.capacity !== undefined && options.capacity !== null && typeof options.capacity === "object",
      "missing planner capacity");
    this.store = new StateStore(directory, "resource-plan");
    this.capacity = useOf(options.capacity);
    this.mode = options.mode ?? "observe";
    invariant(this.mode === "observe" || this.mode === "act", "invalid planner mode");
  }

  /** Reserve the primary job's resources. Idempotent for the same job and
   *  task; a different primary for the same job is a new reservation, which
   *  is exactly a new attempt. */
  reservePrimary(jobId: string, task: Task, at: string): PrimaryReservation {
    invariant(Number.isSafeInteger(Date.parse(at)), "invalid reservation time");
    invariant(task.resources !== undefined, "primary task must declare resources");
    const record: PrimaryReservation = {
      schema: 1, jobId, taskId: task.id, class: task.resources.class,
      use: useOf(task.resources), at,
    };
    this.store.put(`primary.${jobId}`, record);
    return record;
  }

  primary(jobId: string): PrimaryReservation | undefined {
    return this.store.get(`primary.${jobId}`) as PrimaryReservation | undefined;
  }

  shadows(jobId: string): ShadowRecord[] {
    return this.store.prefix(`shadow.${jobId}.`)
      .map(record => record.value as ShadowRecord)
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.shadowId < b.shadowId ? -1 : 1));
  }

  activeShadows(jobId: string): ShadowRecord[] {
    return this.shadows(jobId).filter(s => s.status === "admitted");
  }

  /** Capacity left for shadows right now: declared capacity minus the
   *  primary's reservation minus every admitted shadow. */
  spare(jobId: string): ResourceUse {
    const primary = this.primary(jobId);
    let committed = primary === undefined ? emptyUse() : primary.use;
    for (const shadow of this.activeShadows(jobId)) committed = addUse(committed, shadow.predicted);
    return spareCapacity(this.capacity, committed);
  }

  /** Consider a dependency-ready fixture or ablation against spare capacity.
   *  "none" with `blocked` explains every refusal; the caller records the
   *  candidate's premise so a later reconcile can discard it. */
  admit(jobId: string, task: Task, options: {
    at: string;
    dependencyReady: boolean;
    premiseDigest: string;
    worktree: string;
  }): ShadowDecision {
    const predicted = useOf(task.resources);
    const spare = this.spare(jobId);
    const deny = (blocked: NonNullable<ShadowDecision["blocked"]>, reason: string): ShadowDecision =>
      ({ action: "none", blocked, predicted, spare, reason });
    const primary = this.primary(jobId);
    if (primary === undefined) return deny("no-primary", "reserve the primary job's resources before admitting a shadow");
    if (!options.dependencyReady) return deny("dependency", "shadow is not dependency-ready");
    invariant(typeof options.premiseDigest === "string" && options.premiseDigest.length > 0, "shadow needs a premise digest");
    invariant(typeof options.worktree === "string" && options.worktree.length > 0, "shadow needs an isolated worktree");
    invariant(task.resources !== undefined, "shadow task must declare resources");
    if (task.resources.class === "ACCELERATOR_EXCLUSIVE" &&
        (primary.use.acceleratorSlots > 0 || this.activeShadows(jobId).some(s => s.predicted.acceleratorSlots > 0))) {
      return deny("accelerator-exclusive", "an exclusive accelerator shadow cannot share reserved accelerator slots");
    }
    if (!fits(predicted, spare)) {
      return deny("capacity", "predicted use exceeds spare capacity");
    }
    if (this.mode === "observe") {
      return { action: "none", blocked: "observation-mode", predicted, spare, reason: "would admit on spare capacity" };
    }
    const record: ShadowRecord = {
      schema: 1, jobId, shadowId: task.id, taskId: task.id, class: task.resources.class,
      predicted, premiseDigest: options.premiseDigest, worktree: options.worktree,
      at: options.at, status: "admitted",
    };
    this.store.put(`shadow.${jobId}.${task.id}`, record);
    return { action: "admit", predicted, spare, reason: "admitted on spare capacity in an isolated worktree" };
  }

  /** Give capacity back to the primary. Preempts admitted shadows newest
   *  first — the most recently admitted has had the least time to produce
   *  evidence — until the primary's need fits in what is left. In observe
   *  mode it reports the same list without changing any record. */
  preempt(jobId: string, options: { at: string; need?: { [K in ResourceLimit]?: number } }): {
    action: ShadowAction;
    blocked?: "observation-mode";
    preempted: string[];
    freed: ResourceUse;
    reason: string;
  } {
    const need = options.need === undefined ? emptyUse() : useOf(options.need);
    const active = this.activeShadows(jobId).slice().reverse();
    const chosen: ShadowRecord[] = [];
    const remaining = active.slice();
    // What the primary can hold is capacity minus *other* work; its own
    // reservation is not competition for itself, so it is left out here.
    const shadowsCommit = () => remaining.reduce((sum, s) => addUse(sum, s.predicted), emptyUse());
    while (!fits(need, spareCapacity(this.capacity, shadowsCommit())) && remaining.length > 0) {
      chosen.push(remaining.shift()!);
    }
    let freed = emptyUse();
    for (const shadow of chosen) freed = addUse(freed, shadow.predicted);
    if (chosen.length === 0) {
      return { action: "none", preempted: [], freed, reason: "primary already fits; nothing to preempt" };
    }
    if (this.mode === "observe") {
      return {
        action: "none", blocked: "observation-mode", preempted: chosen.map(s => s.shadowId),
        freed, reason: "would preempt shadows to restore primary capacity",
      };
    }
    for (const shadow of chosen) {
      this.store.put(`shadow.${jobId}.${shadow.shadowId}`, {
        ...shadow, status: "preempted", endedAt: options.at, reason: "primary reclaimed capacity",
      } satisfies ShadowRecord);
    }
    return {
      action: "preempt", preempted: chosen.map(s => s.shadowId), freed,
      reason: "preempted shadows to restore primary capacity",
    };
  }

  /** Discard shadows whose premise changed. Only digests actually observed
   *  now are compared: a missing current digest is unknown, not a change, and
   *  an unknown premise must not silently kill a running shadow. */
  reconcilePremises(jobId: string, current: Record<string, string>, at: string): {
    action: ShadowAction;
    blocked?: "observation-mode";
    discarded: string[];
    reason: string;
  } {
    const changed = this.activeShadows(jobId).filter(s =>
      current[s.shadowId] !== undefined && current[s.shadowId] !== s.premiseDigest);
    if (changed.length === 0) return { action: "none", discarded: [], reason: "every premise is unchanged" };
    if (this.mode === "observe") {
      return {
        action: "none", blocked: "observation-mode", discarded: changed.map(s => s.shadowId),
        reason: "would discard shadows whose premise changed",
      };
    }
    for (const shadow of changed) {
      this.store.put(`shadow.${jobId}.${shadow.shadowId}`, {
        ...shadow, status: "discarded", endedAt: at, reason: "premise digest changed",
      } satisfies ShadowRecord);
    }
    return { action: "discard", discarded: changed.map(s => s.shadowId), reason: "discarded shadows whose premise changed" };
  }

  /** No eligible work: persist a subscription and let the system wait. The
   *  sequence increases so a replay can tell a new wait from a stale one. */
  wait(jobId: string, at: string): WaitRecord {
    invariant(Number.isSafeInteger(Date.parse(at)), "invalid wait time");
    const previous = this.store.get(`wait.${jobId}`) as WaitRecord | undefined;
    const record: WaitRecord = {
      schema: 1, jobId,
      sequence: previous === undefined ? 1 : previous.sequence + 1,
      since: at,
      wakeOn: ["dependency.ready", "capacity.freed", "premise.changed", "primary.progress"],
    };
    this.store.put(`wait.${jobId}`, record);
    return record;
  }

  waits(jobId: string): WaitRecord | undefined {
    return this.store.get(`wait.${jobId}`) as WaitRecord | undefined;
  }
}

/** Declared class must be one the ladder knows; used by callers that build
 *  tasks from external config rather than through `validateTasks`. */
export function assertResourceClass(value: string): asserts value is ResourceClass {
  invariant(RESOURCE_CLASSES.includes(value as ResourceClass), "invalid resource class");
}
