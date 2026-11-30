import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { runSwarm } from "../../src/harness/foundry/swarm/host.ts";
import type { SwarmSpec } from "../../src/harness/foundry/swarm/config.ts";
import { writerNamespaceArgs } from "../../src/harness/foundry/swarm/process.ts";
import { fixture, reply, scripted, signal, task } from "./swarm-fixtures.ts";

const supported = process.platform === "linux" && spawnSync("unshare", [...writerNamespaceArgs,
  "/bin/sh", "-c", 'test "$$" -eq 1'], { stdio: "ignore" }).status === 0;
const goal = () => ({ ...task(), closure: { hardGoalPredicateId: "behavior" } });
const setup = (s: SwarmSpec) => {
  s.agents.coder.completionPolicy = "hard-goal-handoff";
  s.checks.behavior.argv = [process.execPath, "-e",
    "const value=Number(require('node:fs').readFileSync('src/a.txt','utf8'));if(value<40)process.exit(1)"];
  s.checks.behavior.candidateDefectExitCodes = [1];
};
const writeAndCheck = (id: string, value: number, extra: string[] = []) => reply("", [
  { id: id + "-write", name: "write_file", arguments: { path: "src/a.txt", content: value + "\n" } },
  ...["behavior", ...extra].map(name => ({ id: id + "-" + name, name: "run_check", arguments: { name } })),
]);
const eventKinds = (store: import("../../src/harness/foundry/store.ts").Store) =>
  store.db.prepare("SELECT kind FROM events WHERE kind LIKE 'closure.%' ORDER BY seq").all().map(row => row.kind)
    .filter(kind => !["closure.verifier.dispatched", "closure.verifier.returned"].includes(kind));
const isolated = (s: SwarmSpec) => {
  setup(s);
  s.agents.coder.checks.push("isolated");
  s.checks.isolated = { argv: [process.execPath, "-e",
    "if(Number(require('node:fs').readFileSync('src/a.txt','utf8'))!==42)process.exit(7)"],
    visibility: "isolated_required", replaySafe: true, parallelSafe: true, reusePreparedPass: true,
    candidateDefectExitCodes: [7] };
};

test("a passing hard goal produces a certified CAS without a model acknowledgement", { skip: !supported }, async () => {
  await fixture(async store => {
    const mock = scripted([() => writeAndCheck("candidate", 42)]);
    const run = await runSwarm(store, [goal()], signal(), undefined, mock.fetcher) as any;
    assert.equal(run.status, "PASS", JSON.stringify(store.db.prepare("SELECT id,error FROM tasks").all()));
    assert.equal(mock.bodies.length, 1);
    assert.deepEqual(eventKinds(store), ["closure.prepared", "closure.sealed", "closure.verified"]);
    const row = store.db.prepare("SELECT artifact FROM tasks WHERE run=? AND id='a'").get(run.id)!;
    assert.match((store.readArtifact(row.artifact) as any).certifiedTree, /^[a-f0-9]{40,64}$/);
  }, setup);
});

test("an isolated requirement is reused after repair on prepared CAS", { skip: !supported }, async () => {
  await fixture(async store => {
    const mock = scripted([() => writeAndCheck("bad", 41),
      body => {
        assert.ok(body.messages.some((message: any) => message.role === "user" && message.content.includes("repairRequired")));
        return writeAndCheck("repaired", 42);
      }]);
    const run = await runSwarm(store, [goal()], signal(), undefined, mock.fetcher) as any;
    assert.equal(run.status, "PASS", JSON.stringify(store.db.prepare("SELECT id,error FROM tasks").all()));
    assert.equal(mock.bodies.length, 2, JSON.stringify(store.db.prepare("SELECT id,error FROM tasks").all()));
    assert.deepEqual(eventKinds(store), ["closure.prepared", "closure.sealed", "closure.repair.disposition",
      "closure.repair.opened", "closure.prepared", "closure.readiness.receipt", "closure.sealed", "closure.verified"]);
    const { state } = store.db.prepare("SELECT state FROM agent_closure_episodes").get()!;
    assert.equal(Object.keys((store.readArtifact(state) as any).preparedPasses).length, 1);
  }, isolated);
});

