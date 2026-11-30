import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Scheduler } from "../../src/harness/foundry/scheduler.ts";
import { DeferredAttemptError } from "../../src/harness/foundry/continuation.ts";
import { ResearchJobs } from "../../src/harness/foundry/swarm/jobs.ts";
import { SessionJournal } from "../../src/harness/foundry/swarm/session.ts";
import { JobLifecycle } from "../../src/harness/foundry/swarm/durable/jobLifecycle.ts";
import { handleSwarm } from "../../src/harness/foundry/swarm/cli.ts";
import { fixture, signal, task } from "./swarm-fixtures.ts";

const KEY = "a".repeat(64);
const OTHER = "b".repeat(64);

/** A pinned adapter that answers the compatible worker protocol from stdin, so
 * the CLI's real RPC path (not a mock) is exercised. */
const adapter = (status: "RUNNING" | "FAILED") => ({
  adapter: { argv: [process.execPath, "-e",
    `let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{const r=JSON.parse(d);` +
    `process.stdout.write(JSON.stringify({schema:1,key:r.key,jobId:r.jobId||r.key,status:${JSON.stringify(status)}}));});`] },
  idempotentEnsure: true as const, pollMs: 100, staleMs: 10000, maxJobs: 4, maxConcurrent: 2,
});

const trial = (status: "RUNNING" | "FAILED") => (s: any) => {
  s.jobs = { trial: adapter(status) };
  s.agents.coder.jobs = ["trial"]; s.agents.coder.tools.push("run_job");
};

const submit = async (s: any, cfg: any, status: "RUNNING" | "FAILED" = "RUNNING") => {
  const q = new Scheduler(s), run = q.start([task()]), c = q.capsule(q.claim(run, "worker")!);
  const journal = new SessionJournal(s);
  journal.open(c, { history: [{ role: "user", content: "immutable task" }], turns: 1, toolCalls: 0,
    patchHash: null, pending: null, output: null, feedbackHash: null, contextLimit: 32768 });
  const jobs = new ResearchJobs(journal, cfg, async (_cmd, _cfg, raw: any) =>
    ({ schema: 1, key: raw.key, jobId: raw.key, status }));
  const call = { id: "experiment", name: "run_job", arguments: { name: "trial", input: { seed: 7 } } };
  if (status === "RUNNING") await assert.rejects(jobs.execute(c, cfg.spec.agents.coder, call, signal()), DeferredAttemptError);
  else await jobs.execute(c, cfg.spec.agents.coder, call, signal());
  return s.db.prepare("SELECT key,template,status,job_id,run FROM research_jobs WHERE run=?").get(run)!;
};

test("job-events replays a lifecycle journal read-only, without --allow-exec", async () =>
  fixture(async (s, cfg) => {
    const runner = {
      advertise: () => ({ schema: 1 as const, version: "test/1", operations: ["ensure", "inspect"] as ["ensure", "inspect"] }),
      ensure: async (r: any) => ({ schema: 1 as const, key: r.key, jobId: r.key, status: "RUNNING" as const }),
      inspect: async (r: any) => ({ schema: 1 as const, key: r.key, jobId: r.key, status: "SUCCEEDED" as const, result: {} }),
    };
    const lifecycle = new JobLifecycle(join(s.root, "durable"), runner);
    await lifecycle.ensure(KEY, "trial", { seed: 1 }, signal());
    await lifecycle.ensure(OTHER, "trial", { seed: 2 }, signal());

    const page: any = await handleSwarm(["job-events", "--root", s.root, "--job-key", KEY]);
    // Intent-first journal: the submit intent and the first observation are both
    // replayed, so an operator can see that dispatch was attempted.
    assert.deepEqual(page.items.map((e: any) => e.kind), ["submitted", "observed"]);
    assert.ok(page.items.every((e: any) => e.key === KEY));
    assert.ok(page.nextCursor >= 2);
    assert.equal(page.complete, true);

    // A cursor past the last event yields nothing new and does not move backwards.
    const drained: any = await handleSwarm(["job-events", "--root", s.root, "--job-key", KEY, "--after", String(page.nextCursor)]);
    assert.deepEqual(drained.items, []);
    assert.equal(drained.nextCursor, page.nextCursor);

    // Per-job filtering keeps another job's traffic out of this cursor.
    const only: any = await handleSwarm(["job-events", "--root", s.root, "--job-key", OTHER]);
    assert.ok(only.items.length >= 1);
    assert.ok(only.items.every((e: any) => e.key === OTHER));

    // Read-only replay stays available to a caller that never authorised exec.
    await assert.rejects(handleSwarm(["job-events", "--root", s.root]), /required --job-key/);
    await assert.rejects(handleSwarm(["job-events", "--root", s.root, "--job-key", "not-a-key"]), /invalid logical job key/);
  }));

test("job-cancel refuses a still-live job instead of releasing its allocation", async () =>
  fixture(async (s, cfg) => {
    const row = await submit(s, cfg, "RUNNING");
    assert.equal(row.status, "RUNNING");
    await assert.rejects(
      handleSwarm(["job-cancel", "--root", s.root, "--run", String(row.run), "--job-key", row.key, "--allow-exec"]),
      /does not advertise cancel and the remote job is RUNNING/);
  }, trial("RUNNING")));

test("job-cancel requires exec and a live research job", async () =>
  fixture(async (s, cfg) => {
    await assert.rejects(handleSwarm(["job-cancel", "--root", s.root, "--run", "x", "--job-key", KEY]), /allow-exec/);
    await assert.rejects(
      handleSwarm(["job-cancel", "--root", s.root, "--run", "x", "--job-key", KEY, "--allow-exec"]),
      /unknown research job/);
  }, trial("RUNNING")));

test("job-cancel reconciles a job that terminated remotely and returns a status-free envelope", async () =>
  fixture(async (s, cfg) => {
    const row = await submit(s, cfg, "RUNNING");
    const run = String(s.db.prepare("SELECT run FROM research_jobs WHERE key=?").get(row.key)!.run);
    // The pinned adapter now reports FAILED: termination happened between the
    // last observation and this call, so the allocation can be released.
    const out: any = await handleSwarm(["job-cancel", "--root", s.root, "--run", run, "--job-key", row.key, "--allow-exec"]);
    assert.equal(out.result, "FAILED");
    assert.equal(out.jobId, row.job_id);
    assert.deepEqual(Object.keys(out).sort(), ["jobId", "key", "result"], "a non-PASS status field would force exit 2");
    const after = s.db.prepare("SELECT status,result_hash FROM research_jobs WHERE key=?").get(row.key)!;
    assert.equal(after.status, "FAILED");
    assert.ok(after.result_hash, "termination must be durably recorded before the allocation is released");
    // A second cancel is refused: the job is already reconciled.
    await assert.rejects(
      handleSwarm(["job-cancel", "--root", s.root, "--run", run, "--job-key", row.key, "--allow-exec"]),
      /already reconciled/);
  }, trial("FAILED")));
