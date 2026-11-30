import assert from "node:assert/strict";
import { test } from "node:test";
import { canonical, digest } from "../../src/harness/foundry/kernel.ts";
import { Scheduler } from "../../src/harness/foundry/scheduler.ts";
import { requestBody } from "../../src/harness/foundry/swarm/model.ts";
import { SessionJournal } from "../../src/harness/foundry/swarm/session.ts";
import { fixture, task } from "./swarm-fixtures.ts";

test("host updates queue behind actual tool results and leave dispatched history intact on replay", async () => {
  await fixture(async (store, cfg) => {
    const scheduler = new Scheduler(store);
    const run = scheduler.start([task()]);
    const c = scheduler.capsule(scheduler.claim(run, "fixture")!);
    const calls = [{ id: "first", name: "list_files", arguments: {} },
      { id: "second", name: "read_file", arguments: { path: "src/a.txt" } }];
    const journal = new SessionJournal(store);
    const initial = { history: [{ role: "user" as const, content: "start" }], turns: 0, toolCalls: 0,
      patchHash: null, pending: null, output: null, feedbackHash: null, contextLimit: 4096 };
    let thread = journal.open(c, initial);
    const prefix = canonical(thread.state.history);
    thread.state.history.push({ role: "assistant", content: "", calls },
      { role: "tool", callId: "first", content: "list complete" });
    const input = digest("input");
    journal.queueHostUpdate(thread, "scope_expiry", input, { lease: "example" });
    journal.flushHostUpdates(thread);
    assert.equal(thread.state.history.length, 3);
    const restored = new SessionJournal(store);
    thread = restored.open(c, initial);
    thread.state.history.push({ role: "tool", callId: "second", content: "read complete" });
    restored.flushHostUpdates(thread);
    restored.queueHostUpdate(thread, "scope_expiry", input, { lease: "example" });
    restored.flushHostUpdates(thread);
    const history = thread.state.history;
    assert.equal(history.length, 5);
    assert.equal(canonical(history.slice(0, 1)), prefix);
    assert.deepEqual(history.slice(2, 4).map(m => m.callId), ["first", "second"]);
    assert.equal(history.at(-1)?.role, "user");
    const payload = JSON.parse(history.at(-1)!.content).hostStateUpdate;
    assert.equal(payload.inputDigest, input);
    assert.equal(payload.fence, c.fence);
    const chat = requestBody(cfg.spec.agents.coder, history, cfg.spec.budget) as any;
    assert.deepEqual(chat.messages.slice(-3, -1).map((m: any) => m.tool_call_id), ["first", "second"]);
    assert.equal(chat.messages.at(-1).role, "user");
    const messages = requestBody({ ...cfg.spec.agents.coder, protocol: "anthropic-messages" }, history, cfg.spec.budget) as any;
    const blocks = messages.messages.slice(-2).flatMap((m: any) => m.content);
    assert.deepEqual(blocks.map((b: any) => b.tool_use_id ?? b.type), ["first", "second", "text"]);
  });
});
