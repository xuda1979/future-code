import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RESOURCE_PLAN_ENV, resourcePlanEnabled, emptyUse, useOf, addUse, fits, spareCapacity,
  ShadowPlanner, assertResourceClass,
} from "../../src/harness/foundry/swarm/durable/resourcePlan.ts";
import { RESOURCE_CLASSES, type Task } from "../../src/harness/foundry/types.ts";
import { validateTasks } from "../../src/harness/foundry/kernel.ts";
import { contract } from "./fixtures.ts";

const T0 = Date.parse("2026-11-24T10:00:00.000Z");
const at = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

function task(over: Partial<Task> = {}): Task {
  return {
    id: "primary",
    goal: "run the frozen objective",
    acceptance: ["objective advanced"],
    dependencies: [],
    writeScope: ["out/primary"],
    input: {},
    ...over,
  };
}

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "resource-plan-"));
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const capacity = { cpuMs: 10_000, memoryBytes: 8_000, ioOps: 100, acceleratorSlots: 2, modelCalls: 50 };

const primaryTask = task({
  id: "primary",
  resources: { class: "CPU_HEAVY", cpuMs: 6_000, memoryBytes: 4_000, ioOps: 50, modelCalls: 20 },
});

const shadowTask = task({
  id: "ablation-a",
  dependencies: ["primary"],
  writeScope: ["out/ablation-a"],
  resources: { class: "CPU_LIGHT", cpuMs: 2_000, memoryBytes: 2_000, ioOps: 20, modelCalls: 10 },
});

test("the shadow planner is opt-in through the environment", () => {
  assert.equal(resourcePlanEnabled({}), false);
  assert.equal(resourcePlanEnabled({ [RESOURCE_PLAN_ENV]: "1" }), true);
  assert.equal(resourcePlanEnabled({ [RESOURCE_PLAN_ENV]: "true" }), false);
});

test("resource declarations validate on tasks and reject unknown classes and limits", () => {
  validateTasks(contract, [primaryTask, shadowTask]);
  validateTasks(contract, [task()]);
  assert.throws(() => validateTasks(contract, [task({ resources: { class: "GPU" as never } })]), /invalid task resource class/);
  assert.throws(() => validateTasks(contract, [task({ resources: { class: "CPU_LIGHT", cpuMs: 0 } })]), /invalid task cpuMs limit/);
  assert.throws(() => validateTasks(contract, [task({ resources: { class: "CPU_LIGHT", cpuMs: 1.5 } })]), /invalid task cpuMs limit/);
  assert.throws(() => validateTasks(contract, [task({ resources: { class: "CPU_LIGHT", watts: 3 } as never })]), /unexpected task resource field watts/);
  assert.throws(() => validateTasks(contract, [task({ resources: [] as never })]), /invalid task resources/);
  assert.equal(RESOURCE_CLASSES.length, 4);
  assert.throws(() => assertResourceClass("TPU"), /invalid resource class/);
  assert.doesNotThrow(() => assertResourceClass("ACCELERATOR_SHARED"));
});

test("predicted use is normalised: omitted kinds are zero, never unlimited", () => {
  assert.deepEqual(emptyUse(), { cpuMs: 0, memoryBytes: 0, ioOps: 0, acceleratorSlots: 0, modelCalls: 0 });
  assert.deepEqual(useOf({ cpuMs: 5 }), { cpuMs: 5, memoryBytes: 0, ioOps: 0, acceleratorSlots: 0, modelCalls: 0 });
  assert.deepEqual(useOf(undefined), emptyUse());
  assert.throws(() => useOf({ cpuMs: 0 }), /invalid predicted cpuMs/);
  const sum = addUse(useOf({ cpuMs: 5, memoryBytes: 7 }), useOf({ cpuMs: 1 }));
  assert.equal(sum.cpuMs, 6);
  assert.equal(sum.memoryBytes, 7);
  assert.equal(fits(useOf({ cpuMs: 5 }), useOf({ cpuMs: 5 })), true);
  assert.equal(fits(useOf({ cpuMs: 6 }), useOf({ cpuMs: 5 })), false);
  // An overcommit yields zero spare, which reads as "admit nothing".
  assert.deepEqual(spareCapacity(useOf({ cpuMs: 5 }), useOf({ cpuMs: 9 })).cpuMs, 0);
});

test("a shadow cannot be admitted before the primary reservation exists", () => {
  withDir(dir => {
    const planner = new ShadowPlanner(dir, { capacity, mode: "act" });
    const decision = planner.admit("job-1", shadowTask, {
      at: at(0), dependencyReady: true, premiseDigest: "d1", worktree: "wt-ablation-a",
    });
    assert.equal(decision.action, "none");
    assert.equal(decision.blocked, "no-primary");
    assert.equal(planner.activeShadows("job-1").length, 0);
  });
});

