import assert from "node:assert/strict";
import { test } from "node:test";
import { readCrystalNode } from "../../src/harness/long-project/crystallization/state.ts";
import { chooseCrystalAction, localRepairAdvantage, priceForecast, type Forecast } from "../../src/harness/long-project/crystallization/policy.ts";
import type { SwarmSpec } from "../../src/harness/foundry/swarm/config.ts";
import { validateSwarmTasks } from "../../src/harness/foundry/swarm/config.ts";
import { handleSwarm } from "../../src/harness/foundry/swarm/cli.ts";
import { runSwarm } from "../../src/harness/foundry/swarm/host.ts";
import { decodeSpawnChildren } from "../../src/harness/foundry/swarm/spawn.ts";
import { inheritCrystalRecovery } from "../../src/harness/long-project/crystallization/bindings.ts";
import { fixture, reply, scripted, signal, spec, task } from "./swarm-fixtures.ts";

const source = (id: string, path: string) => ({ id, name: "read_file", arguments: { path } });
const list = (id: string) => ({ id, name: "list_files", arguments: {} });
const check = { id: "diagnose", name: "run_check", arguments: { name: "incremental" } };
const write = (content: string) => ({ id: "write", name: "write_file", arguments: { path: "src/a.txt", content } });
const binding = { focus: ["src/a.txt"], check: "incremental", estimatedCheckMs: 200 };
const bodyResult = (body: any, id: string) => JSON.parse(body.messages.find((message: any) => message.tool_call_id === id).content);
const setup = (s: SwarmSpec, mode: "shadow" | "enforce") => {
  s.crystallization = { mode, scopeTurns: 1 };
  s.checks.incremental = { argv: [process.execPath, "-e",
    "const fs=require('node:fs');if(fs.readFileSync('src/a.txt','utf8').trim()==='0')process.exit(9);"], replaySafe: true };
  s.agents.coder.diagnostics = ["incremental"];
  s.agents.coder.tools.push("search_files");
  s.recipe.parallelism = 1;
  s.agents.prerequisite = { ...s.agents.coder, checks: ["preparation"], diagnostics: ["incremental"] };
  s.checks.preparation = { argv: [process.execPath, "-e", "process.exit(0)"], replaySafe: true };
};
const job = () => ({ ...task("a", ["b"]), crystallization: { ...binding, edges: [
  { dependency: "b", path: "src/b.txt", exitCode: 9 },
] } });

test("discounted risk and continuation use separate accounting", () => {
  const estimate: Forecast = { action: "expand", tokens: 10, verifyMs: 500, continuation: 40,
    delayed: [{ kind: "rework", probability: 0.2, cost: 100, after: 2 }] };
  const price = { gamma: 0.5, tokensPerSecond: 20 };
  const value = priceForecast(estimate, price);
  assert.equal(value.immediate, 20);
  assert.equal(value.long, 5);
  assert.equal(value.value, 45);
  assert.equal(chooseCrystalAction([{ ...estimate, action: "defer" }, estimate], price).winner.action, "defer");
});

test("scope config is pinned and child delegation stays inside the parent's focus", () => {
  const s = spec("fixture"); setup(s, "enforce");
  s.supervision = { reportEveryMs: 100, checkpointEveryMs: 1000,
    dynamicDAG: { maxChildrenPerTask: 2, maxDepth: 2, maxSpawnedTasks: 4 } };
  assert.throws(() => validateSwarmTasks(s, [{ ...job(), dependencies: [] }]), /dependency scope/);
  assert.throws(() => validateSwarmTasks(s, [{ ...job(), crystallization: { ...binding, focus: ["other"] } }]), /read scope/);
  const child = { ...task("child"), writeScope: ["src/a.txt"], readScope: ["src/b.txt"] };
  delete (child as Partial<typeof child>).dependencies;
  assert.throws(() => decodeSpawnChildren(s, job(), [child]), /exceeds parent/);
  const narrowed = decodeSpawnChildren(s, job(), [{ ...child, readScope: [] }]);
  assert.deepEqual(narrowed[0]!.crystallization, binding);
});

test("replacement plans inherit the pinned check and stable focus without granting new edges", () => {
  const s = spec("fixture"); setup(s, "enforce");
  const old = job(), proposed = task("a", ["b"]);
  const replacement = inheritCrystalRecovery(s, [old], [proposed])[0]!;
  assert.deepEqual(replacement.crystallization, old.crystallization);
  assert.throws(() => inheritCrystalRecovery(s, [old], [{ ...proposed, writeScope: ["src/b.txt"] }]), /pinned crystallization predecessor/);
  assert.throws(() => inheritCrystalRecovery(s, [old], [old]), /cannot author/);
  assert.equal(inheritCrystalRecovery(s, [old], [{ ...proposed, dependencies: [] }])[0]!.crystallization?.edges, undefined);
});

