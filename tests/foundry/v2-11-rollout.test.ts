import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { integrateSwarm, runSwarm } from "../../src/harness/foundry/swarm/host.ts";
import { objectiveStatus, superviseSwarm } from "../../src/harness/foundry/swarm/supervisor.ts";
import { executable } from "../../src/harness/foundry/swarm/config.ts";
import { integratedHygiene } from "../../src/harness/foundry/swarm/repositoryEvidence.ts";
import { assertTypeScriptSlots } from "../../src/harness/foundry/swarm/typescriptSlots.ts";
import { fixture, reply, scripted, signal, task } from "./swarm-fixtures.ts";

function tracked(repo: string, path: string, content: string): void {
  const target = join(repo, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "fixture"]);
}
const editA = { name: "write_file", arguments: { path: "src/a.txt", content: "42\n" } };

test("intake freezes a selected behavior only after the pending assessment has been resolved", async () => {
  await fixture(async store => {
    const tasks = [task()];
    const input = { id: "format", goal: "Select the output format", tasks };
    const mode = "interactive" as const;
    const pending = await superviseSwarm(store, { ...input, intake: { mode, gaps: [{
      id: "format", question: "Which output is expected?",
      choices: [
        { id: "decimal", behavior: "Write decimal output", paths: ["src/a.txt"], check: "behavior" },
        { id: "hex", behavior: "Write hexadecimal output", paths: ["src/a.txt"], check: "behavior" },
      ],
    }] } }, signal()) as any;
    assert.equal(pending.state, "PENDING_INTAKE");
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM runs").get()!.n, 0);
    assert.equal((objectiveStatus(store, input.id) as any).intake.gaps[0].id, "format");
    const mock = scripted([body => {
      assert.match(body.messages[1].content, /Write decimal output/);
      return reply("", [editA]);
    }, () => reply("done")]);
    const resumed = await superviseSwarm(store, { ...input, intake: { mode, answers: { format: "decimal" } } },
      signal(), undefined, mock.fetcher) as any;
    assert.equal(resumed.status, "PASS");
    assert.equal(resumed.objective.state, "COMPLETE");
    assert.ok(store.db.prepare("SELECT receipt FROM swarm_intake_revisions WHERE objective=? AND revision=0").get(input.id));
  }, spec => { spec.intake = { defaults: [] }; });
});

test("compact repair keeps the primary prefix, stages its edit, and still earns independent acceptance", async () => {
  await fixture(async store => {
    let prefix: any;
    const mock = scripted([
      body => {
        prefix = body.messages[0];
        return reply("", [{ name: "run_check", arguments: { name: "behavior" } }]);
      },
      body => {
        assert.equal(body.model, "compact-fixture");
        assert.deepEqual(body.tools, []);
        assert.equal(body.messages.length, 2);
        return reply(JSON.stringify({ oldText: "0", newText: "42" }));
      },
      body => {
        assert.deepEqual(body.messages[0], prefix);
        assert.ok(body.messages.some((message: any) => message.role === "user" && message.content.includes("compact_result")));
        return reply("done");
      },
    ]);
    const result = await runSwarm(store, [task()], signal(), undefined, mock.fetcher) as any;
    assert.equal(result.status, "PASS");
    assert.equal(mock.bodies.length, 3);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM agent_events WHERE kind='compact.effect'").get()!.n, 1);
  }, spec => {
    spec.agents.compact = { ...spec.agents.coder, model: "compact-fixture" };
    spec.compactRouting = { agent: "compact", check: "behavior", path: "src/a.txt", priceVersion: "fixture" };
  });
});

