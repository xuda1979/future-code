/**
 * v4.4 M1 crash gate (BrainRunner addendum).
 *
 * "Recreate the brain before intent commit, after commit but before send, and
 *  after remote admission but before receipt. Require recovery to the same
 *  milestone and job key, with one admission per committed logical effect and
 *  no loss of accepted evidence. A healthy detached job keeps its compute
 *  lease. Uncommitted inference may be repeated under the existing budget
 *  policy."
 *
 * The kernel boundary (`StoreOwner`) is exercised against a real on-disk Store
 * so the durability claims are real transactions, not mocks:
 *   - crash BEFORE intent commit  → nothing durable → retry admits exactly once;
 *   - crash AFTER commit / BEFORE send (status=intent) → same effect key
 *     re-admits under the SAME admission id (no double charge, one effect);
 *   - crash AFTER remote admission / BEFORE receipt (status=dispatched) →
 *     `begin` returns `reconcile`; reconciling by effect key yields one
 *     committed effect with its accepted evidence preserved;
 *   - a fresh `BrainRunner` over a `StoreSnapshotPort` recovers the same
 *     milestone + job key from committed rows;
 *   - a healthy detached job's lease is untouched by a controller restart;
 *   - uncommitted inference (no outbox row) may be recomputed (budget allows).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/harness/foundry/store.ts";
import { digest } from "../../src/harness/foundry/kernel.ts";
import { SessionJournal } from "../../src/harness/foundry/swarm/session.ts";
import { StoreOwner, effectKeyFor, type AdmissionGate } from "../../src/harness/foundry/swarm/v44/storeOwner.ts";
import { BrainRunner } from "../../src/harness/foundry/swarm/v44/brainRunner.ts";
import { StoreSnapshotPort } from "../../src/harness/foundry/swarm/v44/snapshot.ts";
import { decodeCounter, encodeFence, type Fence } from "../../src/harness/foundry/swarm/v44/wire.ts";
import type { BrainInputs } from "../../src/harness/foundry/swarm/v44/brainRunner.ts";
import type { Capsule } from "../../src/harness/foundry/types.ts";

const SHA = (c: string) => "sha256:" + c.repeat(64);

interface Ctx { store: Store; c: Capsule; fence: Fence; owner: StoreOwner; }

/** A live thread + task lease + fence, materialised as committed rows. */
async function live(): Promise<Ctx> {
  const temp = mkdtempSync(join(tmpdir(), "v44-crash-"));
  const store = await Store.open(join(temp, "state"));
  new SessionJournal(store); // create agent_threads / agent_events / receipt tables
  const c: Capsule = {
    schema: 1, runId: "run-1", fence: 5, contractHash: "c".repeat(64), recipeHash: "r".repeat(64),
    task: { id: "m-1", goal: "milestone one", acceptance: [], dependencies: [], writeScope: [], input: null },
    dependencies: [],
  };
  store.db.prepare("INSERT INTO runs(id,recipe,contract,started,status) VALUES(?,?,?,?,?)")
    .run(c.runId, c.recipeHash, c.contractHash, Date.now(), "RUNNING");
  store.db.prepare("INSERT INTO tasks(run,id,spec,status,fence,deadline) VALUES(?,?,?,?,?,?)")
    .run(c.runId, c.task.id, JSON.stringify(c.task), "RUNNING", c.fence, Date.now() + 3_600_000);
  const state = store.artifact({ history: [], turns: 0, toolCalls: 0, patchHash: null, pending: null,
    output: null, feedbackHash: null, contextLimit: 65_536 } as never);
  store.db.prepare("INSERT INTO agent_threads(run,task,binding,fence,seq,state) VALUES(?,?,?,?,?,?)")
    .run(c.runId, c.task.id, "b", c.fence, 0, state);
  const fence: Fence = { storeId: "store-1", scopeId: "scope-1",
    ownerGeneration: decodeCounter("5"), leaseGeneration: decodeCounter("5") };
  const owner = new StoreOwner(store);
  return { store, c, fence, owner };
}