test("restricted source scope preserves the dispatched prefix after a diagnostic failure", async () => {
  await fixture(async store => {
    let prefix: any[];
    const mock = scripted([
      () => reply("prerequisite ready"),
      () => reply("", [list("initial-list"), source("premature", "src/b.txt"),
        { id: "initial-search", name: "search_files", arguments: { query: "0" } }]),
      body => {
        prefix = body.messages;
        assert.deepEqual(bodyResult(body, "initial-list").files, ["src/a.txt"]);
        assert.match(bodyResult(body, "premature").error, /crystallization scope/);
        assert.deepEqual(bodyResult(body, "initial-search").matches.map((match: any) => match.path), ["src/a.txt"]);
        return reply("", [check]);
      },
      body => {
        assert.equal(bodyResult(body, check.id).code, 9);
        assert.deepEqual(body.messages.slice(0, prefix.length), prefix);
        return reply("", [source("dependency-read", "src/b.txt"), list("restricted-list")]);
      },
      body => {
        assert.deepEqual(body.messages.slice(0, prefix.length), prefix);
        assert.match(bodyResult(body, "dependency-read").error, /crystallization scope/);
        assert.deepEqual(bodyResult(body, "restricted-list").files, ["src/a.txt"]);
        return reply("", [write("42\n")]);
      },
      body => {
        assert.ok(body.messages.some((m: any) => m.role === "user" && m.content.includes('"reason":"crystallization"')));
        return reply("candidate ready");
      },
    ]);
    const result = await runSwarm(store, [{ ...task("b"), agent: "prerequisite" }, job()], signal(), undefined, mock.fetcher) as any;
    assert.equal(result.status, "PASS");
    const node = readCrystalNode(store, result.id, "a")!;
    assert.equal(node.mark, "FROZEN");
    assert.deepEqual(node.dependencies, ["b"]);
    assert.equal(node.state?.checks, 2);
    assert.equal(node.state?.failures, 1);
    assert.equal(node.state?.grant, null);
    const query = await handleSwarm(["crystallization", "--task", "a", "--run", result.id, "--root", store.root]) as any;
    assert.equal(query.node.evidence, node.evidence);
    assert.equal(query.rootDecidability, 0);
  }, s => setup(s, "enforce"));
});

test("price classes normalize to uncached input and local repair pays for the 8-second check", () => {
  const priced = priceForecast({ action: "verify", tokens: 0, verifyMs: 1000, prefillMs: 500, continuation: 0,
    delayed: [], billedTokens: { uncachedInput: 100, hit: 200, write: 50, output: 25 } }, {
    gamma: .99, tokensPerSecond: 50, prefillTokensPerSecond: 20,
    pricing: { currency: "USD", version: "fixture", uncachedInput: 1e-6, hit: 0.25e-6, write: 2e-6, output: 4e-6 },
  });
  assert.equal(priced.immediate, 410);
  const benefit = localRepairAdvantage(.99, .1, 12000, 4500);
  assert.ok(Math.abs(benefit - 730.62) < 1e-9);
  assert.ok(8 * 50 < benefit && 16 * 50 > benefit);
});

test("independent failure rolls provisional evidence back before the replacement lease", async () => {
  await fixture(async store => {
    const mock = scripted([
      () => reply("", [write("41\n")]), () => reply("premature candidate"),
      body => {
        assert.ok(body.messages.some((m: any) => m.role === "user" && m.content.includes('"repairRequired":true')));
        return reply("", [write("42\n")]);
      },
      () => reply("repaired candidate"),
    ]);
    const result = await runSwarm(store, [{ ...task(), crystallization: binding }], signal(), undefined, mock.fetcher) as any;
    assert.equal(result.status, "PASS");
    const node = readCrystalNode(store, result.id, "a")!;
    assert.equal(node.fence, 2); assert.equal(node.mark, "FROZEN");
    assert.equal(node.state?.rework, 1);
    assert.equal(node.state?.invalidations, 1);
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM agent_events WHERE run=? AND kind='crystallization.rollback'").get(result.id)!.n, 1);
  }, s => setup(s, "enforce"));
});

test("shadow records the check forecast without filtering source or executing it", async () => {
  await fixture(async store => {
    const mock = scripted([
      () => reply("", [list("all")]),
      body => {
        assert.deepEqual(bodyResult(body, "all").files, ["src/a.txt", "src/b.txt"]);
        return reply("", [write("42\n")]);
      },
      body => {
        assert.ok(body.messages.every((m: any) => !m.content?.includes('"reason":"crystallization"')));
        return reply("candidate ready");
      },
    ]);
    const result = await runSwarm(store, [{ ...task(), crystallization: binding }], signal(), undefined, mock.fetcher) as any;
    assert.equal(result.status, "PASS");
    const node = readCrystalNode(store, result.id, "a")!;
    assert.equal(node.state?.checks, 0);
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM agent_events WHERE run=? AND kind='crystallization.verify'").get(result.id)!.n, 1);
  }, s => setup(s, "shadow"));
});

test("a pinned deterministic failure adds a same-input constraint and admits a changed candidate", async () => {
  await fixture(async store => {
    const mock = scripted([
      () => reply("", [check]),
      () => reply("", [{ ...check, id: "unchanged" }]),
      body => {
        assert.match(bodyResult(body, "unchanged").error, /already failed on these exact inputs/);
        return reply("", [write("42\n"), { ...check, id: "changed" }]);
      },
      body => {
        assert.equal(bodyResult(body, "changed").code, 0);
        return reply("candidate ready");
      },
    ]);
    const result = await runSwarm(store, [{ ...task(), crystallization: binding }], signal(), undefined, mock.fetcher) as any;
    assert.equal(result.status, "PASS");
    const node = readCrystalNode(store, result.id, "a")!;
    assert.equal(node.state?.checks, 2);
    assert.equal(node.state?.failures, 1);
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM agent_events WHERE run=? AND kind='crystallization.constraint'").get(result.id)!.n, 1);
  }, s => { setup(s, "enforce"); s.checks.incremental.candidateDefectExitCodes = [9]; });
});