test("capability search returns a correlated result and rejects stale versions before effects", async () => {
  await fixture(async store => {
    let card: any;
    const mock = scripted([
      () => reply("", [{ id: "lookup", name: "search_capabilities", arguments: { query: "inspect" } }]),
      body => {
        const response = body.messages.find((message: any) => message.tool_call_id === "lookup");
        const cards = JSON.parse(response.content).cards;
        assert.equal(cards.length, 1);
        card = cards[0];
        return reply("", [{ id: "stale", name: "invoke_capability", arguments: {
          name: card.name, version: "old", binding: card.binding, input: {},
        } }]);
      },
      body => {
        const error = body.messages.find((message: any) => message.tool_call_id === "stale");
        assert.match(JSON.parse(error.content).error, /does not match an admitted card/);
        return reply("", [{ id: "use", name: "invoke_capability", arguments: {
          name: card.name, version: card.version, binding: card.binding, input: {},
        } }, editA]);
      },
      body => {
        const response = body.messages.find((message: any) => message.tool_call_id === "use");
        assert.equal(JSON.parse(response.content).result.ok, true);
        return reply("done");
      },
    ]);
    const result = await runSwarm(store, [task()], signal(), undefined, mock.fetcher) as any;
    assert.equal(result.status, "PASS");
  }, spec => {
    const adapter = `const fs=require('node:fs');const q=JSON.parse(fs.readFileSync(0,'utf8'));
      console.log(JSON.stringify({schema:1,key:q.key,inputHash:q.inputHash,status:'CONFIRMED',result:{ok:true}}));`;
    spec.operations = { schema: 1, namespace: "fixture", resources: {}, timeoutMs: 2000, maxBytes: 65536,
      pollMs: 10, maxModelRequests: 20, maxModelRequestBytes: 1_000_000,
      capabilities: { inspect: { adapter: { argv: [process.execPath, "-e", adapter] }, effect: "read",
        input: { type: "object", properties: {} }, catalog: { version: "rev1", summary: "Inspect the authorized source", paths: ["src/a.txt"] } } } };
    spec.capabilityBroker = { maxCards: 5, maxRefreshes: 2 };
    spec.agents.coder.tools.push("search_capabilities", "invoke_capability");
    spec.agents.coder.capabilities = ["inspect"];
  });
});

for (const mode of ["report-only", "enforce"] as const) {
  test(`integrated layout ${mode} binds the approved Git policy and actual candidate tree`, async () => {
    await fixture(async store => {
      const mock = scripted([() => reply("", [editA, { name: "write_file", arguments: { path: "notes/new.bin", content: "data" } }]),
        () => reply("done")]);
      const result = await runSwarm(store, [{ ...task(), writeScope: ["src/a.txt", "notes"] }], signal(), undefined, mock.fetcher) as any;
      assert.equal(result.status, "PASS");
      if (mode === "enforce") {
        await assert.rejects(integrateSwarm(store, result.id, signal()), /new or worsened tracked layout/);
      } else {
        const integration = await integrateSwarm(store, result.id, signal());
        const layout = store.readArtifact(integration.layoutHash!) as any;
        assert.equal(layout.candidate_tree, integration.tree);
        assert.ok(layout.regressions.some((item: any) => item.path === "notes/new.bin"));
      }
    }, spec => {
      tracked(spec.project, "config/layout.json", JSON.stringify({ schemaVersion: 1, rootAllowlist: [],
        directoryRules: [{ prefix: "src/", role: "test", extensions: [".txt"], maxBytes: 64 },
          { prefix: "config/", role: "policy", extensions: [".json"], maxBytes: 8192 },
          { prefix: "", role: "unassigned", extensions: [], maxBytes: 0 }],
        exceptions: [], allowedImports: [] }));
      spec.layout = { mode, runner: { argv: [executable("python3"), resolve("scripts/layout-report.py")] } };
    });
  });
}

test("TypeScript slots preserve mapped AST parentage as well as bytes", async () => {
  const original = Buffer.from("const π = c + a * b;\n");
  const startByte = original.indexOf("a * b");
  const endByte = startByte + "a * b".length;
  const delta = (replacement: string) =>
    Buffer.concat([original.subarray(0, startByte), Buffer.from(replacement), original.subarray(endByte)]);
  const slot = { name: "formula", startByte, endByte, nodeType: "BinaryExpression" };
  await assertTypeScriptSlots("formula.ts", original, delta("2 * 3"), [{ ...slot, replacement: "2 * 3" }]);
  await assert.rejects(assertTypeScriptSlots("formula.ts", original, delta("a + b"), [{ ...slot, replacement: "a + b" }]),
    /slot|parentage/);
});

test("integrated reachability rejects an unrooted cycle while keeping leaf verification separate", async () => {
  await fixture(async store => {
    const mock = scripted([() => reply("", [
      editA,
      { name: "write_file", arguments: { path: "unused/a.ts", content: 'import "./b"; export const a = 1;' } },
      { name: "write_file", arguments: { path: "unused/b.ts", content: 'import "./a"; export const b = 1;' } },
      { name: "write_file", arguments: { path: "src/root.ts", content: 'export {}; function deadPrivate() { return 0; }' } },
    ]), () => reply("done")]);
    const result = await runSwarm(store, [{ ...task(), writeScope: ["src/a.txt", "src/root.ts", "unused"] }],
      signal(), undefined, mock.fetcher) as any;
    assert.equal(result.status, "PASS");
    await assert.rejects(integrateSwarm(store, result.id, signal()), /source hygiene policy/);
    const rows = store.db.prepare("SELECT DISTINCT report FROM swarm_hygiene_candidates").all();
    assert.equal(rows.length, 1);
    const report = store.readArtifact(rows[0].report) as any;
    assert.deepEqual(report.findings.filter((item: any) => item.kind === "unrooted_file").flatMap((item: any) => item.paths).sort(),
      ["unused/a.ts", "unused/b.ts"]);
    assert.ok(report.findings.some((item: any) => item.kind === "dead_private_symbol" && item.detail === "deadPrivate"));
  }, spec => {
    tracked(spec.project, "src/root.ts", "export const root = 1;");
    spec.retrieval = { exactPathHints: true, index: { roots: ["src/root.ts"], maxIndexedSources: 40, hygiene: "enforce" } };
  });
});