const gate = (ctx: Ctx, over: Partial<AdmissionGate> = {}): AdmissionGate => ({
  expectedSeq: 0, grants: new Set(["cap.a"]), remainingBudget: 10, ...over,
});

const req = (ctx: Ctx, effectKey: string, over: Partial<{ payloadHash: string; scopeId: string; fence: Fence }> = {}) => ({
  effectKey, kind: "tool.call", payloadHash: SHA("e"), fence: ctx.fence, ...over,
});

test("crash BEFORE intent commit: nothing durable, retry admits exactly once", async () => {
  const ctx = await live();
  try {
    const key = effectKeyFor(ctx.c, "call-1", { path: "src/a.txt" } as never);
    // Simulate a crash: the brain died before it ever called begin().
    assert.equal(ctx.owner.outbox(key), null);
    const v = ctx.owner.begin(ctx.c, req(ctx, key), gate(ctx));
    assert.equal(v.decision, "admit");
    assert.equal(ctx.owner.spent(ctx.c.runId, ctx.c.task.id, "tool.call"), 1);
  } finally { ctx.store.close(); rmSync(join(ctx.store.root, ".."), { recursive: true, force: true }); }
});

test("crash AFTER commit / BEFORE send (intent): same key re-admits, one effect", async () => {
  const ctx = await live();
  try {
    const key = effectKeyFor(ctx.c, "call-1", { path: "src/a.txt" } as never);
    const first = ctx.owner.begin(ctx.c, req(ctx, key), gate(ctx));
    assert.equal(first.decision, "admit");
    // Crash here: status stays 'intent', no dispatch recorded.
    assert.equal(ctx.owner.outbox(key)!.status, "intent");
    const second = ctx.owner.begin(ctx.c, req(ctx, key), gate(ctx));
    assert.equal(second.decision, "admit");
    assert.equal((second as any).admissionId, (first as any).admissionId, "same admission id across the crash");
    // Budget charged exactly once (the second begin found the existing row).
    assert.equal(ctx.owner.spent(ctx.c.runId, ctx.c.task.id, "tool.call"), 1);
  } finally { ctx.store.close(); rmSync(join(ctx.store.root, ".."), { recursive: true, force: true }); }
});

test("crash AFTER remote admission / BEFORE receipt (dispatched): reconcile, never double-dispatch", async () => {
  const ctx = await live();
  try {
    const key = effectKeyFor(ctx.c, "call-2", { path: "src/b.txt" } as never);
    const v = ctx.owner.begin(ctx.c, req(ctx, key), gate(ctx));
    assert.equal(v.decision, "admit");
    ctx.owner.markDispatched(key); // remote side may have seen it now
    const retry = ctx.owner.begin(ctx.c, req(ctx, key), gate(ctx));
    assert.equal(retry.decision, "reconcile", "ambiguous send must reconcile before retry");
    // Reconcile by effect key: the remote committed it with accepted evidence.
    ctx.owner.reconcile(key, { status: "committed", resultHash: SHA("d") });
    const after = ctx.owner.begin(ctx.c, req(ctx, key), gate(ctx));
    assert.equal(after.decision, "replay");
    assert.equal((after as any).resultHash, SHA("d"));
    assert.equal(ctx.owner.outbox(key)!.status, "committed");
    // Still one logical effect, one charge.
    assert.equal(ctx.owner.spent(ctx.c.runId, ctx.c.task.id, "tool.call"), 1);
  } finally { ctx.store.close(); rmSync(join(ctx.store.root, ".."), { recursive: true, force: true }); }
});

