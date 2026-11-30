import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { test } from "node:test";
import { Scheduler } from "../../src/harness/foundry/scheduler.ts";
import { runSwarm } from "../../src/harness/foundry/swarm/host.ts";
import { writerNamespaceArgs } from "../../src/harness/foundry/swarm/process.ts";
import { discoverPinFloor, installPinTables, recordPinFloor, type PinFloor } from "../../src/harness/foundry/swarm/sharedPins.ts";
import { git } from "../../src/harness/foundry/swarm/workspace.ts";
import { fixture, reply, scripted, signal, task } from "./swarm-fixtures.ts";

const supported = process.platform === "linux" && spawnSync("unshare", [...writerNamespaceArgs,
  "/bin/sh", "-c", 'test "$$" -eq 1'], { stdio: "ignore" }).status === 0;

function files(project: string, entries: Record<string, string>): void {
  for (const [name, content] of Object.entries(entries)) {
    const path = join(project, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  execFileSync("git", ["-C", project, "add", "."]);
  execFileSync("git", ["-C", project, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "shared"]);
}

test("a tracked TypeScript barrel, target and RTL include are pinned for concurrent consumers", { skip: !supported }, async () => {
  const a = { ...task("a"), writeScope: ["a", "shared"], readScope: [] };
  const b = { ...task("b"), writeScope: ["b"], readScope: [] };
  await fixture(async (store, cfg) => {
    const attempts = new Map<string, number>();
    const fetcher = (async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      const name = JSON.parse(body.messages[1].content).task.id;
      const count = (attempts.get(name) ?? 0) + 1;
      attempts.set(name, count);
      if (name === "a" && count === 1) return reply("", [{
        id: "change-barrel", name: "write_file", arguments: { path: "shared/index.ts", content: "export const shared = false;" },
      }]);
      if (name === "a") {
        const tool = body.messages.find((message: any) => message.tool_call_id === "change-barrel");
        assert.match(JSON.parse(tool.content).error, /protected tool path/);
      }
      return reply("summary");
    }) as typeof fetch;
    const result = await runSwarm(store, [a, b], signal(), undefined, fetcher) as any;
    assert.equal(result.status, "PASS");
    const pin = store.db.prepare("SELECT receipt FROM shared_pin_floors WHERE run=? AND family=''").get(result.id)!;
    const floor = store.readArtifact(pin.receipt) as unknown as PinFloor;
    for (const path of ["shared/index.ts", "shared/value.ts", "shared/wire.svh"]) {
      assert.deepEqual(floor.pins.find(pin => pin.path === path)?.consumers.map(entry => entry.task), ["a", "b"]);
    }
    assert.deepEqual(floor.serial, []);
  }, spec => {
    spec.sharedContractPins = { paths: [], includeRoots: ["shared"] };
    spec.checks.behavior.argv = [process.execPath, "-e", "process.exit(0)"];
    files(spec.project, {
      "tsconfig.json": '{"compilerOptions":{"baseUrl":".","paths":{"@common/*":["shared/*"]}}}',
      "a/work.ts": 'import { value } from "@common/index";\nexport const first = value;',
      "b/work.ts": 'export { value } from "../shared/index";',
      "shared/index.ts": 'export { value } from "./value.js";',
      "shared/value.ts": 'export const value = true;',
      "a/bus.sv": '`include "wire.svh"\n',
      "b/bus.sv": '`include "wire.svh"\n',
      "shared/wire.svh": 'parameter WIDTH = 3;\n',
    });
  });
});

test("an unresolved local reference serializes its potential writer only", async () => {
  await fixture(async (store, cfg) => {
    const tasks = ["consumer", "core", "unrelated"].map(id => ({ ...task(id), writeScope: [id], readScope: [] }));
    const scan = await discoverPinFloor((args, max) => git(cfg, cfg.spec.project, args, signal(), undefined, max),
      cfg.baseCommit, tasks, { paths: [] });
    assert.deepEqual(scan.serial, [["consumer", "core"]]);
    const scheduler = new Scheduler(store);
    const run = scheduler.start(tasks);
    installPinTables(store);
    store.transaction(() => recordPinFloor(store, run, "", 1, scan));
    const active = scheduler.claimMany(run, "owner", 3).map(lease => lease.taskId);
    assert.equal(active.length, 2);
    assert.ok(active.includes("unrelated"));
  }, spec => files(spec.project, {
    "consumer/imports.ts": 'import "../core/unknown";',
    "core/item.ts": 'export const x = 1;',
    "unrelated/item.ts": 'export const y = 2;',
  }));
});

test("pin eviction preserves in-scope edits, invalidates receipts, and joins two workers behind one owner",
  { skip: !supported }, async () => {
    const { DeferredAttemptError } = await import("../../src/harness/foundry/continuation.ts");
    const { applySharedPinRecovery, stageSharedPinRecovery } = await import("../../src/harness/foundry/swarm/pinRecovery.ts");
    const { LocalGitHands } = await import("../../src/harness/foundry/swarm/workspace.ts");
    const { SessionJournal } = await import("../../src/harness/foundry/swarm/session.ts");
    await fixture(async (store, cfg) => {
      const target = "shared/index.ts";
      const tasks = ["a", "b"].map(id => ({ ...task(id), writeScope: [id, "shared"], readScope: [] }));
      const scheduler = new Scheduler(store);
      const journal = new SessionJournal(store);
      const run = scheduler.start(tasks);
      let retired: ReturnType<Scheduler["capsule"]> | undefined;
      const receipts: string[] = [];
      for (let i = 0; i < tasks.length; i++) {
        const lease = scheduler.claim(run, "fixture")!;
        const c = scheduler.capsule(lease);
        const hands = new LocalGitHands(store, cfg, c, cfg.spec.agents.coder, signal());
        await hands.tool({ id: "evict", name: "write_file", arguments: { path: target, content: "export const pin = 'evicted';\n" } });
        await hands.tool({ id: "keep", name: "write_file", arguments: { path: c.task.id + "/kept.ts", content: "export const kept = 1;\n" } });
        const patchHash = await hands.snapshot();
        await hands.dispose();
        const thread = journal.open(c, { history: [{ role: "user", content: "started" }], patchHash,
          turns: 0, toolCalls: 2, pending: null, output: null, feedbackHash: null, contextLimit: 32768 });
        journal.checkpoint(thread, "fixture", { patchHash });
        receipts.push(journal.receipt(c, { obsolete: c.task.id }));
        if (i === 0) scheduler.defer(lease, new DeferredAttemptError("checkpoint", Date.now() + 4000, "fixture pause"));
        else retired = c;
      }
      const tree = (await git(cfg, cfg.spec.project, ["rev-parse", cfg.baseCommit + "^{tree}"], signal())).trim();
      const floor = await discoverPinFloor((args, max) => git(cfg, cfg.spec.project, args, signal(), undefined, max),
        tree, tasks, cfg.spec.sharedContractPins!);
      const staged = await stageSharedPinRecovery(store, cfg, run, 1, floor, signal());
      assert.equal(staged.owners.length, 1);
      assert.equal(staged.recoveries.length, 2);
      const owner = staged.owners[0].task.id;
      store.transaction(() => applySharedPinRecovery(store, run, "fixture", 1, floor, staged, true));
      assert.throws(() => journal.assertLease(retired!), /stale agent lease/);
      assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE run=? AND error='pin_eviction_pending'").get(run)!.n, 2);

      const turns = new Map<string, number>();
      const fetcher = (async (_url: any, init: any) => {
        const body = JSON.parse(init.body);
        const id = JSON.parse(body.messages[1].content).task.id;
        const turn = (turns.get(id) ?? 0) + 1;
        turns.set(id, turn);
        if (id === owner && turn === 1) return reply("", [
          { id: "wrong-pin", name: "write_file", arguments: { path: "shared/forbidden.ts", content: "wrong" } },
          { id: "correct-pin", name: "write_file", arguments: { path: target, content: "export const pin = 'owner';\n" } },
        ]);
        if (id === owner) {
          const denied = body.messages.find((m: any) => m.tool_call_id === "wrong-pin");
          assert.match(JSON.parse(denied.content).error, /outside task authority/);
          return reply("pin ready");
        }
        assert.equal(store.db.prepare("SELECT status FROM tasks WHERE run=? AND id=?").get(run, owner)!.status, "PASS");
        if (turn === 1) {
          assert.ok(body.messages.some((m: any) => m.role === "user" && m.content.includes("pin_revision")));
          return reply("", [
            { id: "retained", name: "read_file", arguments: { path: id + "/kept.ts" } },
            { id: "rebound", name: "read_file", arguments: { path: target } },
          ]);
        }
        const retained = body.messages.find((m: any) => m.tool_call_id === "retained");
        const rebound = body.messages.find((m: any) => m.tool_call_id === "rebound");
        assert.match(retained.content, /kept/);
        assert.match(rebound.content, /owner/);
        assert.doesNotMatch(rebound.content, /evicted/);
        return reply("done");
      }) as typeof fetch;
      const result = await runSwarm(store, [], signal(), run, fetcher) as any;
      assert.equal(result.status, "PASS");
      for (const receipt of receipts)
        assert.equal(store.db.prepare("SELECT 1 FROM agent_receipts WHERE run=? AND hash=?").get(run, receipt), undefined);
      assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM shared_pin_owners WHERE run=? AND evidence IS NOT NULL").get(run)!.n, 1);
    }, spec => {
      spec.sharedContractPins = { paths: [], owners: [{ path: "shared/index.ts", agent: "coder", check: "behavior" }] };
      spec.checks.behavior.argv = [process.execPath, "-e", "process.exit(0)"];
      files(spec.project, {
        "a/work.ts": 'import { pin } from "../shared/index";',
        "b/work.ts": 'import { pin } from "../shared/index";',
        "shared/index.ts": "export const pin = 'base';\n",
      });
    });
  });
