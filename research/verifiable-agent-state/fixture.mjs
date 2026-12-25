// Run from a complete Future-Code checkout with Node 24. No model, network or
// external job is used. The fixtures follow tests/foundry/sovereignty.test.ts.
// Model proposals and verifier responses are scripted. SQLite, task leases,
// adjudication, retraction, transitive invalidation, and reads are upstream.
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contract, recipe, task } from "../../tests/foundry/fixtures.ts";
import { digest } from "../../src/harness/foundry/kernel.ts";
import { Store } from "../../src/harness/foundry/store.ts";
import { Scheduler } from "../../src/harness/foundry/scheduler.ts";
import { submitProposal, requireAdmission } from "../../src/harness/foundry/proposals.ts";
import { admitAdjudicationTask } from "../../src/harness/foundry/adjudication.ts";
import {
  proposeClaim, adjudicateClaim, currentClaim, retractClaim, claimGate,
} from "../../src/harness/foundry/claims.ts";
import { buildCheckpoint, planCompaction } from "../../packages/06-memory/src/compactor.ts";

const base = "c5b103a3c4badcedfbd6157d16ca205503313aa7";
const run = "recommendations";
const domains = Array.from({ length: 8 }, (_, i) => "d" + i);
// Four translation orbits. Each domain appears in exactly 12 triples.
const supports = [[0, 1, 2], [0, 1, 3], [0, 2, 4], [0, 3, 6]].flatMap(offsets =>
  domains.map((_, i) => offsets.map(k => domains[(i + k) % domains.length]).sort()));
assert.equal(new Set(supports.map(s => s.join())).size, 32);
for (const id of domains) assert.equal(supports.filter(s => s.includes(id)).length, 12);
const intermediate = id => "link-" + id;
const candidate = i => "option-" + i;
const readOnly = (id, deps = []) => ({ ...task(id, deps, []), goal: "Inspect " + id });

// Synthetic, always-passing checker receipts for the seed state only. Foundry
// still enforces the contract, bound evidence, lease and claim dependency pins.
function finish(scheduler, lease, spec, artifact) {
  assert.equal(lease.taskId, spec.id);
  const checks = [{ id: "behavior", verdict: "PASS" }];
  if (artifact.claimJudgment) checks.push({ id: "claim-adjudication", verdict: "PASS" });
  const measurement = { tokens: 0, costUsd: 0 };
  const artifactHash = digest(artifact);
  assert.equal(scheduler.finish(lease, artifact, {
    contractHash: lease.contractHash, recipeHash: lease.recipeHash,
    verifierId: contract.verifierId, taskHash: digest(spec), artifactHash,
    metrics: { ...measurement, durationMs: 1 }, verification: { artifactHash, checks },
  }, measurement), true);
}

function supportClaim(s, q, capsule, id, dependencies) {
  const goal = capsule.task.id;
  const input = { id, statement: "Fixture prerequisite " + id, dependencies, evidenceIds: [] };
  const proposal = submitProposal(s, "CLAIM", input, capsule, "scripted-fixture");
  requireAdmission(s, proposal, value => assert.deepEqual(value, input));
  const claim = proposeClaim(s, run, goal, input, proposal.id);
  assert.equal(claim.status, "PROPOSED");
  const judge = readOnly("judge-" + id);
  admitAdjudicationTask(s, run, goal, "check-" + id, judge);
  const judgment = { claimId: id, version: claim.version,
    statementHash: claim.statementHash, verdict: "SUPPORTED" };
  finish(q, q.claim(run, "scripted-checker"), judge, { claimJudgment: judgment });
  const row = s.db.prepare("SELECT id FROM fabric_evidence WHERE run=? AND task=? AND kind='independent-verification'")
    .get(run, judge.id);
  const result = adjudicateClaim(s, run, id, claim.version, row.id);
  assert.equal(result.status, "SUPPORTED");
  assert.equal(result.version, 2);
}

async function seed(root) {
  const s = await Store.open(root);
  try {
    s.initialize({ ...contract, limits: { ...contract.limits, timeoutMs: 120000 } },
      { ...recipe, timeoutMs: 90000 });
    const q = new Scheduler(s);
    const roots = readOnly("roots"), options = readOnly("options", [roots.id]);
    q.start([roots, options], s.active(), Date.now(), run);
    const first = q.claim(run, "fixture"), firstCapsule = q.capsule(first);
    for (const id of domains) {
      supportClaim(s, q, firstCapsule, id, []);
      supportClaim(s, q, firstCapsule, intermediate(id), [id]);
    }
    finish(q, first, roots, { domains });
    const second = q.claim(run, "fixture"), secondCapsule = q.capsule(second);
    supports.forEach((ids, i) => supportClaim(s, q, secondCapsule, candidate(i), ids.map(intermediate)));
    finish(q, second, options, { count: supports.length });
    assert.equal(q.claim(run, "finalize"), null);
    assert.equal(q.status(run), "PASS");
    assert.deepEqual(claimGate(s, run), { staleClaims: 0, openClaimConflicts: 0 });
  } finally { s.close(); }
}

