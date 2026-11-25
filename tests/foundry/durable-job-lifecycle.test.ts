import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  JobLifecycle, LIFECYCLE_SCHEMA,
  type JobRunner, type LifecycleReply, type LifecycleRequest, type RunnerAdvertisement,
} from "../../src/harness/foundry/swarm/durable/jobLifecycle.ts";
import { StateStore } from "../../src/harness/foundry/swarm/durable/stateStore.ts";

const KEY = "a".repeat(64);
const OTHER = "b".repeat(64);

function runnerOf(ops: RunnerAdvertisement["operations"], impl: Partial<JobRunner> = {}): JobRunner {
  return {
    advertise: () => ({ schema: 1, version: "fake-runner/1", operations: ops }),
    ensure: async (request: LifecycleRequest) => ({ schema: 1, key: request.key, jobId: "remote-1", status: "QUEUED", attempt: 1, sequence: 1 }),
    inspect: async (request: LifecycleRequest) => ({ schema: 1, key: request.key, jobId: "remote-1", status: "RUNNING", attempt: 1, sequence: 2 }),
    ...impl,
  };
}

function withDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "lifecycle-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("ensure records intent before dispatch, persists backend id, and deduplicates by key", withDir(async (dir) => {
  let dispatches = 0;
  const lifecycle = new JobLifecycle(dir, runnerOf(["ensure", "inspect"], {
    ensure: async (request) => {
      dispatches++;
      // The intent row must already be durable at dispatch time.
      const during = new JobLifecycle(dir, runnerOf(["ensure", "inspect"]), { owner: 1 }).get(request.key);
      assert.equal(during!.status, "INTENT");
      assert.equal(during!.submitted, true);
      return { schema: 1, key: request.key, jobId: "remote-1", status: "QUEUED", attempt: 1, sequence: 1 };
    },
  }));
  const first = await lifecycle.ensure(KEY, "experiment", { n: 1 }, new AbortController().signal);
  assert.equal(first.status, "QUEUED");
  assert.equal(first.backendId, "remote-1");
  const again = await lifecycle.ensure(KEY, "experiment", { n: 1 }, new AbortController().signal);
  assert.equal(again.backendId, "remote-1");
  assert.equal(dispatches, 1, "one logical key means one remote job");
  const events = lifecycle.events(0);
  assert.deepEqual(events.items.map(e => e.kind), ["submitted", "observed"]);
}));

test("a lost submit reply leaves the job UNKNOWN and inspect resolves it by key alone", withDir(async (dir) => {
  const seen: LifecycleRequest[] = [];
  const lifecycle = new JobLifecycle(dir, runnerOf(["ensure", "inspect"], {
    ensure: async () => { throw new Error("connection reset"); },
    inspect: async (request) => {
      seen.push(request);
      return { schema: 1, key: request.key, jobId: "remote-7", status: "RUNNING", attempt: 1, sequence: 1 };
    },
  }));
  const lost = await lifecycle.ensure(KEY, "experiment", {}, new AbortController().signal);
  assert.equal(lost.status, "UNKNOWN");
  assert.equal(lost.backendId, null);
  assert.equal(lost.submitted, true);
  // The retry is an inspect without a backend id: the stable key is the only handle.
  const resolved = await lifecycle.inspect(KEY, new AbortController().signal);
  assert.equal(resolved.status, "RUNNING");
  assert.equal(resolved.backendId, "remote-7");
  assert.equal(seen[0].jobId, undefined);
  assert.equal(seen[0].key, KEY);
}));

