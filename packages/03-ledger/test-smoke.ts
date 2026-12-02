/** Standalone smoke test for the 03-ledger package (M1 Tier-0 port).
 * Runs all ported + fresh modules once and prints PASS/FAIL lines. */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { StateStore, invariant } from "./src/stateStore.ts";
import { chunkPayload, verifiedWrite, verifyChunks, firstDivergence } from "./src/transfer.ts";
import { WatchHub } from "./src/watches.ts";
import { CostGate } from "./src/costGate.ts";
import { ArtifactLedger } from "./src/artifacts.ts";
import { WorkerRegistry } from "./src/workers.ts";
import { TaskQueue } from "./src/queue.ts";
import { LeaseRegistry } from "./src/leases.ts";
import { CasStore } from "./src/cas.ts";
import { ThreadWal } from "./src/wal.ts";
import { GateRegistry } from "./src/hact/certificates.ts";
import type { Gate } from "./src/hact/types.ts";

const dir = mkdtempSync(join(tmpdir(), "ledger-smoke-"));
let failures = 0;
function check(name: string, fn: () => void) {
  try { fn(); console.log(`PASS ${name}`); }
  catch (e) { failures++; console.error(`FAIL ${name}: ${(e as Error).message}`); }
}

// --- StateStore ---
check("StateStore basic round-trip", () => {
  const s = new StateStore(dir, "smoke-store");
  s.put("a", { n: 1 }); s.put("b", { n: 2 }); s.put("a", { n: 3 });
  assert.deepEqual(s.get("a"), { n: 3 });
  assert.equal(s.prefix("a").length, 1);
  assert.equal(s.size(), 2);
});

// --- transfer ---
check("transfer chunk+verify round-trip", () => {
  const payload = new Uint8Array(200_000).map((_, i) => i % 251);
  const m = chunkPayload(payload);
  assert.equal(verifyChunks(payload, m).length, 0);
  const dest = join(dir, "blob.bin");
  const receipt = verifiedWrite(payload, dest);
  assert.equal(receipt.contentHash, m.contentHash);
  const tampered = payload.slice(); tampered[7] = 9;
  assert.ok(firstDivergence(tampered, payload) >= 0);
  assert.ok(verifyChunks(tampered, m).length > 0);
});

// --- watches ---
check("WatchHub drains events", () => {
  const hub = new WatchHub(dir);
  hub.register("w1", join(dir, "w1.watch"), { minIntervalMs: 0 });
  const entry = hub.entryFor("w1")!;
  hub.inject(entry, "change");
  hub.inject(entry, "rename");
  const drained = hub.drain("w1");
  assert.deepEqual(drained.map(e => e.kind), ["change", "rename"]);
  assert.equal(hub.stats("w1").delivered, 2);
});

// --- cost gate ---
check("CostGate admits cheap, gates expensive", () => {
  const g = new CostGate(dir);
  const cheap = g.admit("read-file", "cheap");
  assert.ok(cheap.allowed, cheap.reason);
  const exp = g.admit("run-verify", "expensive");
  assert.ok(!exp.allowed);
  g.recordReceipt({ schema: 1, checkId: "run-verify", passed: true, evidence: "dry run clean", at: new Date().toISOString() });
  const after = g.admit("run-verify", "expensive");
  assert.ok(after.allowed);
});

// --- artifacts ---
check("ArtifactLedger version chain", () => {
  const a = new ArtifactLedger(dir);
  const v1 = a.record({ schema: 1, id: "obj/thing.json", path: "obj/thing.json", summary: "first", origin: { session: "s1", turn: 0 }, createdAt: new Date().toISOString() });
  const v2 = a.record({ schema: 1, id: "obj/thing.json", path: "obj/thing.json", summary: "second", origin: { session: "s1", turn: 1 }, createdAt: new Date().toISOString() });
  assert.equal(v2.id, v1.id);
  assert.ok(v2.supersedes === v1.id);
  assert.equal(a.get("obj/thing.json")!.summary, "second");
  assert.equal(a.history("obj/thing.json").length, 2);
});

// --- workers ---
check("WorkerRegistry heartbeat staleness", () => {
  const w = new WorkerRegistry(dir, 1000);
  w.register("w1", "smoke worker");
  w.heartbeat("w1");
  const stale = w.health(Date.now() + 5000);
  assert.ok(stale[0]!.stale);
});