test("the primary reservation is recorded first and subtracts from spare capacity", () => {
  withDir(dir => {
    const planner = new ShadowPlanner(dir, { capacity, mode: "act" });
    const primary = planner.reservePrimary("job-1", primaryTask, at(0));
    assert.equal(primary.taskId, "primary");
    assert.equal(primary.class, "CPU_HEAVY");
    assert.equal(primary.use.cpuMs, 6_000);
    assert.deepEqual(planner.spare("job-1"), {
      cpuMs: 4_000, memoryBytes: 4_000, ioOps: 50, acceleratorSlots: 2, modelCalls: 30,
    });
    planner.reservePrimary("job-1", primaryTask, at(1_000));
    assert.deepEqual(planner.spare("job-1").cpuMs, 4_000);
    // Reservations are durable: a fresh planner on the same directory agrees.
    const reopened = new ShadowPlanner(dir, { capacity, mode: "act" });
    assert.equal(reopened.primary("job-1")!.taskId, "primary");
    const other = new ShadowPlanner(dir, { capacity: { cpuMs: 1 }, mode: "act" });
    assert.equal(other.spare("job-1").cpuMs, 0);
  });
});

test("a shadow is refused cleanly when it is not dependency-ready", () => {
  withDir(dir => {
    const planner = new ShadowPlanner(dir, { capacity, mode: "act" });
    planner.reservePrimary("job-1", primaryTask, at(0));
    const decision = planner.admit("job-1", shadowTask, {
      at: at(1_000), dependencyReady: false, premiseDigest: "d1", worktree: "wt-a",
    });
    assert.equal(decision.action, "none");
    assert.equal(decision.blocked, "dependency");
    assert.throws(() => planner.admit("job-1", shadowTask, {
      at: at(1_000), dependencyReady: true, premiseDigest: "", worktree: "wt-a",
    }), /premise digest/);
    assert.throws(() => planner.admit("job-1", shadowTask, {
      at: at(1_000), dependencyReady: true, premiseDigest: "d1", worktree: "",
    }), /isolated worktree/);
  });
});

test("a shadow whose predicted use exceeds spare capacity is refused", () => {
  withDir(dir => {
    const planner = new ShadowPlanner(dir, { capacity, mode: "act" });
    planner.reservePrimary("job-1", primaryTask, at(0));
    const greedy = task({
      id: "greedy",
      resources: { class: "CPU_HEAVY", cpuMs: 8_000, memoryBytes: 1_000 },
    });
    const decision = planner.admit("job-1", greedy, {
      at: at(1_000), dependencyReady: true, premiseDigest: "d1", worktree: "wt-greedy",
    });
    assert.equal(decision.action, "none");
    assert.equal(decision.blocked, "capacity");
    assert.equal(decision.spare.cpuMs, 4_000);
    assert.equal(decision.predicted.cpuMs, 8_000);
    assert.equal(planner.activeShadows("job-1").length, 0);
  });
});

test("observation mode reports what it would admit but changes nothing", () => {
  withDir(dir => {
    const planner = new ShadowPlanner(dir, { capacity });
    planner.reservePrimary("job-1", primaryTask, at(0));
    const decision = planner.admit("job-1", shadowTask, {
      at: at(1_000), dependencyReady: true, premiseDigest: "d1", worktree: "wt-a",
    });
    assert.equal(decision.action, "none");
    assert.equal(decision.blocked, "observation-mode");
    assert.equal(decision.reason, "would admit on spare capacity");
    assert.equal(planner.activeShadows("job-1").length, 0);
    assert.equal(planner.spare("job-1").cpuMs, 4_000);
  });
});