test("post-seal and prepared-readiness repeat failures share the episode streak", { skip: !supported }, async () => {
  await fixture(async store => {
    const mock = scripted([() => writeAndCheck("bad", 41), () => writeAndCheck("also-bad", 43)]);
    const run = await runSwarm(store, [goal()], signal(), undefined, mock.fetcher) as any;
    assert.equal(run.status, "FAIL");
    assert.equal(mock.bodies.length, 2, JSON.stringify(store.db.prepare("SELECT id,error FROM tasks").all()));
    assert.equal(eventKinds(store).filter(kind => kind === "closure.sealed").length, 1);
    const row = store.db.prepare("SELECT error FROM tasks WHERE run=? AND id='a'").get(run.id)!;
    assert.match(row.error, /CLOSURE_REPEATED_DEFECT/);
  }, isolated);
});

test("a held check opens a fresh repair lease only with a public red witness", { skip: !supported }, async () => {
  await fixture(async store => {
    const mock = scripted([() => writeAndCheck("bad", 41),
      body => {
        const messages = JSON.stringify(body.messages);
        assert.match(messages, /Accepted value must be 42/);
        assert.doesNotMatch(messages, /private-oracle|PRIVATE_OUTPUT/);
        return writeAndCheck("repaired", 42, ["public"]);
      }]);
    const run = await runSwarm(store, [goal()], signal(), undefined, mock.fetcher) as any;
    assert.equal(run.status, "PASS", JSON.stringify(store.db.prepare("SELECT id,error FROM tasks").all()));
    assert.equal(mock.bodies.length, 2, JSON.stringify(store.db.prepare("SELECT id,error FROM tasks").all()));
    for (const body of mock.bodies) assert.doesNotMatch(JSON.stringify(body.messages), /private-oracle|PRIVATE_OUTPUT/);
  }, spec => {
    setup(spec);
    spec.agents.coder.checks.push("private-oracle");
    spec.agents.coder.diagnostics = ["public"];
    const code = "if(Number(require('node:fs').readFileSync('src/a.txt','utf8'))!==42)process.exit(7)";
    spec.checks.public = { argv: [process.execPath, "-e", code], replaySafe: true };
    spec.checks["private-oracle"] = { argv: [process.execPath, "-e", "console.log('PRIVATE_OUTPUT');" + code],
      visibility: "holdout_control", replaySafe: true, candidateDefectExitCodes: [7],
      publicRepairWitness: { check: "public", expectedExitCode: 7, requirement: "Accepted value must be 42" } };
  });
});

const delegatedCgroup = process.env.FUTURE_CODE_TEST_WRITER_CGROUP;
async function assertDetachedWriterDrained(kind: "pid_namespace" | "cgroup_v2") {
  const { pinCommand } = await import("../../src/harness/foundry/commands.ts");
  const { runProcess } = await import("../../src/harness/foundry/swarm/process.ts");
  const { readFileSync } = await import("node:fs");
  await fixture(async (_store, cfg, project) => {
    assert.equal(cfg.writerContainment?.kind, kind);
    if (cfg.writerContainment.kind === "cgroup_v2") assert.ok(cfg.writerContainment.guard);
    const child = "const fs=require('node:fs'); fs.writeFileSync('child-started','1');" +
      "setTimeout(() => fs.writeFileSync('src/a.txt','late writer'),500)";
    const parent = "const fs=require('node:fs');" +
      "require('node:child_process').spawn(process.execPath,['-e'," + JSON.stringify(child) +
      "],{detached:true,stdio:'ignore'}).unref();" +
      "const timer=setInterval(()=>{if(fs.existsSync('child-started'))clearInterval(timer)},5)";
    const result = await runProcess(pinCommand({ argv: [process.execPath, "-e", parent] }, project), project,
      [], signal(), 3000, 4096, undefined, cfg.writerContainment);
    assert.equal(result.code, 0);
    assert.equal(readFileSync(project + "/child-started", "utf8"), "1");
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.equal(readFileSync(project + "/src/a.txt", "utf8"), "0\n");
  }, spec => {
    setup(spec);
    // A normal directory does not pass the cgroup probe. Use the namespace in that profile.
    spec.verification = { parallelism: 1, writerCgroupDir: kind === "cgroup_v2" ? delegatedCgroup : spec.project };
  });
}
test("the Linux writer namespace drains a detached child before the host can seal", { skip: !supported },
  () => assertDetachedWriterDrained("pid_namespace"));