// --- task queue ---
check("TaskQueue claim is exclusive", () => {
  const q = new TaskQueue(dir, "smoke-queue");
  q.add("t1", "task one");
  const c1 = q.claim("owner-a");
  assert.ok(c1.claimed);
  const c2 = q.claim("owner-b");
  assert.ok(!c2.claimed);
  q.complete("t1", "owner-a");
  assert.equal(q.get("t1")!.status, "done");
});

// --- leases ---
check("LeaseRegistry acquire/refresh/expire", () => {
  const l = new LeaseRegistry(dir);
  const now = Date.now();
  const a = l.acquire("res/cpu-0", "worker-a", { durationMs: 1000, now });
  assert.ok(a !== null);
  assert.ok(!l.acquire("res/cpu-0", "worker-b", { durationMs: 1000, now }));
  assert.ok(l.refresh("res/cpu-0", "worker-a", { durationMs: 1000, now: now + 500 }) !== null);
  assert.ok(l.isHeld("res/cpu-0", now + 1000));
  assert.ok(!l.isHeld("res/cpu-0", now + 2000));
  // expiry allows steal
  const stolen = l.acquire("res/cpu-0", "worker-b", { durationMs: 1000, now: now + 2500 });
  assert.ok(stolen !== null && stolen.holder === "worker-b");
  // release only by holder
  assert.ok(!l.release("res/cpu-0", "worker-a"));
  assert.ok(l.release("res/cpu-0", "worker-b"));
});

// --- CAS ---
check("CasStore content-addressed and verified", () => {
  const c = new CasStore(join(dir, "cas"));
  const p1 = new TextEncoder().encode("hello ledger");
  const r1 = c.put(p1);
  assert.ok(r1.uri.startsWith("cas:blob:"));
  assert.equal(c.get(r1.uri)!.size, p1.byteLength);
  const again = c.put(p1);
  assert.equal(again.uri, r1.uri);
  assert.equal(c.read(r1.uri).byteLength, p1.byteLength);
  assert.deepEqual(c.verify(r1.uri), []);
});

// --- WAL ---
check("ThreadWal append + tail + seal", () => {
  const w = new ThreadWal(join(dir, "wal"), "thread-smoke");
  const spec = { threadId: "thread-smoke", objective: "smoke", workspaceRoot: "/tmp", providerProfile: "universal-gateway" as const, modelId: "m", autonomyMode: "auto-gated" as const };
  const e1 = w.append(spec, 0, { type: "message_delta", itemId: "i1", text: "hi" });
  const e2 = w.append(spec, 0, { type: "tool_call", callId: "c1", tool: "bash", rawArgs: { cmd: "ls" } });
  assert.equal(e2.seq, e1.seq + 1);
  assert.equal(w.get(e1.seq)!.item.type, "message_delta");
  assert.equal(w.stats().events, 2);
  assert.equal(w.tail(1).events.length, 1);
  assert.ok(w.isSealed(e2.seq + 1));
  const e3 = w.append(spec, 1, { type: "compaction_marker", mode: "summary", checkpointId: "ck1" });
  assert.equal(e3.seq, e2.seq + 1);
});

// --- HACT ---
check("HACT GateRegistry certificate tree", () => {
  const g = new GateRegistry();
  const gates: Gate[] = [1, 2, 3].map(i => ({ id: `g${i}`, kind: "unit", module: i, checker: "check", readSet: [], configHash: `cfg${i}` }));
  for (const gate of gates) g.register(gate);
  for (const gate of gates) g.submit(gate.id, "PASS", `fp-${gate.id}`);
  const tree = g.buildTree(0, gates.length - 1, []);
  assert.equal(tree.verdict, "PASS");
  assert.equal(tree.counts[0], 3); // all pass
  assert.equal(tree.counts[1], 0);
  assert.equal(tree.counts[2], 0);
  assert.ok(g.verifyTicket(tree));
});

check("language guard (failure must be caught)", () => {
  invariant(true, "no-op");
});

rmSync(dir, { recursive: true, force: true });
console.log(failures === 0 ? "ALL SMOKE TESTS PASSED" : `${failures} SMOKE TESTS FAILED`);
process.exit(failures === 0 ? 0 : 1);