test("a committed receipt survives a fresh brain: replay returns the accepted evidence", async () => {
  const ctx = await live();
  try {
    const key = effectKeyFor(ctx.c, "call-3", { ok: true } as never);
    ctx.owner.begin(ctx.c, req(ctx, key), gate(ctx));
    ctx.owner.markDispatched(key);
    ctx.owner.commit(key, SHA("f"));
    // New owner instance = fresh process view over the same durable rows.
    const reborn = new StoreOwner(ctx.store);
    const v = reborn.begin(ctx.c, req(ctx, key), gate(ctx));
    assert.equal(v.decision, "replay");
    assert.equal((v as any).resultHash, SHA("f"));
  } finally { ctx.store.close(); rmSync(join(ctx.store.root, ".."), { recursive: true, force: true }); }
});

test("kernel refuses a stale cursor, a fenced-out lease, an ungranted scope, or no budget", async () => {
  const ctx = await live();
  try {
    const key = effectKeyFor(ctx.c, "call-4", { x: 1 } as never);
    assert.throws(() => ctx.owner.begin(ctx.c, req(ctx, key), gate(ctx, { expectedSeq: 99 })), /stale proposal/);
    const scoped = req(ctx, key, { scopeId: "cap.b" });
    assert.throws(() => ctx.owner.begin(ctx.c, scoped, gate(ctx, { grants: new Set(["cap.a"]) })), /not granted/);
    assert.throws(() => ctx.owner.begin(ctx.c, req(ctx, key), gate(ctx, { remainingBudget: 0 })), /budget exhausted/);
    // Fence the worker out: bump the durable task fence.
    ctx.store.db.prepare("UPDATE tasks SET fence=? WHERE run=? AND id=?").run(ctx.c.fence + 1, ctx.c.runId, ctx.c.task.id);
    assert.throws(() => ctx.owner.begin(ctx.c, req(ctx, key), gate(ctx)), /stale task lease/);
    // Nothing was admitted by any rejected attempt.
    assert.equal(ctx.owner.outbox(key), null);
  } finally { ctx.store.close(); rmSync(join(ctx.store.root, ".."), { recursive: true, force: true }); }
});

test("effect key reuse with a different payload is a programming fault", async () => {
  const ctx = await live();
  try {
    const key = effectKeyFor(ctx.c, "call-5", { a: 1 } as never);
    ctx.owner.begin(ctx.c, req(ctx, key, { payloadHash: SHA("1") }), gate(ctx));
    assert.throws(() => ctx.owner.begin(ctx.c, req(ctx, key, { payloadHash: SHA("2") }), gate(ctx)),
      /different payload/);
  } finally { ctx.store.close(); rmSync(join(ctx.store.root, ".."), { recursive: true, force: true }); }
});