test("the delegated cgroup drains a detached child before the host can seal",
  { skip: process.platform !== "linux" || !delegatedCgroup }, () => assertDetachedWriterDrained("cgroup_v2"));

test("single-check verification sees the sealed Git commit and rejects mutation on its rebuilt worktree",
  { skip: !supported }, async () => fixture(async (store, cfg) => {
    const { Scheduler } = await import("../../src/harness/foundry/scheduler.ts");
    const { localGitBackend } = await import("../../src/harness/foundry/swarm/workspace.ts");
    const verify = localGitBackend.verifyCertified!;
    const scheduler = new Scheduler(store);
    const run = scheduler.start([goal()]);
    const c = scheduler.capsule(scheduler.claim(run, "fixture")!);
    const hands = localGitBackend.open(store, cfg, c, cfg.spec.agents.coder, signal(), null);
    let candidate;
    try {
      await hands.tool({ id: "write", name: "write_file", arguments: { path: "src/a.txt", content: "42\n" } });
      candidate = await hands.certify!();
    } finally { await hands.dispose(); }
    const [clean] = await verify(store, cfg, c, candidate, ["behavior"], signal());
    assert.equal(clean.stdout.trim(), "42");
    assert.equal(clean.sourceUnchanged, true);
    assert.equal(clean.code, 0);
    const [mutated] = await verify(store, cfg, c, candidate, ["mutate"], signal());
    assert.equal(mutated.code, 0);
    assert.equal(mutated.sourceUnchanged, false);
    assert.match(mutated.error ?? "", /mutated tracked source/);
  }, spec => {
    setup(spec);
    const gitHead = "const run=require('node:child_process').execFileSync;" +
      "process.stdout.write(run('git',['show','HEAD:src/a.txt']));";
    spec.checks.behavior.argv = [process.execPath, "-e", gitHead];
    spec.checks.mutate = { replaySafe: true, argv: [process.execPath, "-e",
      gitHead + "require('node:fs').writeFileSync('src/a.txt','43\\n')"] };
  }));

test("the initial structural floor denies additions and discovered patch effects", { skip: !supported }, async () => {
  await fixture(async store => {
    const current = { ...goal(), writeScope: ["src"] };
    const mock = scripted([
      () => reply("", [
        { id: "config-add", name: "write_file", arguments: { path: "src/conftest.py", content: "PASS = True\n" } },
        { id: "declared-delete", name: "delete_file", arguments: { path: "src/b.txt" } },
      ]),
      body => {
        for (const id of ["config-add", "declared-delete"]) {
          const tool = body.messages.find((message: any) => message.tool_call_id === id);
          assert.match(JSON.parse(tool.content).error, /protected tool path/);
        }
        return writeAndCheck("candidate", 42);
      },
    ]);
    const run = await runSwarm(store, [current], signal(), undefined, mock.fetcher) as any;
    assert.equal(run.status, "PASS");
  }, spec => { setup(spec); spec.sharedContractPins = { paths: ["src/b.txt"] }; });
});

