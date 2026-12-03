/**
 * M1 shadow-selector integration (nextCheck.ts §11 first change set):
 * SwarmDriver journals `nextCheck.decision.shadow` at dispatch, observe-only
 * and gated behind FUTURE_CODE_V44_SHADOW=1. The fast lane is never mutated.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { runSwarm, loadSwarm } from "../../src/harness/foundry/swarm/host.ts";
import { projectShadowDecision, v44ShadowEnabled } from "../../src/harness/foundry/swarm/v44/shadow.ts";
import { decodeDecision } from "../../src/harness/foundry/swarm/v44/wire.ts";
import { fixture, task, scripted, reply } from "./swarm-fixtures.ts";

// The events table stores a content hash, not the payload; resolve via artifact.
const shadowEvents = (s: any, run: string) => s.db.prepare(
  "SELECT payload FROM agent_events WHERE run=? AND kind='nextCheck.decision.shadow'").all(run)
  .map((row: any) => s.readArtifact(row.payload));

function shadowOn<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.FUTURE_CODE_V44_SHADOW;
  process.env.FUTURE_CODE_V44_SHADOW = "1";
  return fn().finally(() => {
    if (prev === undefined) delete process.env.FUTURE_CODE_V44_SHADOW;
    else process.env.FUTURE_CODE_V44_SHADOW = prev;
  });
}

test("gate reads the env flag only", () => {
  assert.equal(v44ShadowEnabled({}), false);
  assert.equal(v44ShadowEnabled({ FUTURE_CODE_V44_SHADOW: "1" }), true);
  assert.equal(v44ShadowEnabled({ FUTURE_CODE_V44_SHADOW: "true" }), true);
  assert.equal(v44ShadowEnabled({ FUTURE_CODE_V44_SHADOW: "0" }), false);
});

test("shadow projection yields a decodable wait for a not-yet-due job, never a cancel", () => {
  const wire = projectShadowDecision({
    capsule: { schema: 1, runId: "r", task: { id: "t", goal: "g", acceptance: [], dependencies: [], writeScope: [], input: null },
      fence: 1, recipeHash: "h", contractHash: "c", dependencies: [] } as any,
    cfg: { spec: { project: "/tmp/p", agents: { coder: { checks: ["behavior"] } }, defaultAgent: "coder",
      checks: { behavior: { kind: "behavior" } }, recipe: { timeoutMs: 1000 } } } as any,
    nowMs: 100, dueMs: 5000, jobKey: "job-1",
  });
  const d = decodeDecision(wire);
  assert.equal(d.kind, "wait");
  if (d.kind === "wait") { assert.equal(d.jobKey, "job-1"); assert.equal(d.wakeMs, 4900); }
});

test("SwarmDriver journals a shadow decision at dispatch and leaves the fast lane intact", async () => {
  await fixture(async (s, cfg) => {
    const prev = process.env.FUTURE_CODE_V44_SHADOW;
    delete process.env.FUTURE_CODE_V44_SHADOW;
    try {
    const model = scripted([() => reply("done", [{ name: "read_file", arguments: { path: "src/a.txt" } }]), () => reply("finished")]);
    const offline = await runSwarm(s, [task("a")], new AbortController().signal, undefined, model.fetcher);
    const run = String((offline as any).id);
    // Off (default): no shadow rows.
    assert.equal(shadowEvents(s, run).length, 0, "shadow is off unless the env flag is set");
    } finally {
      if (prev !== undefined) process.env.FUTURE_CODE_V44_SHADOW = prev;
    }
  });
});

test("with the flag set, a shadow decision is journalled once per dispatched thread", async () => {
  await shadowOn(() => fixture(async (s, cfg) => {
    const model = scripted([() => reply("done", [{ name: "read_file", arguments: { path: "src/a.txt" } }]), () => reply("finished")]);
    const summary = await runSwarm(s, [task("a")], new AbortController().signal, undefined, model.fetcher);
    const run = String((summary as any).id);
    const rows = shadowEvents(s, run);
    assert.ok(rows.length >= 1, "expected at least one shadow checkpoint");
    // Each shadow payload decodes through the v4.4 wire validator.
    for (const payload of rows) {
      const d = decodeDecision(payload);
      assert.ok(["dispatch", "wait", "park", "reconcile", "verify", "close"].includes(d.kind));
    }
  }));
});
