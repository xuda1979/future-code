import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  activeJobFor, goalJobKey, goalJobWiringEnabled, readWorkState, wireGoalJob, writeActiveJob,
  GOAL_JOB_ENV, type ActiveJob,
} from "../../src/commands/goal/jobWiring.ts";
import {
  type JobRunner, type LifecycleReply, type LifecycleRequest, type RunnerAdvertisement,
} from "../../src/harness/foundry/swarm/durable/jobLifecycle.ts";
import { appendGoalRequestAnchor } from "../../src/commands/goal/context.ts";
import { autoGoalReportPath, enableAutoGoal } from "../../src/commands/goal/auto.ts";
import { configureAutoGoalSession } from "../../src/utils/autoGoalSession.ts";

const GOAL = "Continue the adapter experiment and measure the requested improvement";

function runnerOf(impl: Partial<JobRunner> = {}): JobRunner {
  return {
    advertise: (): RunnerAdvertisement => ({ schema: 1, version: "fake-endpoint/1", operations: ["ensure", "inspect"] }),
    ensure: async (request: LifecycleRequest): Promise<LifecycleReply> => ({ schema: 1, key: request.key, jobId: "remote-1", status: "QUEUED", attempt: 1, sequence: 1 }),
    inspect: async (request: LifecycleRequest): Promise<LifecycleReply> => ({ schema: 1, key: request.key, jobId: "remote-1", status: "RUNNING", attempt: 1, sequence: 2 }),
    ...impl,
  };
}