test("historical clone fixtures retain exact bytes and produce scoped, blob-bound dispositions", async () => {
  const root = new URL("../fixtures/first-commit-clones/", import.meta.url);
  const inventory = JSON.parse(readFileSync(new URL("inventory.json", root), "utf8")) as {
    schema: number; sourceCommit: string; files: { name: string; source: string; bytes: number; sha256: string }[];
  };
  const expected = ["arm.mjs", "arm-v2.mjs", "run-review.mjs", "run-review-v2.mjs"];
  assert.equal(inventory.schema, 1);
  assert.equal(inventory.sourceCommit, "3bf935f3bf757076d48613a8ea5c87cb0d325989");
  assert.deepEqual(inventory.files.map(row => row.name), expected);
  assert.equal(inventory.files.reduce((total, row) => total + row.bytes, 0), 23752);
  for (const row of inventory.files) {
    assert.equal(row.source, "experiments/first-commit-20261111/" + row.name);
    const bytes = readFileSync(new URL(row.name, root));
    assert.equal(bytes.length, row.bytes);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), row.sha256);
  }
  await fixture(async store => {
    const { loadSwarm } = await import("../../src/harness/foundry/swarm/host.ts");
    const repo = loadSwarm(store).spec.project;
    for (const name of expected) tracked(repo, "src/" + name, readFileSync(new URL(name, root), "utf8"));
    const small = "export function load() { return 42; }\n";
    tracked(repo, "src/small.mjs", small);
    tracked(repo, "src/small-peer.mjs", small);
    const git = async (args: string[], maxBuffer = 64 * 1024) =>
      execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer });
    const base = (await git(["rev-parse", "HEAD"])).trim();
    const touched = ["src/arm.mjs", "src/run-review.mjs", "src/small.mjs"];
    for (const path of touched) tracked(repo, path, readFileSync(join(repo, path), "utf8") + "\n// Scope fixture\n");
    const candidate = (await git(["rev-parse", "HEAD"])).trim();
    const report = await integratedHygiene(git, base, candidate,
      { roots: touched, maxIndexedSources: 20, hygiene: "enforce" },
      touched.map((path, i) => ({ task: { ...task(), id: "clone-" + i, writeScope: [path] }, changed: [path] })), []);
    for (const pair of [["src/arm-v2.mjs", "src/arm.mjs"], ["src/run-review-v2.mjs", "src/run-review.mjs"]]) {
      const finding = report.findings.find(item => JSON.stringify(item.paths) === JSON.stringify(pair));
      assert.equal(finding?.kind, "out_of_scope_clone_peer");
      assert.equal(finding.blocking, false);
      assert.deepEqual(finding.matches?.map(match => match.version), ["base", "candidate"]);
      for (const match of finding.matches!) {
        assert.ok(10 * match.intersection >= 4 * match.totalTokens);
        for (const [i, span] of match.spans.entries()) {
          assert.match(span.tokenDigest, /^[a-f0-9]{64}$/);
          const commit = match.version === "base" ? base : candidate;
          assert.equal(span.blob, (await git(["rev-parse", commit + ":" + pair[i]])).trim());
        }
      }
    }
    assert.ok(!report.findings.some(item => item.paths.includes("src/small-peer.mjs")));
  });
});

