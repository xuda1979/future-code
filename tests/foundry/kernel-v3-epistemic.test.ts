import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../../src/harness/foundry/store.ts";
import {
  installEpistemicTables, registerEpistemicNode, currentEpistemicNode,
  admitPremises, cascadeStale, promoteToVerified, refuteNode,
  registerProbe, premiseDriftIndex, epistemicGateSnapshot,
} from "../../src/harness/kernel-v3/epistemicGraph.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function openStore(): Promise<{ store: Store; root: string }> {
  const root = mkdtempSync(join(tmpdir(), "kv3-epistemic-"));
  const store = await Store.open(root);
  installEpistemicTables(store);
  return { store, root };
}

test("model-declared VERIFIED without evidence clamps to CONJECTURE", async () => {
  const { store, root } = await openStore();
  try {
    const node = registerEpistemicNode(store, { id: "bare", kind: "ASSUMPTION",
      statement: "model says this is settled", tier: "VERIFIED", isImplicit: true, evidencePtrs: [], dependsOn: [] });
    assert.equal(node.tier, "CONJECTURE");
    assert.equal(node.version, 1);
    const withEvidence = registerEpistemicNode(store, { id: "evidenced", kind: "CLAIM",
      statement: "observed directly", tier: "VERIFIED", isImplicit: false, evidencePtrs: ["ev-1"], dependsOn: [] });
    assert.equal(withEvidence.tier, "HIGH_CONF_PENDING");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("CONJECTURE premises fail implementation admission; VERIFIED passes", async () => {
  const { store, root } = await openStore();
  try {
    registerEpistemicNode(store, { id: "guess", kind: "ASSUMPTION", statement: "unverified guess",
      tier: "CONJECTURE", isImplicit: true, evidencePtrs: [], dependsOn: [] });
    let gate = admitPremises(store, [{ nodeId: "guess", minTier: "HIGH_CONF_PENDING" }]);
    assert.equal(gate.admitted, false);
    assert.deepEqual(gate.violations, ["guess"]);
    registerEpistemicNode(store, { id: "fact", kind: "CLAIM", statement: "verified fact",
      tier: "CONJECTURE", isImplicit: false, evidencePtrs: [], dependsOn: [] });
    promoteToVerified(store, "fact", "receipt-1");
    gate = admitPremises(store, [{ nodeId: "fact", minTier: "VERIFIED" }]);
    assert.equal(gate.admitted, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("CASCADE_STALE marks exactly hard-causal downstream, not weak edges", async () => {
  const { store, root } = await openStore();
  try {
    registerEpistemicNode(store, { id: "root", kind: "CLAIM", statement: "root", tier: "CONJECTURE", isImplicit: false, evidencePtrs: [], dependsOn: [] });
    promoteToVerified(store, "root", "r");
    registerEpistemicNode(store, { id: "hard", kind: "CODE_CONTRACT", statement: "hard child",
      tier: "HIGH_CONF_PENDING", isImplicit: false, evidencePtrs: ["e"], dependsOn: [{ id: "root", hardCausal: true }] });
    registerEpistemicNode(store, { id: "grand", kind: "CODE_CONTRACT", statement: "grandchild",
      tier: "HIGH_CONF_PENDING", isImplicit: false, evidencePtrs: ["e"], dependsOn: [{ id: "hard", hardCausal: true }] });
    registerEpistemicNode(store, { id: "weak", kind: "ASSUMPTION", statement: "weak child",
      tier: "CONJECTURE", isImplicit: false, evidencePtrs: [], dependsOn: [{ id: "root", hardCausal: false }] });
    const result = cascadeStale(store, "root");
    assert.deepEqual(result.cascadedStaleNodeIds.sort(), ["grand", "hard"]);
    assert.equal(currentEpistemicNode(store, "weak")!.stale, false);
    assert.equal(currentEpistemicNode(store, "hard")!.stale, true);
    assert.equal(currentEpistemicNode(store, "grand")!.stale, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("promotion clears stale and refutation cascades downstream", async () => {
  const { store, root } = await openStore();
  try {
    registerEpistemicNode(store, { id: "a", kind: "CLAIM", statement: "a", tier: "CONJECTURE", isImplicit: false, evidencePtrs: [], dependsOn: [] });
    registerEpistemicNode(store, { id: "b", kind: "CODE_CONTRACT", statement: "b",
      tier: "HIGH_CONF_PENDING", isImplicit: false, evidencePtrs: ["e"], dependsOn: [{ id: "a", hardCausal: true }] });
    refuteNode(store, "a", "counterexample found");
    assert.equal(currentEpistemicNode(store, "b")!.stale, true);
    registerProbe(store, "b", "probe-task-1", "HIGH_CONF_PENDING");
    promoteToVerified(store, "b", "probe-receipt");
    assert.equal(currentEpistemicNode(store, "b")!.stale, false);
    assert.equal(currentEpistemicNode(store, "b")!.tier, "VERIFIED");
    // A refuted node is deactivated: drift index reflects loss of active core.
    assert.ok(premiseDriftIndex(store, ["a"]) > 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("dependency cycles are rejected; unknown dependencies are rejected", async () => {
  const { store, root } = await openStore();
  try {
    registerEpistemicNode(store, { id: "x", kind: "CLAIM", statement: "x", tier: "CONJECTURE", isImplicit: false, evidencePtrs: [], dependsOn: [] });
    assert.throws(() => registerEpistemicNode(store, { id: "x", kind: "CLAIM", statement: "x2",
      tier: "CONJECTURE", isImplicit: false, evidencePtrs: [], dependsOn: [{ id: "x" }] }), /cycle/);
    assert.throws(() => registerEpistemicNode(store, { id: "y", kind: "CLAIM", statement: "y",
      tier: "CONJECTURE", isImplicit: false, evidencePtrs: [], dependsOn: [{ id: "missing" }] }), /unknown epistemic dependency/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("active node limit and snapshot accounting", async () => {
  const { store, root } = await openStore();
  try {
    for (let i = 0; i < 64; i++) registerEpistemicNode(store, { id: `n${i}`, kind: "ASSUMPTION",
      statement: `n${i}`, tier: "CONJECTURE", isImplicit: true, evidencePtrs: [], dependsOn: [] });
    assert.throws(() => registerEpistemicNode(store, { id: "overflow", kind: "ASSUMPTION",
      statement: "too many", tier: "CONJECTURE", isImplicit: true, evidencePtrs: [], dependsOn: [] }), /active epistemic node limit/);
    const snapshot = epistemicGateSnapshot(store);
    assert.equal(snapshot.totalNodes, 64);
    assert.equal(snapshot.byTier.CONJECTURE, 64);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