function withCwd(fn: (cwd: string, reportPath: string) => Promise<void> | void) {
  return async () => {
    const cwd = mkdtempSync(join(tmpdir(), "goal-job-wiring-"));
    try {
      enableAutoGoal(GOAL, cwd);
      await fn(cwd, autoGoalReportPath(cwd));
    } finally {
      configureAutoGoalSession(undefined);
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

const signal = () => new AbortController().signal;
const journal = (cwd: string) => join(cwd, ".future-code", "swarm", "durable");

test("wiring stays off unless the experiment arms it", () => {
  assert.equal(goalJobWiringEnabled({}), false);
  assert.equal(goalJobWiringEnabled({ [GOAL_JOB_ENV]: "0" }), false);
  assert.equal(goalJobWiringEnabled({ [GOAL_JOB_ENV]: "1" }), true);
});

test("the logical key is stable and satisfies the lifecycle key format", () => {
  const key = goalJobKey(GOAL, "experiment", { n: 1 });
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(key, goalJobKey(GOAL, "experiment", { n: 1 }), "same logical request, same key");
  assert.notEqual(key, goalJobKey(GOAL, "experiment", { n: 2 }));
  assert.notEqual(key, goalJobKey(GOAL, "other-template", { n: 1 }));
});

test("a fresh long goal records intent, dispatches once and persists the backend id on the target", withCwd(async (cwd, reportPath) => {
  let dispatches = 0;
  const runner = runnerOf({
    ensure: async (request) => {
      dispatches++;
      // The caller must be able to see the intent row before the remote call.
      const during = readWorkState(reportPath);
      assert.equal(during, undefined, "no hint is written before the reply arrives");
      return { schema: 1, key: request.key, jobId: "remote-1", status: "QUEUED", attempt: 1, sequence: 1 };
    },
  });
  const result = await wireGoalJob({
    reportPath, goal: GOAL, revision: 1, template: "experiment", target: "remote-worker",
    runner, directory: journal(cwd), nextAction: "Inspect the accepted artifact against the preserved baseline", signal: signal(),
  });
  assert.equal(result.resumed, false);
  assert.equal(result.job.backendId, "remote-1");
  assert.equal(dispatches, 1);
  const record = readWorkState(reportPath);
  assert.ok(record, "the hint record is durable after the reply");
  const active = record!.activeJob as ActiveJob;
  assert.equal(active.id, "remote-1");
  assert.equal(active.target, "remote-worker");
  assert.match(active.nextCheck, /inspect by stable key/);
}));

test("a lost submit reply leaves UNKNOWN; the resumed controller inspects by key instead of resubmitting", withCwd(async (cwd, reportPath) => {
  let dispatches = 0;
  let inspectJobId: string | undefined | null = null;
  const lost = await wireGoalJob({
    reportPath, goal: GOAL, revision: 1, template: "experiment", target: "remote-worker",
    runner: runnerOf({ ensure: async () => { dispatches++; throw new Error("connection reset"); } }),
    directory: journal(cwd), nextAction: "Reconcile the job by its stable key", signal: signal(),
  });
  assert.equal(lost.job.status, "UNKNOWN");
  assert.equal(lost.job.backendId, null);
  assert.equal((readWorkState(reportPath)!.activeJob as ActiveJob).id, lost.key, "the hint falls back to the logical key while no backend id exists");

  const resolved = await wireGoalJob({
    reportPath, goal: GOAL, revision: 1, template: "experiment", target: "remote-worker",
    runner: runnerOf({
      ensure: async () => { dispatches++; throw new Error("must not resubmit"); },
      inspect: async (request) => {
        inspectJobId = request.jobId;
        return { schema: 1, key: request.key, jobId: "remote-7", status: "RUNNING", attempt: 1, sequence: 1 };
      },
    }),
    directory: journal(cwd), nextAction: "Continue independent work while the job runs", signal: signal(),
  });
  assert.equal(resolved.resumed, true);
  assert.equal(resolved.job.status, "RUNNING");
  assert.equal(resolved.job.backendId, "remote-7");
  assert.equal(dispatches, 1, "one logical job, one billable launch");
  assert.equal(inspectJobId, undefined, "an id-less inspect resolves by stable key alone");
  assert.equal((readWorkState(reportPath)!.activeJob as ActiveJob).id, "remote-7");
}));

test("a restarted controller reopens the same journal, keeps the backend id and fences obsolete writes", withCwd(async (cwd, reportPath) => {
  const first = await wireGoalJob({
    reportPath, goal: GOAL, revision: 1, template: "experiment", target: "remote-worker",
    runner: runnerOf(), directory: journal(cwd), owner: 1, nextAction: "Wait for the first checkpoint", signal: signal(),
  });
  assert.equal(first.job.backendId, "remote-1");
  assert.equal(readWorkState(reportPath)!.revision, 1);
  const late = await wireGoalJob({
    reportPath, goal: GOAL, revision: 1, template: "experiment", target: "remote-worker",
    runner: runnerOf({
      inspect: async (request) => ({ schema: 1, key: request.key, jobId: request.jobId ?? "remote-1", status: "RUNNING", attempt: 1, sequence: 2 }),
    }),
    directory: journal(cwd), owner: 2, nextAction: "Continue after the controller restart", signal: signal(),
  });
  assert.equal(late.resumed, true);
  assert.equal(late.job.backendId, "remote-1");
  assert.equal(late.job.owner, 2);
}));

test("the persisted hint is accepted by the goal anchor and short goals are untouched", withCwd(async (cwd, reportPath) => {
  const job = await wireGoalJob({
    reportPath, goal: GOAL, revision: 1, template: "experiment", target: "remote-worker",
    runner: runnerOf({
      ensure: async (request) => ({
        schema: 1, key: request.key, jobId: "remote-9", status: "RUNNING",
        attempt: 2, sequence: 7, progressToken: "checkpoint-2000",
      }),
    }),
    directory: journal(cwd), nextAction: "Evaluate the candidate after the next checkpoint", signal: signal(),
  });
  assert.equal(job.job.progressToken, "checkpoint-2000");
  const meta = (content: string) => ({ type: "user", isMeta: true, message: { content } });
  const text = appendGoalRequestAnchor([], { cwd, mainThread: true, makeMessage: meta }).at(-1)!.message.content as string;
  assert.match(text, /remote-9/);
  assert.match(text, /checkpoint-2000/);
  assert.match(text, /not acceptance evidence/);
}));

test("writer merges within one revision, drops a superseded objective and refuses unsafe files", withCwd((_cwd, reportPath) => {
  writeActiveJob(reportPath, { goal: GOAL, revision: 1, nextAction: "first", activeJob: activeJobFor({
    schema: 1, key: "k".repeat(64), template: "experiment", status: "RUNNING", owner: 1,
    backendId: "remote-1", attempt: 1, sequence: 3, submitted: true, receipt: null,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  }, "remote-worker") });
  assert.equal((readWorkState(reportPath)!.activeJob as ActiveJob).id, "remote-1");
  // Same revision: the hint is replaced rather than accumulated.
  writeActiveJob(reportPath, { goal: GOAL, revision: 1, nextAction: "second", activeJob: null });
  assert.equal(readWorkState(reportPath)!.activeJob, undefined);
  // Different revision: the previous objective's fields are dropped.
  writeActiveJob(reportPath, { goal: "A different objective entirely", revision: 2, nextAction: "third", activeJob: null });
  const record = readWorkState(reportPath)!;
  assert.equal(record.goal, "A different objective entirely");
  assert.equal(record.nextAction, "third");
  // A symlinked work-state file is refused rather than written through.
  const path = join(dirname(reportPath), "work-state.json");
  rmSync(path);
  const other = join(dirname(reportPath), "other.json");
  writeFileSync(other, JSON.stringify({ schema: 1 }));
  symlinkSync(other, path);
  assert.throws(() => writeActiveJob(reportPath, { goal: GOAL, revision: 1, nextAction: "x", activeJob: null }), /unsafe work state file/);
}));

test("the anchor refuses a record whose size would be silently truncated by the reader", withCwd((_cwd, reportPath) => {
  const big: ActiveJob = {
    id: "j", target: "t", lastProgress: "p", nextCheck: "n",
    checkpoint: "c".repeat(60_000),
  };
  assert.throws(() => writeActiveJob(reportPath, { goal: GOAL, revision: 1, nextAction: "x", activeJob: big }), /bounded size|invalid active job/);
}));

test("an aborted signal never dispatches", withCwd(async (cwd, reportPath) => {
  const controller = new AbortController();
  controller.abort();
  let dispatches = 0;
  await assert.rejects(() => wireGoalJob({
    reportPath, goal: GOAL, revision: 1, template: "experiment", target: "remote-worker",
    runner: runnerOf({ ensure: async () => { dispatches++; throw new Error("must not run"); } }),
    directory: journal(cwd), nextAction: "x", signal: controller.signal,
  }));
  assert.equal(dispatches, 0);
}));

test("the goal directory must exist before a hint is written", () => {
  const cwd = mkdtempSync(join(tmpdir(), "goal-job-wiring-missing-"));
  try {
    mkdirSync(join(cwd, ".future-code", "goals", "s"), { recursive: true });
    const reportPath = join(cwd, ".future-code", "goals", "s", "goal.md");
    writeFileSync(reportPath, "# goal\n");
    writeActiveJob(reportPath, { goal: GOAL, revision: 1, nextAction: "x", activeJob: null });
    assert.equal(readWorkState(reportPath)!.nextAction, "x");
    assert.equal(readFileSync(reportPath, "utf8"), "# goal\n", "the report itself is never rewritten");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