test("an admitted shadow records its prediction, worktree and premise, and consumes spare capacity", () => {
  withDir(dir => {
    const planner = new ShadowPlanner(dir, { capacity, mode: "act" });
    planner.reservePrimary("job-1", primaryTask, at(0));
    const decision = planner.admit("job-1", shadowTask, {
      at: at(1_000), dependencyReady: true, premiseDigest: "premise-v1", worktree: "wt-ablation-a",
    });
    assert.equal(decision.action, "admit");
    const [record] = planner.activeShadows("job-1");
    assert.equal(record.shadowId, "ablation-a");
    assert.equal(record.class, "CPU_LIGHT");
    assert.deepEqual(record.predicted, decision.predicted);
    assert.equal(record.premiseDigest, "premise-v1");
    assert.equal(record.worktree, "wt-ablation-a");
    assert.equal(planner.spare("job-1").cpuMs, 2_000);
    // A second shadow with the same prediction no longer fits what is left.
    const second = task({ id: "ablation-b", resources: { class: "CPU_LIGHT", cpuMs: 2_000 } });
    assert.equal(planner.admit("job-1", second, {
      at: at(2_000), dependencyReady: true, premiseDigest: "p2", worktree: "wt-b",
    }).action, "admit");
    const third = task({ id: "ablation-c", resources: { class: "CPU_LIGHT", cpuMs: 1_000 } });
    assert.equal(planner.admit("job-1", third, {
      at: at(3_000), dependencyReady: true, premiseDigest: "p3", worktree: "wt-c",
    }).blocked, "capacity");
    // Durable across a restart: the same shadows are active.
    const reopened = new ShadowPlanner(dir, { capacity, mode: "act" });
    assert.deepEqual(reopened.activeShadows("job-1").map(s => s.shadowId), ["ablation-a", "ablation-b"]);
  });
});

test("an exclusive accelerator shadow never shares reserved accelerator slots", () => {
  withDir(dir => {
    const reserved = task({ id: "primary", resources: { class: "ACCELERATOR_EXCLUSIVE", acceleratorSlots: 1 } });
    const planner = new ShadowPlanner(dir, { capacity, mode: "act" });
    planner.reservePrimary("job-1", reserved, at(0));
    const exclusive = task({ id: "exclusive-shadow", resources: { class: "ACCELERATOR_EXCLUSIVE", acceleratorSlots: 1 } });
    const decision = planner.admit("job-1", exclusive, {
      at: at(1_000), dependencyReady: true, premiseDigest: "d", worktree: "wt-x",
    });
    assert.equal(decision.blocked, "accelerator-exclusive");
    const shared = task({ id: "shared-shadow", resources: { class: "ACCELERATOR_SHARED", acceleratorSlots: 1 } });
    assert.equal(planner.admit("job-1", shared, {
      at: at(1_000), dependencyReady: true, premiseDigest: "d", worktree: "wt-s",
    }).action, "admit");
  });
});

test("preemption returns capacity to the primary, newest shadow first", () => {
  withDir(dir => {
    const planner = new ShadowPlanner(dir, { capacity, mode: "act" });
    planner.reservePrimary("job-1", primaryTask, at(0));
    for (const id of ["ablation-a", "ablation-b"]) {
      planner.admit("job-1", task({ id, resources: { class: "CPU_LIGHT", cpuMs: 2_000 } }), {
        at: at(id === "ablation-a" ? 1_000 : 2_000), dependencyReady: true, premiseDigest: id, worktree: `wt-${id}`,
      });
    }
    // The primary asks for the whole capacity back: both shadows go, newest first.
    const decision = planner.preempt("job-1", { at: at(3_000), need: { cpuMs: 10_000 } });
    assert.equal(decision.action, "preempt");
    assert.deepEqual(decision.preempted, ["ablation-b", "ablation-a"]);
    assert.equal(decision.freed.cpuMs, 4_000);
    assert.equal(planner.activeShadows("job-1").length, 0);
    const records = planner.shadows("job-1");
    assert.equal(records.every(r => r.status === "preempted"), true);
    assert.equal(records.every(r => r.reason === "primary reclaimed capacity"), true);
    // Predictions survive the status change: the record still says what was spent.
    assert.equal(records[0].predicted.cpuMs, 2_000);
    assert.equal(planner.spare("job-1").cpuMs, 4_000);
    // Nothing left to preempt once the primary already fits.
    assert.equal(planner.preempt("job-1", { at: at(4_000), need: { cpuMs: 10_000 } }).action, "none");
  });
});

test("preemption in observation mode reports the same victims without touching them", () => {
  withDir(dir => {
    const planner = new ShadowPlanner(dir, { capacity, mode: "act" });
    planner.reservePrimary("job-1", primaryTask, at(0));
    planner.admit("job-1", shadowTask, {
      at: at(1_000), dependencyReady: true, premiseDigest: "d1", worktree: "wt-a",
    });
    const observer = new ShadowPlanner(dir, { capacity });
    const decision = observer.preempt("job-1", { at: at(2_000), need: { cpuMs: 10_000 } });
    assert.equal(decision.action, "none");
    assert.equal(decision.blocked, "observation-mode");
    assert.deepEqual(decision.preempted, ["ablation-a"]);
    assert.equal(observer.activeShadows("job-1").length, 1);
    // A primary that still fits preempts nothing even in act mode.
    assert.equal(planner.preempt("job-1", { at: at(2_000), need: { cpuMs: 6_000 } }).action, "none");
  });
});