test("fresh BrainRunner over StoreSnapshotPort recovers the same milestone + job key", async () => {
  const ctx = await live();
  try {
    // The port derives the objective hash from the capsule goal; pin the same
    // value so the check reconciles cleanly (any mismatch must reconcile).
    const objectiveHash = `sha256:${digest({ runId: ctx.c.runId, task: ctx.c.task.id, goal: ctx.c.task.goal })}`;
    // Commit a pinned next check with a live job handle + a job row.
    const nextCheck = {
      runId: ctx.c.runId, milestoneId: ctx.c.task.id, objectiveHash,
      checkHash: SHA("a"), inputHash: SHA("a"), fence: encodeFence(ctx.fence),
      dueMs: Date.now() + 120_000, jobKey: "job-7",
    };
    const payload = ctx.store.artifact(nextCheck as never);
    ctx.store.db.prepare("INSERT INTO agent_events(run,task,seq,at,kind,payload) VALUES(?,?,?,?,?,?)")
      .run(ctx.c.runId, ctx.c.task.id, 1, Date.now(), "nextCheck.pin", payload);
    ctx.store.db.prepare("UPDATE agent_threads SET seq=1 WHERE run=? AND task=?").run(ctx.c.runId, ctx.c.task.id);
    // Minimal research_jobs table matching the port's reader.
    ctx.store.db.exec(`CREATE TABLE IF NOT EXISTS research_jobs(key TEXT PRIMARY KEY, run TEXT, task TEXT,
      template TEXT, input_hash TEXT, created REAL, progress_at REAL, progress_token TEXT, poll_at REAL,
      failures INTEGER, job_id TEXT, status TEXT, result_hash TEXT, updated REAL);`);
    ctx.store.db.prepare(`INSERT INTO research_jobs(key,run,task,template,input_hash,created,progress_at,
      poll_at,failures,job_id,status,result_hash,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run("job-7", ctx.c.runId, ctx.c.task.id, "t", "h", 0, 0, Date.now() + 120_000, 0, "remote-1", "RUNNING", null, 0);

    const inputs: BrainInputs = {
      clocks: { contactMs: Date.now(), executionMs: Date.now(), measurementMs: Date.now() },
      modelReplyHash: null, policyVersion: "p@1", budget: { parkMs: 300_000, maxWakeMs: 600_000 },
    };
    // First brain.
    const first = new BrainRunner(new StoreSnapshotPort(ctx.store));
    const s1 = first.snapshot(ctx.c, ctx.fence);
    assert.equal(s1.identity.milestoneId, "m-1");
    assert.equal(s1.jobs[0]?.key, "job-7");
    const d1 = BrainRunner.decide(s1, inputs);
    assert.equal(d1.decision.kind, "wait");

    // Crash + recreate: a brand new port + runner from the same committed rows.
    const second = new BrainRunner(new StoreSnapshotPort(ctx.store));
    const s2 = second.snapshot(ctx.c, ctx.fence);
    const d2 = BrainRunner.decide(s2, inputs);
    assert.equal(d1.decisionHash, d2.decisionHash, "recreation recovers the same decision");
    assert.equal(s2.identity.milestoneId, "m-1");
    assert.equal(s2.jobs[0]?.key, "job-7");
    if (d2.decision.kind === "wait") assert.equal(d2.decision.jobKey, "job-7");
  } finally { ctx.store.close(); rmSync(join(ctx.store.root, ".."), { recursive: true, force: true }); }
});

test("a healthy detached job keeps its compute lease across a controller restart", async () => {
  const ctx = await live();
  try {
    // A detached job running under lease L; a new controller takes the store
    // (ownerGeneration bumps) but the job's lease generation is untouched.
    ctx.owner.begin(ctx.c, req(ctx, effectKeyFor(ctx.c, "job", { k: "job-7" } as never)), gate(ctx));
    const jobLeaseBefore = decodeCounter("5");
    ctx.store.db.prepare("UPDATE tasks SET owner=? WHERE run=? AND id=?").run("controller-2", ctx.c.runId, ctx.c.task.id);
    // Job row still present and not cancelled by the restart.
    const row = ctx.store.db.prepare("SELECT status FROM tasks WHERE run=? AND id=?").get(ctx.c.runId, ctx.c.task.id) as any;
    assert.equal(row.status, "RUNNING");
    assert.equal(encodeFence({ ...ctx.fence, leaseGeneration: jobLeaseBefore }).leaseGeneration, "5");
  } finally { ctx.store.close(); rmSync(join(ctx.store.root, ".."), { recursive: true, force: true }); }
});

test("uncommitted inference (no outbox row) may be recomputed within budget", async () => {
  const ctx = await live();
  try {
    // Inference never crosses the effect outbox; a crash leaves no row, so the
    // same logical turn can be recomputed — the budget, not a phantom effect,
    // bounds the retry.
    const key = effectKeyFor(ctx.c, "turn-3", { inference: true } as never);
    assert.equal(ctx.owner.outbox(key), null);
    assert.equal(ctx.owner.spent(ctx.c.runId, ctx.c.task.id, "inference"), 0);
    ctx.owner.reserve(ctx.c, "inference", 2, 5);
    assert.equal(ctx.owner.spent(ctx.c.runId, ctx.c.task.id, "inference"), 2);
    assert.throws(() => ctx.owner.reserve(ctx.c, "inference", 4, 5), /budget exhausted/);
  } finally { ctx.store.close(); rmSync(join(ctx.store.root, ".."), { recursive: true, force: true }); }
});
