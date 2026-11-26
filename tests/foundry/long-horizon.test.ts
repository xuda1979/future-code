import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InvariantsRatchet, deriveInvariantChecks } from "../../src/harness/invariants-ratchet.ts";
import { parseLHFlags, LH_FLAG_NAMES } from "../../src/harness/long-horizon-types.ts";

function workdir() {
  const dir = mkdtempSync(join(tmpdir(), "lh-ratchet-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  return dir;
}

test("invariant ratchet appends deterministic <200ms checks and runs them", () => {
  const dir = workdir();
  writeFileSync(join(dir, "src", "kernel.ts"), "export function write() {}\nexport const SIZE = 4;\n");
  const ratchet = new InvariantsRatchet(dir);
  const checks = deriveInvariantChecks(["src/kernel.ts"], 3,
    (p: string) => readFileSync(join(dir, p), "utf8"));
  assert.ok(checks.length >= 1);
  for (const check of checks) {
    assert.ok(check.budgetMs <= 200);
    ratchet.append(check);
  }
  // clean state: no trips
  const clean = ratchet.run(new Set(["src/kernel.ts"]));
  assert.deepEqual(clean.tripped, []);
  assert.ok(clean.withinBudget);
  // rename the exported symbol: trip with bounded trace
  writeFileSync(join(dir, "src", "kernel.ts"), "export function write2() {}\nexport const SIZE = 4;\n");
  const tripped = ratchet.run(new Set(["src/kernel.ts"]));
  assert.ok(tripped.tripped.length >= 1);
  const trace = ratchet.provenanceTrace(tripped.tripped);
  assert.ok(trace.startsWith("INVARIANT_RATCHET_TRIP"));
  assert.ok(trace.includes("epoch 3"));
  // trace stays compact (<=150 tokens ~ 600 chars)
  assert.ok(trace.length <= 600, `trace too long: ${trace.length}`);
});

test("json schema invariants detect type drift", () => {
  const dir = workdir();
  writeFileSync(join(dir, "config.json"), JSON.stringify({ port: 8080, name: "svc" }));
  const ratchet = new InvariantsRatchet(dir);
  const checks = deriveInvariantChecks(["config.json"], 1,
    (p: string) => readFileSync(join(dir, p), "utf8"));
  ratchet.append(checks[0]!);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ port: "8080", name: "svc" }));
  const result = ratchet.run(new Set(["config.json"]));
  assert.equal(result.tripped.length, 1);
});

test("ratchet lock file is kernel-guarded append-only state", () => {
  const dir = workdir();
  const ratchet = new InvariantsRatchet(dir);
  ratchet.append({ id: "assert:global:metric", kind: "fast_assertion", spec: "value >= 0", establishedEpoch: 0, budgetMs: 10 });
  const raw = JSON.parse(readFileSync(join(dir, ".control", "invariants.lock"), "utf8"));
  assert.equal(raw.checks.length, 1);
  assert.equal(raw.checks[0].id, "assert:global:metric");
  // reloaded ratchet keeps the check
  const reloaded = new InvariantsRatchet(dir);
  assert.equal(reloaded.size, 1);
});

test("over-budget invariant checks are rejected at append", () => {
  const dir = workdir();
  const ratchet = new InvariantsRatchet(dir);
  assert.throws(() => ratchet.append({ id: "x:y:z", kind: "ast_regex", spec: "a", establishedEpoch: 0, budgetMs: 500 }));
});

test("LH flags parse known names and ignore unknown", () => {
  const flags = parseLHFlags("invariant_ratchet, merge_train, bogus_flag");
  assert.equal(flags.has("invariant_ratchet"), true);
  assert.equal(flags.has("merge_train"), true);
  assert.equal(flags.has("bogus_flag"), false);
  assert.equal(flags.size, 2);
  assert.deepEqual(parseLHFlags(undefined).size, 0);
  assert.deepEqual([...LH_FLAG_NAMES].length, 5);
});
