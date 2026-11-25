import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CANARY_BUDGET_MS, STATIC_BUDGET_MS, SURROGATE_BUDGET_MS,
  GeneratedArtifacts, PromotionLadder,
  commandTemplateHash, inputsHash, isExpensiveRung, validateLadderDeclaration,
  type FidelityRung, type LadderDeclaration, type LadderInput, type RungReceipt,
} from "../../src/harness/foundry/swarm/durable/promotionLadder.ts";

const TREE = "tree-abc123";
const DATA: LadderInput[] = [{ path: "data/input.csv", digest: "a".repeat(64) }];

function rung(rung: 0 | 1 | 2 | 3, over: Partial<FidelityRung> = {}): FidelityRung {
  const name = (["static", "isomorphic_surrogate", "target_canary", "production"] as const)[rung];
  const budget = [STATIC_BUDGET_MS, SURROGATE_BUDGET_MS, CANARY_BUDGET_MS, 24 * 60 * 60_000][rung];
  return { rung, name, maxWallClockMs: budget, resourceClass: "CPU_LIGHT", command: [`run-${rung}`], requiredInvariants: [], ...over };
}

function ladder(): LadderDeclaration {
  return { schema: 1, rungs: [rung(0), rung(1), rung(2), rung(3, { resourceClass: "ACCELERATOR_EXCLUSIVE" })], inputs: DATA };
}

function summary(target: FidelityRung, inputs: LadderInput[] = DATA): string {
  void target;
  return inputsHash(inputs);
}

function receipt(r: FidelityRung, over: Partial<RungReceipt> = {}): RungReceipt {
  const inputs = over.inputs ?? DATA;
  return {
    schema: 1, tree: TREE, commandHash: commandTemplateHash(r.command), rung: r.rung, name: r.name,
    passed: true, invariants: [], inputs, inputsHash: inputsHash(inputs),
    wallClockMs: 10, at: new Date().toISOString(), ...over,
  };
}

test("expensive rungs are spotted by exclusive class or by wall clock", () => {
  assert.equal(isExpensiveRung(rung(0)), false);
  assert.equal(isExpensiveRung(rung(2)), false);
  assert.equal(isExpensiveRung(rung(3)), true, "ACCELERATOR_EXCLUSIVE is always expensive");
  assert.equal(isExpensiveRung(rung(2, { maxWallClockMs: CANARY_BUDGET_MS + 1 })), true);
});

