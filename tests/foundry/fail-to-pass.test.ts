import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { integrateSwarm, runSwarm } from "../../src/harness/foundry/swarm/host.ts";
import { writerNamespaceArgs } from "../../src/harness/foundry/swarm/process.ts";
import type { SwarmSpec } from "../../src/harness/foundry/swarm/config.ts";
import { fixture, reply, scripted, signal, task } from "./swarm-fixtures.ts";

const supported = process.platform === "linux" && spawnSync("unshare", [...writerNamespaceArgs,
  "/bin/sh", "-c", 'test "$$" -eq 1'], { stdio: "ignore" }).status === 0;
const setup = (s: SwarmSpec) => {
  s.recipe.attempts = 1;
  s.checks.behavior = { replaySafe: true, parallelSafe: true, argv: [process.execPath, "-e", `
    const value=Number(require("node:fs").readFileSync("src/a.txt","utf8"));
    const output={schema:1,build:{target:"test:api",verdict:value?"PASS":"FAIL"}};
    if (!value) output.build.diagnostic={phase:"compile",path:"src/a.txt",symbol:"compute",code:"TS2305"};
    else if (value !== 43) output.runtime={assertion:"compute returns 42",executed:true,verdict:value===42?"PASS":"FAIL"};
    process.stdout.write("F2P " + JSON.stringify(output) + "\\n");
    if(!value) process.exitCode=7;
  `], negativeControls: [{ id: "reversal", expectedExitCode: 7, edits: [{ path: "src/a.txt", content: "0\n" }] }],
    failToPass: { kind: "compile_to_runtime_witness", target: "test:api",
      diagnostic: { phase: "compile", path: "src/a.txt", symbol: "compute" }, runtimeAssertion: "compute returns 42" } };
};
for (const [value, verdict] of [[41, "FAIL"], [42, "PASS"], [43, "FAIL"]] as const) {
  test(`compile-to-runtime requires executed green on value ${value}`, { skip: !supported }, async () => {
    await fixture(async (store, cfg) => {
      assert.equal(cfg.redWitnesses?.behavior.diagnostic?.code, "TS2305");
      const mock = scripted([() => reply("", [{ name: "write_file", arguments: { path: "src/a.txt", content: value + "\n" } }]),
        () => reply("candidate")]);
      const run = await runSwarm(store, [task()], signal(), undefined, mock.fetcher) as any;
      assert.equal(run.status, verdict);
      if (verdict === "PASS") assert.ok((await integrateSwarm(store, run.id, signal())).checksHash);
    }, setup);
  });
}

test("a pinned test-only overlay is reproduced before source admission and retained for both controls",
  { skip: !supported }, async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { execFileSync } = await import("node:child_process");
    const { join } = await import("node:path");
    await fixture(async (store, cfg) => {
      assert.ok(cfg.redWitnesses?.behavior.overlay);
      assert.ok(cfg.spec.protectedPaths.includes("test/behavior.flag"));
      const mock = scripted([() => reply("", [{ name: "write_file", arguments: { path: "src/a.txt", content: "42\n" } }]),
        () => reply("candidate")]);
      const run = await runSwarm(store, [task()], signal(), undefined, mock.fetcher) as any;
      assert.equal(run.status, "PASS");
      assert.ok((await integrateSwarm(store, run.id, signal())).checksHash);
    }, spec => {
      setup(spec);
      mkdirSync(join(spec.project, "fixtures"));
      writeFileSync(join(spec.project, "fixtures", "behavior.flag"), "approved overlay\n");
      execFileSync("git", ["-C", spec.project, "add", "."]);
      execFileSync("git", ["-C", spec.project, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "overlay"]);
      spec.checks.behavior.failToPass!.overlay = [{ target: "test/behavior.flag", fixture: "fixtures/behavior.flag" }];
      spec.checks.behavior.argv[2] = 'if(require("node:fs").readFileSync("test/behavior.flag","utf8").trim()!=="approved overlay")process.exit(5);' +
        spec.checks.behavior.argv[2];
    });
  });