test("accepted objective recipes bind typed original fields with a normal fallback for rejected inputs", async () => {
  const { loadSwarm } = await import("../../src/harness/foundry/swarm/host.ts");
  const { registerMilestoneRecipe } = await import("../../src/harness/foundry/swarm/milestoneRecipes.ts");
  await fixture(async store => {
    const original = [task()];
    const first = scripted([() => reply("", [editA]), () => reply("done")]);
    const source = await superviseSwarm(store, { id: "seed-recipe", goal: "verify the original workflow", tasks: original },
      signal(), undefined, first.fetcher) as any;
    assert.equal(source.status, "PASS");
    await registerMilestoneRecipe(store, loadSwarm(store), {
      schema: 1, id: "first", family: "followon", sourceObjective: "seed-recipe",
      adapterPaths: ["src/b.txt"], invariantPaths: [], dryCheck: "behavior",
      slots: [{ name: "value", task: "a", kind: "input", field: "value", schema: { type: "integer", minimum: 1 } }],
    }, signal());
    const variant = scripted([body => {
      const current = JSON.parse(body.messages[1].content).task;
      assert.equal(current.input.value, 43);
      assert.match(current.recipeVariant, /^[0-9a-f]{64}$/);
      return reply("", [editA]);
    }, () => reply("done")]);
    const second = await superviseSwarm(store, { id: "variant-case", goal: "verified follow-on", tasks: original,
      recipe: { family: "followon", inputs: { value: 43 } } }, signal(), undefined, variant.fetcher) as any;
    assert.equal(second.status, "PASS");
    const fallback = scripted([body => {
      const current = JSON.parse(body.messages[1].content).task;
      assert.equal(current.input.value, 42);
      assert.equal(current.recipeVariant, undefined);
      return reply("", [editA]);
    }, () => reply("done")]);
    const third = await superviseSwarm(store, { id: "fallback-case", goal: "ordinary scoped work", tasks: original,
      recipe: { family: "followon", inputs: { value: 0 } } }, signal(), undefined, fallback.fetcher) as any;
    assert.equal(third.status, "PASS");
    const narrow = [{ ...task(), goal: "Use the current narrow contract", writeScope: ["src/a.txt"] }];
    const ordinary = scripted([body => {
      const current = JSON.parse(body.messages[1].content).task;
      assert.equal(current.goal, narrow[0].goal);
      assert.deepEqual(current.writeScope, narrow[0].writeScope);
      assert.equal(current.recipeVariant, undefined);
      return reply("", [editA]);
    }, () => reply("done")]);
    const outsideContract = await superviseSwarm(store, { id: "narrow-fallback", goal: "verify the narrower objective", tasks: narrow,
      recipe: { family: "followon", inputs: { value: 44 } } }, signal(), undefined, ordinary.fetcher) as any;
    assert.equal(outsideContract.status, "PASS");
  });
});

test("a declared TypeScript recipe stages exact source slots and fences unrelated writes", async () => {
  const { loadSwarm } = await import("../../src/harness/foundry/swarm/host.ts");
  const { registerMilestoneRecipe } = await import("../../src/harness/foundry/swarm/milestoneRecipes.ts");
  const file = "src/model.ts";
  const original = "export const result = 1 + 2;\n";
  const startByte = original.indexOf("1 + 2");
  await fixture(async store => {
    const tasks = [{ ...task(), writeScope: [file], readScope: [] }];
    const source = await superviseSwarm(store, { id: "seed-slot", goal: "verify a declarative file stage", tasks },
      signal(), undefined, scripted([() => reply("done")]).fetcher) as any;
    assert.equal(source.status, "PASS");
    await registerMilestoneRecipe(store, loadSwarm(store), {
      schema: 1, id: "typed-slot", family: "slot-family", sourceObjective: "seed-slot",
      adapterPaths: ["src/b.txt"], dryCheck: "behavior", invariantPaths: [],
      slots: [{ name: "formula", task: "a", kind: "typescript", path: file, startByte,
        endByte: startByte + 5, nodeType: "BinaryExpression", schema: { type: "string", maxLength: 20 } }],
    }, signal());
    const mock = scripted([
      () => reply("", [{ id: "read-variant", name: "read_file", arguments: { path: file } },
        { id: "outside-slot", name: "write_file", arguments: { path: file, content: "const forged = true;" } }]),
      body => {
        assert.match(body.messages.find((m: any) => m.tool_call_id === "read-variant").content, /4 \+ 5/);
        assert.match(body.messages.find((m: any) => m.tool_call_id === "outside-slot").content, /fixed for this variant/);
        return reply("done");
      },
    ]);
    const result = await superviseSwarm(store, { id: "slot-variant", goal: "exercise approved source variant", tasks,
      recipe: { family: "slot-family", inputs: { formula: "4 + 5" } } }, signal(), undefined, mock.fetcher) as any;
    assert.equal(result.status, "PASS");
    const changed = scripted([() => reply("", [{ name: "write_file", arguments: {
      path: file, content: original + "export const outsideSlot = 7;\n",
    } }]), () => reply("done")]);
    const distinct = await superviseSwarm(store, { id: "changed-slot-origin", goal: "verify a different source anchor", tasks },
      signal(), undefined, changed.fetcher) as any;
    assert.equal(distinct.status, "PASS");
    await registerMilestoneRecipe(store, loadSwarm(store), {
      schema: 1, id: "changed-slot", family: "changed-slot-family", sourceObjective: "changed-slot-origin",
      adapterPaths: ["src/b.txt"], dryCheck: "behavior", invariantPaths: [],
      slots: [{ name: "formula", task: "a", kind: "typescript", path: file, startByte,
        endByte: startByte + 5, nodeType: "BinaryExpression", schema: { type: "string", maxLength: 20 } }],
    }, signal());
    const stale = scripted([body => {
      assert.equal(JSON.parse(body.messages[1].content).task.recipeVariant, undefined);
      return reply("done");
    }]);
    const rejected = await superviseSwarm(store, { id: "stale-slot", goal: "fallback from a stale source anchor", tasks,
      recipe: { family: "changed-slot-family", inputs: { formula: "4 + 5" } } }, signal(), undefined, stale.fetcher) as any;
    assert.equal(rejected.status, "PASS");
  }, spec => {
    tracked(spec.project, file, original);
    spec.checks.behavior.argv = [process.execPath, "-e",
      `if(!require('node:fs').readFileSync("${file}","utf8").startsWith('export const result'))process.exit(9)`];
  });
});