test("cheap rungs are admissible with no receipts at all", () => {
  const dir = mkdtempSync(join(tmpdir(), "ladder-"));
  try {
    const l = new PromotionLadder(dir), d = ladder();
    for (const target of d.rungs.slice(0, 3))
      assert.equal(l.admit(target, TREE, d).allowed, true, `${target.name} should be cheap`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("production is rejected until every cheaper rung has a fresh passing receipt", () => {
  const dir = mkdtempSync(join(tmpdir(), "ladder-"));
  try {
    const l = new PromotionLadder(dir, { freshMs: 60_000 }), d = ladder();
    const blocked = l.admit(d.rungs[3], TREE, d);
    assert.equal(blocked.allowed, false);
    assert.deepEqual(blocked.missing, [0, 1, 2]);
    assert.match(blocked.reason, /fresh passing receipts/);
    // Each rung unblocks only part of the ladder.
    l.record(receipt(d.rungs[0]));
    assert.deepEqual(l.admit(d.rungs[3], TREE, d).missing, [1, 2]);
    l.record(receipt(d.rungs[1]));
    l.record(receipt(d.rungs[2]));
    assert.equal(l.admit(d.rungs[3], TREE, d).allowed, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a failed cheap receipt blocks production even for the right command", () => {
  const dir = mkdtempSync(join(tmpdir(), "ladder-"));
  try {
    const l = new PromotionLadder(dir), d = ladder();
    for (const r of d.rungs.slice(0, 3)) l.record(receipt(r));
    l.record(receipt(d.rungs[1], { passed: false }));
    const decision = l.admit(d.rungs[3], TREE, d);
    assert.equal(decision.allowed, false);
    assert.deepEqual(decision.missing, [1]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a receipt for different staged source or different argv does not transfer", () => {
  const dir = mkdtempSync(join(tmpdir(), "ladder-"));
  try {
    const l = new PromotionLadder(dir), d = ladder();
    for (const r of d.rungs.slice(0, 3)) l.record(receipt(r));
    assert.equal(l.admit(d.rungs[3], "other-tree", d).allowed, false);
    // Editing a rung's command changes its template hash: its old receipt is orphaned.
    const edited: LadderDeclaration = { ...d, rungs: d.rungs.map(r => r.rung === 1 ? { ...r, command: ["run-1", "--strict"] } : r) };
    assert.deepEqual(l.admit(edited.rungs[3], TREE, edited).missing, [1]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("changed declared inputs stale every receipt until revalidated", () => {
  const dir = mkdtempSync(join(tmpdir(), "ladder-"));
  try {
    const l = new PromotionLadder(dir), d = ladder();
    for (const r of d.rungs.slice(0, 3)) l.record(receipt(r));
    assert.equal(l.admit(d.rungs[3], TREE, d).allowed, true);
    const mutated: LadderDeclaration = { ...d, inputs: [{ ...DATA[0], digest: "b".repeat(64) }] };
    assert.deepEqual(l.admit(mutated.rungs[3], TREE, mutated).missing, [0, 1, 2],
      "a changed mutable input must revalidate the whole ladder");
    l.record(receipt(mutated.rungs[0], { inputs: mutated.inputs }));
    assert.deepEqual(l.admit(mutated.rungs[3], TREE, mutated).missing, [1, 2]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stale predecessors do not admit production; the freshness window is exact", () => {
  const dir = mkdtempSync(join(tmpdir(), "ladder-"));
  try {
    const l = new PromotionLadder(dir, { freshMs: 1000 }), d = ladder(), now = Date.now();
    for (const r of d.rungs.slice(0, 3)) l.record(receipt(r, { at: new Date(now - 2000).toISOString() }));
    assert.deepEqual(l.admit(d.rungs[3], TREE, d, now).missing, [0, 1, 2]);
    for (const r of d.rungs.slice(0, 3)) l.record(receipt(r, { at: new Date(now - 500).toISOString() }));
    assert.equal(l.admit(d.rungs[3], TREE, d, now).allowed, true);
    // A receipt timestamped in the future is not fresh.
    l.record(receipt(d.rungs[2], { at: new Date(now + 60_000).toISOString() }));
    assert.deepEqual(l.admit(d.rungs[3], TREE, d, now).missing, [2]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("receipts survive restart and stats accumulate", () => {
  const dir = mkdtempSync(join(tmpdir(), "ladder-"));
  try {
    const d = ladder(), first = new PromotionLadder(dir);
    for (const r of d.rungs.slice(0, 3)) first.record(receipt(r));
    first.recordOutcome({ caught: true });
    first.recordOutcome({ falseRejection: true, unguarded: true });
    const second = new PromotionLadder(dir);
    assert.equal(second.admit(d.rungs[3], TREE, d).allowed, true);
    assert.deepEqual(second.stats(), { caught: 1, falseRejections: 1, unguarded: 1 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("declaration and receipt inputs are validated", () => {
  assert.throws(() => validateLadderDeclaration({ schema: 1, rungs: [rung(2), rung(1)] }), /ascending order/);
  assert.throws(() => validateLadderDeclaration({ schema: 1, rungs: [rung(3)] }), /requires every cheaper rung|name|budget/);
  assert.throws(() => validateLadderDeclaration({ schema: 1, rungs: [rung(1, { name: "static" })] }), /invalid ladder rung name/);
  assert.throws(() => validateLadderDeclaration({ schema: 1, rungs: [rung(0, { maxWallClockMs: STATIC_BUDGET_MS + 1 })] }), /budget/);
  assert.throws(() => validateLadderDeclaration({ schema: 1, rungs: [rung(0)], inputs: [{ path: "../escape", digest: "a".repeat(64) }] }), /input path/);
  assert.throws(() => validateLadderDeclaration({ schema: 1, rungs: [rung(0)], inputs: [{ path: "ok", digest: "nope" }] }), /input digest/);
  assert.throws(() => validateLadderDeclaration({ schema: 1, rungs: [rung(0)], inputs: [{ path: "ok", digest: "a".repeat(64), extra: 1 } as never] }), /unexpected ladder input field/);
  assert.throws(() => commandTemplateHash([]), /rung command/);
  const dir = mkdtempSync(join(tmpdir(), "ladder-"));
  try {
    const l = new PromotionLadder(dir), d = ladder();
    assert.throws(() => l.record(receipt(d.rungs[0], { inputsHash: "c".repeat(64) })), /does not match its inputs/);
    assert.throws(() => l.record(receipt(d.rungs[0], { at: "not-a-date" })), /rung timestamp/);
    assert.throws(() => l.record(receipt(d.rungs[0], { wallClockMs: -1 })), /rung duration/);
    assert.throws(() => l.record(receipt(d.rungs[0], { passed: "yes" as never })), /rung verdict/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("generated artifacts write, stay current, and refuse to clobber hand edits", () => {
  const dir = mkdtempSync(join(tmpdir(), "ladder-"));
  try {
    const g = new GeneratedArtifacts(dir);
    const first = g.generate("nested/ladder.json", "{\"a\":1}\n", []);
    assert.equal(first.written, true);
    assert.equal(g.read("nested/ladder.json"), "{\"a\":1}\n");
    const again = g.generate("nested/ladder.json", "{\"a\":1}\n", []);
    assert.equal(again.written, false);
    assert.match(again.reason, /already current/);
    // Rewriting with new content and unchanged inputs is allowed.
    assert.equal(g.generate("nested/ladder.json", "{\"a\":2}\n", []).written, true);
    // A hand edit is never silently overwritten.
    writeFileSync(join(dir, "nested/ladder.json"), "{\"hand\":true}\n");
    const refused = g.generate("nested/ladder.json", "{\"a\":3}\n", []);
    assert.equal(refused.written, false);
    assert.match(refused.reason, /edited outside the generator/);
    assert.equal(readFileSync(join(dir, "nested/ladder.json"), "utf8"), "{\"hand\":true}\n");
    assert.throws(() => g.generate("/abs/path", "x", []), /invalid generated path/);
    assert.throws(() => g.generate("../escape", "x", []), /invalid generated path/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("declareLadder writes a canonical declaration with its input digests", () => {
  const dir = mkdtempSync(join(tmpdir(), "ladder-"));
  try {
    const g = new GeneratedArtifacts(dir), d = ladder();
    const file = g.declareLadder(d);
    assert.equal(file.written, true);
    assert.equal(file.path, "ladder.json");
    assert.equal(summary(d.rungs[3]), inputsHash(DATA));
    const parsed = JSON.parse(readFileSync(join(dir, "ladder.json"), "utf8"));
    assert.deepEqual(parsed, JSON.parse(JSON.stringify(d)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
