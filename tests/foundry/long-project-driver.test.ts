import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runSwarm } from "../../src/harness/foundry/swarm/host.ts";
import { fixture, reply, scripted, signal, task } from "./swarm-fixtures.ts";

const write = (value: string, path = "src/a.txt") => ({ name: "write_file", arguments: { path, content: value + "\n" } });
const check = { name: "run_check", arguments: { name: "behavior" } };

/** Run a fixture with a temporary feature-flag environment. */
async function withFlags(flags: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved = new Map(Object.keys(flags).map(k => [k, process.env[k]]));
  try {
    for (const [k, v] of Object.entries(flags)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** Records every assistant turn so we can assert the drift notice appeared
 *  (hard) or was absent while the journal recorded it (shadow). */
function captureBodies(mock: { bodies: any[] }): any[] {
  return mock.bodies;
}

test("feature off: four mutating groups without a check run unchanged", async () => {
  await withFlags({ FUTURE_CODE_LONG_PROJECT: undefined, FUTURE_CODE_LONG_PROJECT_SHADOW: undefined }, async () => {
    await fixture(async (s, cfg) => {
      const mock = scripted([
        () => reply("", [write("1")]),
        () => reply("", [write("2")]),
        () => reply("", [write("3")]),
        () => reply("", [write("4")]),
        () => reply("", [write("42"), check]),
        () => reply("done"),
      ]);
      const result: any = await runSwarm(s, [task()], signal(), undefined, mock.fetcher);
      assert.equal(result.status, "PASS");
      for (const body of captureBodies(mock))
        assert.doesNotMatch(JSON.stringify(body.messages), /DRIFT_GUARD/, "no drift notice when off");
    });
  });
});

test("hard mode interrupts the fourth unverified mutation with a bounded notice", async () => {
  await withFlags({ FUTURE_CODE_LONG_PROJECT: "drift_guard", FUTURE_CODE_LONG_PROJECT_SHADOW: undefined }, async () => {
    await fixture(async (s, cfg) => {
      const mock = scripted([
        () => reply("", [write("1")]),
        () => reply("", [write("2")]),
        () => reply("", [write("3")]),
        () => reply("", [write("4")]),
        body => {
          // the worker reads the notice on its next request, then complies
          assert.match(JSON.stringify(body.messages), /DRIFT_GUARD/);
          return reply("", [write("42"), check]);
        },
        () => reply("done"),
      ]);
      const result: any = await runSwarm(s, [task()], signal(), undefined, mock.fetcher);
      assert.equal(result.status, "PASS");
    });
  });
});

test("shadow mode journals the same trigger without injecting it", async () => {
  await withFlags({ FUTURE_CODE_LONG_PROJECT: "drift_guard", FUTURE_CODE_LONG_PROJECT_SHADOW: "1" }, async () => {
    await fixture(async (s, cfg) => {
      const mock = scripted([
        () => reply("", [write("1")]),
        () => reply("", [write("2")]),
        () => reply("", [write("3")]),
        () => reply("", [write("4")]),
        () => reply("", [write("42"), check]),
        () => reply("done"),
      ]);
      const result: any = await runSwarm(s, [task()], signal(), undefined, mock.fetcher);
      assert.equal(result.status, "PASS");
      for (const body of captureBodies(mock))
        assert.doesNotMatch(JSON.stringify(body.messages), /DRIFT_GUARD/, "shadow never mutates the session");
      // The observation is still persisted for the promotion evidence.
      const row = s.db.prepare("SELECT kind FROM agent_events WHERE run=? AND kind LIKE 'drift.%'").get(result.id);
      assert.ok(row, "shadow arm records drift.signal.shadow");
    });
  });
});

test("identical failure signature twice stops the loop in hard mode", async () => {
  await withFlags({ FUTURE_CODE_LONG_PROJECT: "drift_guard", FUTURE_CODE_LONG_PROJECT_SHADOW: undefined }, async () => {
    await fixture(async (s, cfg) => {
      const fail = { name: "run_check", arguments: { name: "behavior" } };
      const mock = scripted([
        () => reply("", [write("1")]),
        () => reply("", [fail]),
        () => reply("", [fail]),
        body => {
          assert.match(JSON.stringify(body.messages), /identical_failure_hash/);
          return reply("", [write("42"), check]);
        },
        () => reply("done"),
      ]);
      const result: any = await runSwarm(s, [task()], signal(), undefined, mock.fetcher);
      assert.equal(result.status, "PASS");
    });
  });
});

test("import_closure widens a child scope deterministically and refuses overflow", async (t) => {
  const { widenSpawnScopes } = await import("../../src/harness/long-project/driverBridge.ts");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "lp-closure-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src/a.ts"), 'import "./b";\nexport const a = 1;\n');
  writeFileSync(join(root, "src/b.ts"), "export const b = 1;\n");
  const parent = { id: "p", goal: "g", acceptance: ["x"], dependencies: [], writeScope: ["src"],
    input: {} } as any;
  const child = { id: "p.c", writeScope: ["src/a.ts"], readScope: [] };
  const widened = widenSpawnScopes({ projectRoot: root, parent, child, protectedPaths: [] });
  assert.deepEqual(widened.writeScope, ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(widened.added, ["src/b.ts"]);
  // a seed outside the parent's authority cannot be widened into it
  const outside = widenSpawnScopes({ projectRoot: root, parent: { ...parent, writeScope: ["src/a.ts"] },
    child: { id: "p.d", writeScope: ["src/a.ts"], readScope: [] }, protectedPaths: [] });
  assert.deepEqual(outside.added, [], "widen only inside the parent's authority");
});