test("a shadow is discarded when its premise changes, and survives an unknown premise", () => {
  withDir(dir => {
    const planner = new ShadowPlanner(dir, { capacity, mode: "act" });
    planner.reservePrimary("job-1", primaryTask, at(0));
    planner.admit("job-1", shadowTask, {
      at: at(1_000), dependencyReady: true, premiseDigest: "premise-v1", worktree: "wt-a",
    });
    const other = task({ id: "ablation-b", resources: { class: "CPU_LIGHT", cpuMs: 1_000 } });
    planner.admit("job-1", other, {
      at: at(1_500), dependencyReady: true, premiseDigest: "premise-b", worktree: "wt-b",
    });
    // An unknown premise is not a change: a lost observation must not kill work.
    assert.equal(planner.reconcilePremises("job-1", {}, at(2_000)).action, "none");
    assert.equal(planner.activeShadows("job-1").length, 2);
    // Only ablation-a's premise changed.
    const decision = planner.reconcilePremises("job-1", {
      "ablation-a": "premise-v2", "ablation-b": "premise-b",
    }, at(3_000));
    assert.equal(decision.action, "discard");
    assert.deepEqual(decision.discarded, ["ablation-a"]);
    assert.deepEqual(planner.activeShadows("job-1").map(s => s.shadowId), ["ablation-b"]);
    const discarded = planner.shadows("job-1").find(s => s.shadowId === "ablation-a")!;
    assert.equal(discarded.status, "discarded");
    assert.equal(discarded.reason, "premise digest changed");
    assert.equal(discarded.premiseDigest, "premise-v1");
    assert.equal(discarded.endedAt, at(3_000));
  });
});

test("discard in observation mode reports the victims and leaves them running", () => {
  withDir(dir => {
    const planner = new ShadowPlanner(dir, { capacity, mode: "act" });
    planner.reservePrimary("job-1", primaryTask, at(0));
    planner.admit("job-1", shadowTask, {
      at: at(1_000), dependencyReady: true, premiseDigest: "premise-v1", worktree: "wt-a",
    });
    const observer = new ShadowPlanner(dir, { capacity });
    const decision = observer.reconcilePremises("job-1", { "ablation-a": "premise-v2" }, at(2_000));
    assert.equal(decision.action, "none");
    assert.equal(decision.blocked, "observation-mode");
    assert.deepEqual(decision.discarded, ["ablation-a"]);
    assert.equal(observer.activeShadows("job-1").length, 1);
  });
});

test("with no eligible work the planner subscribes to the next event and waits", () => {
  withDir(dir => {
    const planner = new ShadowPlanner(dir, { capacity, mode: "act" });
    planner.reservePrimary("job-1", primaryTask, at(0));
    const first = planner.wait("job-1", at(1_000));
    assert.equal(first.sequence, 1);
    assert.equal(first.since, at(1_000));
    assert.deepEqual(first.wakeOn, ["dependency.ready", "capacity.freed", "premise.changed", "primary.progress"]);
    const second = planner.wait("job-1", at(2_000));
    assert.equal(second.sequence, 2);
    // The subscription is durable and per job.
    const reopened = new ShadowPlanner(dir, { capacity, mode: "act" });
    assert.equal(reopened.waits("job-1")!.sequence, 2);
    assert.equal(reopened.waits("job-2"), undefined);
    assert.throws(() => planner.wait("job-1", "not-a-date"), /invalid wait time/);
    // Waiting does not consume capacity or admit anything.
    assert.equal(planner.activeShadows("job-1").length, 0);
    assert.equal(planner.spare("job-1").cpuMs, 4_000);
  });
});

test("a fresh planner defaults to observation mode and needs explicit capacity", () => {
  withDir(dir => {
    assert.throws(() => new ShadowPlanner(dir, {} as never), /missing planner capacity/);
    assert.throws(() => new ShadowPlanner(dir, undefined as never), /missing planner options/);
    const planner = new ShadowPlanner(dir, { capacity: { cpuMs: 100 } });
    planner.reservePrimary("job-1", task({ resources: { class: "CPU_LIGHT", cpuMs: 50 } }), at(0));
    assert.equal(planner.spare("job-1").cpuMs, 50);
    assert.equal(planner.admit("job-1", task({ id: "s", resources: { class: "CPU_LIGHT", cpuMs: 10 } }), {
      at: at(1_000), dependencyReady: true, premiseDigest: "p", worktree: "wt",
    }).blocked, "observation-mode");
    assert.throws(() => new ShadowPlanner(dir, { capacity, mode: "auto" as never }), /invalid planner mode/);
  });
});