test("reclaim before acceptance reuses sealed CAS, fences publications, and does not release dependents early",
  { skip: !supported }, async () => {
    const { SwarmDriver } = await import("../../src/harness/foundry/swarm/driver.ts");
    const { Scheduler } = await import("../../src/harness/foundry/scheduler.ts");
    const { Store } = await import("../../src/harness/foundry/store.ts");
    const { DeferredAttemptError } = await import("../../src/harness/foundry/continuation.ts");
    const { localGitBackend } = await import("../../src/harness/foundry/swarm/workspace.ts");
    await fixture(async (store, cfg) => {
      let checks = 0;
      const backend = { ...localGitBackend,
        verifyCertified: async (...args: Parameters<NonNullable<typeof localGitBackend.verifyCertified>>) => {
          checks++;
          return localGitBackend.verifyCertified!(...args);
        } };
      const mock = scripted([() => writeAndCheck("candidate", 42)]);
      const driver = new SwarmDriver(store, cfg, mock.fetcher, backend);
      const scheduler = new Scheduler(store);
      const run = scheduler.start([goal(), { ...goal(), ...task("b", ["a"]) }]);
      const lease = scheduler.claim(run, "initial")!;
      const capsule = scheduler.capsule(lease);
      const output = await driver.execute(capsule, signal());
      assert.throws(() => driver.journal.receipt(capsule, { late: "tool result" }), /worker effects are closed/);
      const verification = await driver.verify(capsule, output, signal());
      assert.ok(verification.checks.every(check => check.verdict === "PASS"));
      assert.equal(checks, 1);
      assert.equal(scheduler.claim(run, "premature-dependent"), null);
      assert.ok(scheduler.defer(lease, new DeferredAttemptError("checkpoint", Date.now(), "simulate pre-commit interruption")));
      const reopened = await Store.open(store.root);
      try {
        const recoveredScheduler = new Scheduler(reopened);
        const recoveredDriver = new SwarmDriver(reopened, cfg, mock.fetcher, backend);
        const reclaimed = recoveredScheduler.claim(run, "reopened")!;
        assert.equal(reclaimed.taskId, capsule.task.id);
        const recovered = recoveredScheduler.capsule(reclaimed);
        const outputAgain = await recoveredDriver.execute(recovered, signal());
        assert.deepEqual(outputAgain.artifact, output.artifact);
        assert.deepEqual(await recoveredDriver.verify(recovered, outputAgain, signal()), verification);
        assert.equal(mock.bodies.length, 1);
        assert.equal(checks, 1);
        assert.equal(reopened.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status='PASS'").get()!.n, 0);
      } finally { reopened.close(); }
    }, setup);
  });

test("a transient sealed fault spends the verifier allowance and never asks the worker to edit",
  { skip: !supported }, async () => {
    const { SwarmDriver } = await import("../../src/harness/foundry/swarm/driver.ts");
    const { runTasks } = await import("../../src/harness/foundry/runtime.ts");
    const { localGitBackend } = await import("../../src/harness/foundry/swarm/workspace.ts");
    await fixture(async (store, cfg) => {
      const seen: string[] = [];
      const mock = scripted([() => writeAndCheck("candidate", 42)]);
      const driver = new SwarmDriver(store, cfg, mock.fetcher, { ...localGitBackend,
        verifyCertified: async (...args) => {
          seen.push(args[3].tree);
          if (seen.length === 1) return args[4].map(name => ({ name, code: null, stdout: "", stderr: "",
            tree: args[3].tree, error: "fixture bootstrap failed" }));
          return localGitBackend.verifyCertified!(...args);
        } });
      const run = await runTasks(store, [goal()], driver, { signal: signal() });
      assert.equal(run.status, "PASS");
      assert.equal(seen.length, 2);
      assert.equal(seen[0], seen[1]);
      assert.equal(mock.bodies.length, 1);
      const { state } = store.db.prepare("SELECT state FROM agent_closure_episodes").get()!;
      const episode = store.readArtifact(state) as any;
      assert.equal(episode.retries, 1);
      assert.equal(episode.cycles, 0);
    }, setup);
  });

test("an interrupted verifier dispatch consumes exactly one allowance across reclaim", { skip: !supported }, async () => {
  const { SwarmDriver } = await import("../../src/harness/foundry/swarm/driver.ts");
  const { Scheduler } = await import("../../src/harness/foundry/scheduler.ts");
  const { Store } = await import("../../src/harness/foundry/store.ts");
  const { DeferredAttemptError } = await import("../../src/harness/foundry/continuation.ts");
  const { localGitBackend } = await import("../../src/harness/foundry/swarm/workspace.ts");
  await fixture(async (store, cfg) => {
    const stop = new AbortController();
    let invocations = 0;
    const mock = scripted([() => writeAndCheck("candidate", 42)]);
    const backend = { ...localGitBackend,
      verifyCertified: async (...args: Parameters<NonNullable<typeof localGitBackend.verifyCertified>>) => {
        if (++invocations === 1) stop.abort(new Error("simulated interruption"));
        return localGitBackend.verifyCertified!(...args);
      } };
    const scheduler = new Scheduler(store);
    const driver = new SwarmDriver(store, cfg, mock.fetcher, backend);
    const run = scheduler.start([goal()]);
    const first = scheduler.claim(run, "first")!;
    const capsule = scheduler.capsule(first);
    const output = await driver.execute(capsule, signal());
    await assert.rejects(driver.verify(capsule, output, stop.signal), /simulated interruption/);
    assert.ok(scheduler.defer(first, new DeferredAttemptError("checkpoint", Date.now(), "test restart")));
    const reopened = await Store.open(store.root);
    try {
      const next = new Scheduler(reopened);
      const resumed = new SwarmDriver(reopened, cfg, mock.fetcher, backend);
      const lease = next.claim(run, "after-restart")!;
      const c = next.capsule(lease);
      const restored = await resumed.execute(c, signal());
      assert.deepEqual(restored.artifact, output.artifact);
      let deferred: DeferredAttemptError | undefined;
      try { await resumed.verify(c, restored, signal()); }
      catch (error) { if (!(error instanceof DeferredAttemptError)) throw error; deferred = error; }
      assert.ok(deferred);
      assert.equal(invocations, 1);
      assert.ok(next.defer(lease, deferred));
      const retry = next.capsule(next.claim(run, "verifier-only")!);
      const result = await resumed.verify(retry, await resumed.execute(retry, signal()), signal());
      assert.ok(result.checks.every(check => check.verdict === "PASS"));
      const { state } = reopened.db.prepare("SELECT state FROM agent_closure_episodes").get()!;
      assert.equal((reopened.readArtifact(state) as any).retries, 1);
      assert.equal(invocations, 2);
      assert.equal(mock.bodies.length, 1);
    } finally { reopened.close(); }
  }, setup);
});

test("a committed readiness receipt survives interruption before seal", { skip: !supported }, async () => {
  const { SwarmDriver } = await import("../../src/harness/foundry/swarm/driver.ts");
  const { runTasks } = await import("../../src/harness/foundry/runtime.ts");
  const { DeferredAttemptError } = await import("../../src/harness/foundry/continuation.ts");
  const { localGitBackend } = await import("../../src/harness/foundry/swarm/workspace.ts");
  await fixture(async (store, cfg) => {
    let interrupted = false;
    const transaction = store.transaction.bind(store);
    store.transaction = action => {
      const result = transaction(action);
      if (!interrupted && store.db.prepare("SELECT 1 FROM events WHERE kind='closure.readiness.receipt'").get()) {
        interrupted = true;
        throw new DeferredAttemptError("checkpoint", Date.now(), "interrupt after durable readiness receipt");
      }
      return result;
    };
    const candidates: string[] = [];
    const mock = scripted([() => writeAndCheck("bad", 41), () => writeAndCheck("repaired", 42)]);
    const driver = new SwarmDriver(store, cfg, mock.fetcher, { ...localGitBackend,
      verifyCertified: async (...args) => {
        if (args[4].includes("isolated")) candidates.push(args[3].tree);
        return localGitBackend.verifyCertified!(...args);
      } });
    try {
      const run = await runTasks(store, [goal()], driver, { signal: signal() });
      assert.equal(run.status, "PASS");
    } finally { store.transaction = transaction; }
    assert.ok(interrupted);
    assert.equal(mock.bodies.length, 2);
    assert.equal(candidates.length, 2);
    assert.notEqual(candidates[0], candidates[1]);
  }, isolated);
});