// Counterfactuals share the same turn metadata, objective and fixed clock.
// Vary each tool result between equal-length live and withdrawn flags. The
// compactor accepts footprints, not the tool result contents or the ledger.
// These projections do not grant admission, integration or completion.
function checkpointFor(s) {
  const flags = domains.map(id => currentClaim(s, run, id).status === "SUPPORTED" ? "1" : "0");
  const turns = Array.from({ length: 40 }, (_, i) => ({
    turn: i + 1, tokens: 90, pinned: i < 3,
    toolResultBytes: Buffer.byteLength("live=" + flags[i % domains.length]),
  }));
  const scope = { threadId: "inspect", objective: "Recommend the first supported read-only inspection",
    policy: { highWatermarkRatio: 0.85, lowWatermarkRatio: 0.35,
      minKeepRecentTurns: 4, staleToolResultBytes: 1024 },
    windowTokens: 4000, currentTokens: 3600, turns, now: () => new Date(0) };
  const plan = planCompaction(scope);
  assert.equal(plan.compact, true);
  assert.deepEqual(plan.staleResults, []);
  const cp = buildCheckpoint(scope, plan.staleResults, plan.keepRecentTurns, scope.now);
  assert.deepEqual(plan.checkpoint, cp);
  return cp;
}

async function evaluate(root, mask) {
  const s = await Store.open(root);
  try {
    const failed = domains.filter((_, i) => mask & (1 << i));
    for (const id of failed) retractClaim(s, run, id, 2, "Fixture withdrawal");
    for (const id of domains) {
      assert.equal(currentClaim(s, run, id).status, failed.includes(id) ? "RETRACTED" : "SUPPORTED");
      assert.equal(currentClaim(s, run, intermediate(id)).status, failed.includes(id) ? "STALE" : "SUPPORTED");
    }
    // This priority rule is local to the experiment. It reads real, current
    // adjudicated claim heads. The membership formula is only the test oracle.
    const heads = supports.map((_, i) => currentClaim(s, run, candidate(i)));
    const first = heads.findIndex(c => c.status === "SUPPORTED");
    const winner = first === -1 ? null : first;
    const live = supports.map(ids => ids.every(id => !failed.includes(id)));
    assert.deepEqual(heads.map(c => c.status), live.map(x => x ? "SUPPORTED" : "STALE"));
    const gate = claimGate(s, run);
    assert.equal(gate.openClaimConflicts, 0);
    assert.equal(gate.staleClaims, failed.length + live.filter(x => !x).length);
    assert.equal(new Scheduler(s).status(run), "PASS"); // Historical task status only.
    return { row: { failed, winner, ...gate }, checkpoint: checkpointFor(s) };
  } finally { s.close(); }
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), "fc-recommendations-"));
  try {
    await seed(root);
    // Restore a closed private SQLite snapshot for each counterfactual. The
    // immutable artifact directory may be shared. No live store is replaced.
    const db = join(root, "state.sqlite"), pristine = join(root, "seed.sqlite");
    assert(!existsSync(db + "-wal"));
    copyFileSync(db, pristine);
    const cases = [];
    let checkpoint;
    for (let mask = 0; mask < (1 << domains.length); mask++) {
      assert(!existsSync(db + "-wal") && !existsSync(db + "-shm"));
      copyFileSync(pristine, db);
      const result = await evaluate(root, mask);
      checkpoint ??= result.checkpoint;
      assert.equal(JSON.stringify(checkpoint), JSON.stringify(result.checkpoint));
      cases.push(result.row);
    }
    const decisions = new Set(cases.map(c => c.winner));
    assert.equal(decisions.size, supports.length + 1);
    const description = "Synthetic read-only recommendation query, scripted proposals and checks. " +
      "Real Foundry adjudication and retraction. Zero-based first supported row, null if none. " +
      "One shared compactor projection with a fixed clock. An available recommendation " +
      "does not override run-wide stale-claim or other completion gates.";
    const summary = { masks: cases.length, distinctCheckpoints: 1, distinctDecisions: decisions.size,
      noWinner: cases.filter(c => c.winner === null).length,
      winnerWithStaleGate: cases.filter(c => c.winner !== null && c.staleClaims > 0).length };
    const output = { base, description, domains, supports, summary, checkpoint, cases };
    writeFileSync(new URL("./fixture.json", import.meta.url), JSON.stringify(output, null, 2) + "\n");
    console.log(JSON.stringify(summary));
  } finally { rmSync(root, { recursive: true, force: true }); }
}
await main();
