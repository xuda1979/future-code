import assert from "node:assert/strict";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { Scheduler } from "../../src/harness/foundry/scheduler.ts";
import { runSwarm } from "../../src/harness/foundry/swarm/host.ts";
import { assertMacWorkspaceClosed, otherAccountProcesses } from "../../src/harness/foundry/swarm/macWriter.ts";
import { LocalGitHands } from "../../src/harness/foundry/swarm/workspace.ts";
import { fixture, reply, scripted, signal, task } from "./swarm-fixtures.ts";

test("the dedicated account census includes reparented and changed-effective-UID writers", () => {
  const text = "1 0 0 0\n9 1 5001 5001\n10 9 5001 5001\n11 10 5001 5001\n12 1 5001 5001\n13 1 0 5001\n14 1 5002 5002";
  assert.deepEqual(otherAccountProcesses(text, 10, 11, 5001), [12, 13]);
  assert.throws(() => otherAccountProcesses(text + "\nmalformed", 10, 11, 5001), /incomplete process census/);
  assert.throws(() => otherAccountProcesses(text, 99, 11, 5001), /controller account changed/);
});

const mac = process.platform === "darwin" && process.env.FUTURE_CODE_TEST_MACOS_WRITER === "1";
test("a dedicated macOS account certifies a closed candidate and quarantines detached writers", { skip: !mac }, async () => {
  await fixture(async (store, cfg) => {
    const containment = cfg.writerContainment;
    assert.ok(containment?.kind === "macos_exclusive");
    const goal = { ...task(), closure: { hardGoalPredicateId: "behavior" } };
    const mock = scripted([() => reply("", [
      { name: "write_file", arguments: { path: "src/a.txt", content: "42\n" } },
      { name: "run_check", arguments: { name: "behavior" } },
    ])]);
    const accepted = await runSwarm(store, [goal], signal(), undefined, mock.fetcher) as any;
    assert.equal(accepted.status, "PASS");
    const scheduler = new Scheduler(store);
    const run = scheduler.start([goal]);
    const lease = scheduler.claim(run, "test")!;
    const hands = new LocalGitHands(store, cfg, scheduler.capsule(lease), cfg.spec.agents.coder, signal());
    const root = await hands.ready();
    const handle = openSync(join(root, "src/a.txt"), "r+");
    try { assert.throws(() => assertMacWorkspaceClosed(containment, root), /handle census/); }
    finally { closeSync(handle); }
    try {
      await assert.rejects(hands.check("detached"), /detached process still owns the writer account/);
      await assert.rejects(hands.certify(), /writer closure/);
    } finally {
      const marker = join(root, "writer.pid");
      if (existsSync(marker)) {
        process.kill(Number(readFileSync(marker, "utf8")), "SIGKILL");
        await delay(120);
      }
      await hands.dispose();
    }
    assert.ok(existsSync(root));
    assert.ok(store.db.prepare("SELECT 1 FROM events WHERE kind='swarm.writer.quarantine' AND run=?").get(run));
    // The fixture has killed its known child. Clean its quarantined directory.
    const { git } = await import("../../src/harness/foundry/swarm/workspace.ts");
    await git(cfg, cfg.spec.project, ["worktree", "remove", "--force", root], signal());
    const { rmSync } = await import("node:fs");
    const { dirname } = await import("node:path");
    rmSync(dirname(root), { recursive: true, force: true });
  }, spec => {
    spec.verification = { parallelism: 1, writerMacOSUid: process.getuid!() };
    spec.agents.coder.completionPolicy = "hard-goal-handoff";
    const child = "const fs=require('node:fs');fs.writeFileSync('writer.pid',String(process.pid));setTimeout(()=>{},20000)";
    spec.checks.detached = { replaySafe: true, argv: [process.execPath, "-e",
      "const fs=require('node:fs');require('node:child_process').spawn(process.execPath,['-e'," +
      JSON.stringify(child) + "],{detached:true,stdio:'inherit'}).unref();" +
      "const timer=setInterval(()=>{if(fs.existsSync('writer.pid'))clearInterval(timer)},5)"] };
    spec.agents.coder.diagnostics = ["detached"];
  });
});