test("reconnect replays only unacknowledged events; a replayed page yields nothing new", withDir(async (dir) => {
  let inspectCalls = 0;
  const lifecycle = new JobLifecycle(dir, runnerOf(["ensure", "inspect"], {
    inspect: async (request) => ({
      schema: 1, key: request.key, jobId: "remote-1", status: "RUNNING",
      attempt: 1, sequence: ++inspectCalls,
    }),
  }));
  await lifecycle.ensure(KEY, "experiment", {}, new AbortController().signal);
  await lifecycle.inspect(KEY, new AbortController().signal);
  await lifecycle.inspect(KEY, new AbortController().signal);
  const firstPage = lifecycle.events(0);
  assert.equal(firstPage.items.length, 4);
  assert.equal(firstPage.complete, true);
  // Acknowledge everything, then reconnect.
  const replay = lifecycle.events(firstPage.nextCursor);
  assert.equal(replay.items.length, 0);
  assert.equal(replay.nextCursor, firstPage.nextCursor);
  // Paging stops early and reports incomplete without losing the cursor.
  const paged = lifecycle.events(0, 2);
  assert.equal(paged.items.length, 2);
  assert.equal(paged.complete, false);
  assert.equal(paged.nextCursor, paged.items[1].id);
  const next = lifecycle.events(paged.nextCursor, 2);
  assert.deepEqual(next.items.map(e => e.id), [3, 4]);
}));

test("a restarted controller reopens the same journal and keeps the backend id", withDir(async (dir) => {
  const before = new JobLifecycle(dir, runnerOf(["ensure", "inspect"]), { owner: 1 });
  const job = await before.ensure(KEY, "experiment", {}, new AbortController().signal);
  assert.equal(job.backendId, "remote-1");
  const requests: LifecycleRequest[] = [];
  const after = new JobLifecycle(dir, runnerOf(["ensure", "inspect"], {
    inspect: async (request) => {
      requests.push(request);
      return { schema: 1, key: request.key, jobId: "remote-1", status: "RUNNING", attempt: 1, sequence: 2 };
    },
  }), { owner: 2 });
  assert.equal(after.get(KEY)!.backendId, "remote-1");
  const resumed = await after.inspect(KEY, new AbortController().signal);
  assert.equal(resumed.status, "RUNNING");
  // The resumed controller inspects the same remote job rather than resubmitting.
  assert.equal(requests[0].jobId, "remote-1");
  assert.equal(after.get(KEY)!.owner, 2);
  const kinds = after.events(0).items.map(e => e.kind);
  assert.ok(kinds.includes("submitted"), "the pre-restart journal is still readable");
}));

test("a superseded owner cannot overwrite a newer owner's record", withDir(async (dir) => {
  const old = new JobLifecycle(dir, runnerOf(["ensure", "inspect"]), { owner: 1 });
  await old.ensure(KEY, "experiment", {}, new AbortController().signal);
  const fresh = new JobLifecycle(dir, runnerOf(["ensure", "inspect"]), { owner: 2 });
  fresh.record(KEY, { schema: 1, key: KEY, jobId: "remote-1", status: "RUNNING", attempt: 2, sequence: 5 });
  assert.equal(fresh.get(KEY)!.sequence, 5);
  // The stale controller observes SUCCEEDED out of order; it must be ignored.
  const late = old.record(KEY, { schema: 1, key: KEY, jobId: "remote-1", status: "SUCCEEDED", attempt: 2, sequence: 6, result: {} });
  assert.equal(late.status, "RUNNING");
  assert.equal(fresh.get(KEY)!.status, "RUNNING");
  const obsolete = fresh.events(0).items.filter(e => e.kind === "obsolete-write");
  assert.equal(obsolete.length, 1);
}));

test("replayed observations are classified, not double-counted", withDir(async (dir) => {
  const lifecycle = new JobLifecycle(dir, runnerOf(["ensure", "inspect"]));
  await lifecycle.ensure(KEY, "experiment", {}, new AbortController().signal);
  lifecycle.record(KEY, { schema: 1, key: KEY, jobId: "remote-1", status: "RUNNING", attempt: 1, sequence: 4 });
  lifecycle.record(KEY, { schema: 1, key: KEY, jobId: "remote-1", status: "RUNNING", attempt: 1, sequence: 4 });
  const kinds = lifecycle.events(0).items.map(e => e.kind);
  assert.deepEqual(kinds, ["submitted", "observed", "observed", "replayed"]);
  assert.equal(lifecycle.get(KEY)!.sequence, 4);
}));