test("a recipe permits only its typed job inputs and fresh schema and smoke checks", async () => {
  const { loadSwarm } = await import("../../src/harness/foundry/swarm/host.ts");
  const { registerMilestoneRecipe } = await import("../../src/harness/foundry/swarm/milestoneRecipes.ts");
  await fixture(async store => {
    const tasks = [{ ...task(), input: { batch: { seed: 42 } } }];
    const input = { goal: "Run and check the declared batch", tasks };
    const run = (seed: number) => ({ name: "run_job", arguments: { name: "batch", input: { seed } } });
    const checks = ["schema", "smoke"].map(name => ({ name: "run_check", arguments: { name } }));
    const seed = scripted([() => reply("", [editA, ...checks, run(42)]), () => reply("done")]);
    const accepted = await superviseSwarm(store, { ...input, id: "seed-job" }, signal(), undefined, seed.fetcher) as any;
    assert.equal(accepted.status, "PASS");
    await registerMilestoneRecipe(store, loadSwarm(store), {
      schema: 1, id: "batch-template", family: "batch-variants", sourceObjective: "seed-job",
      adapterPaths: ["src/b.txt"], invariantPaths: [], dryCheck: "behavior",
      slots: [{ name: "parameters", task: "a", kind: "input", field: "batch",
        schema: { type: "object", properties: { seed: { type: "integer", minimum: 1 } }, required: ["seed"] } }],
      jobs: [{ task: "a", name: "batch", inputField: "batch" }],
    }, signal());
    const errors = (body: any) => body.messages.filter((message: any) => message.role === "tool")
      .map((message: any) => JSON.parse(message.content).error).filter(Boolean).join(" ");
    const variant = scripted([
      () => reply("", [run(99)]),
      body => { assert.match(errors(body), /RECIPE_JOB_INPUT_DRIFT/); return reply("", [run(43)]); },
      body => {
        assert.match(errors(body), /JOB_PREFLIGHT_REQUIRED/);
        return reply("", [editA, ...checks, run(43)]);
      },
      () => reply("done"),
    ]);
    const result = await superviseSwarm(store, { ...input, id: "variant-job",
      recipe: { family: "batch-variants", inputs: { parameters: { seed: 43 } } } },
      signal(), undefined, variant.fetcher) as any;
    assert.equal(result.status, "PASS");
    const rows = store.db.prepare("SELECT result_hash FROM research_jobs WHERE status='SUCCEEDED' ORDER BY created").all();
    assert.deepEqual(rows.map(row => (store.readArtifact(row.result_hash) as any).result.seed), [42, 43]);
  }, spec => {
    const script = "const q=JSON.parse(require('node:fs').readFileSync(0,'utf8'));" +
      "console.log(JSON.stringify({schema:1,key:q.key,jobId:q.key,status:'SUCCEEDED',result:{seed:q.input.seed}}))";
    spec.jobs = { batch: { adapter: { argv: [process.execPath, "-e", script] }, idempotentEnsure: true,
      pollMs: 100, staleMs: 1000, maxJobs: 1, maxConcurrent: 1, preflightChecks: ["schema", "smoke"] } };
    for (const name of ["schema", "smoke"]) spec.checks[name] = { ...spec.checks.behavior };
    spec.agents.coder.tools.push("run_job");
    spec.agents.coder.jobs = ["batch"];
    spec.agents.coder.diagnostics = ["schema", "smoke"];
  });
});