test("cancel refuses to release allocation when the runner cannot cancel and the job is live", withDir(async (dir) => {
  const lifecycle = new JobLifecycle(dir, runnerOf(["ensure", "inspect"]));
  await lifecycle.ensure(KEY, "experiment", {}, new AbortController().signal);
  await assert.rejects(
    () => lifecycle.cancel(KEY, new AbortController().signal),
    /does not advertise cancel and the remote job is RUNNING/,
  );
  // Once the remote is terminal, cancel is a no-op that returns the final state.
  lifecycle.record(KEY, { schema: 1, key: KEY, jobId: "remote-1", status: "FAILED", attempt: 1, sequence: 9 });
  const done = await lifecycle.cancel(KEY, new AbortController().signal);
  assert.equal(done.status, "FAILED");
}));

test("cancel with an advertised cancel records confirmed termination", withDir(async (dir) => {
  const lifecycle = new JobLifecycle(dir, runnerOf(["ensure", "inspect", "cancel"], {
    cancel: async (request) => ({ schema: 1, key: request.key, jobId: "remote-1", status: "CANCELLED", attempt: 1, sequence: 3 }),
  }));
  await lifecycle.ensure(KEY, "experiment", {}, new AbortController().signal);
  const cancelled = await lifecycle.cancel(KEY, new AbortController().signal);
  assert.equal(cancelled.status, "CANCELLED");
  assert.ok(lifecycle.events(0).items.some(e => e.kind === "cancelled"));
  // Terminal states are stable: a later distinct terminal status is refused.
  assert.throws(
    () => lifecycle.record(KEY, { schema: 1, key: KEY, jobId: "remote-1", status: "SUCCEEDED", attempt: 1, sequence: 4, result: {} }),
    /already terminal/,
  );
}));

test("adapter replies are validated at the boundary", withDir(async (dir) => {
  const lifecycle = new JobLifecycle(dir, runnerOf(["ensure", "inspect"]));
  await lifecycle.ensure(KEY, "experiment", {}, new AbortController().signal);
  assert.throws(
    () => lifecycle.record(KEY, { schema: 1, key: OTHER, jobId: "remote-1", status: "RUNNING" } as LifecycleReply),
    /reply key/,
  );
  assert.throws(
    () => lifecycle.record(KEY, { schema: 1, key: KEY, jobId: "remote-1", status: "BOGUS" } as unknown as LifecycleReply),
    /reply status/,
  );
  assert.throws(
    () => lifecycle.record(KEY, { schema: 1, key: KEY, jobId: "remote-1", status: "SUCCEEDED" } as LifecycleReply),
    /needs a result/,
  );
  assert.throws(
    () => lifecycle.record(KEY, { schema: 1, key: KEY, jobId: "remote-1", status: "RUNNING", extra: 1 } as unknown as LifecycleReply),
    /unexpected/,
  );
  assert.throws(
    () => lifecycle.record(KEY, { schema: 1, key: KEY, jobId: "other-job", status: "RUNNING" }),
    /identity changed/,
  );
  assert.throws(() => new JobLifecycle(dir, runnerOf(["ensure"])), /must advertise inspect/);
  await assert.rejects(() => lifecycle.inspect("nope", new AbortController().signal), /invalid logical job key/);
  await assert.rejects(() => lifecycle.inspect(OTHER, new AbortController().signal), /unknown job/);
  assert.throws(() => lifecycle.events(-1), /invalid event cursor/);
  assert.throws(() => lifecycle.events(0, 0), /invalid event page size/);
  assert.equal(LIFECYCLE_SCHEMA, 1);
}));

test("a torn journal does not resurrect a submitted job as unsent", withDir(async (dir) => {
  // The StateStore heals a torn trailing line; the lifecycle must still see the
  // intent that preceded the crash.
  const store = new StateStore(dir, "job-lifecycle");
  store.put(`job.${KEY}`, {
    schema: 1, key: KEY, template: "experiment", status: "INTENT", owner: 1, backendId: null,
    attempt: 0, sequence: 0, submitted: true, receipt: null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  const lifecycle = new JobLifecycle(dir, runnerOf(["ensure", "inspect"], {
    ensure: async () => { throw new Error("must not resubmit"); },
  }));
  const job = await lifecycle.ensure(KEY, "experiment", {}, new AbortController().signal);
  assert.equal(job.status, "INTENT");
  assert.equal(job.backendId, null);
}));
