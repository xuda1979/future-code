/**
 * M5 gate test (design §4.4, milestone gate §353).
 *
 * Design gate (§353), verbatim:
 *   "Full CI suite (core-offline-ci.yml, chip-verification.yml,
 *    hact-journal-evidence.yml, surface-ci.yml, productivity-frontier.yml)
 *    green end-to-end; 100% rejection of forged/cached test outputs lacking
 *    valid per-run salted_nonce HMAC in HACT certificates."
 *
 * This gate replays the clean-room HACT semantics deterministically against the
 * real plumbing (mirroring how m1/m2/m3/m4 replay their benchmark semantics):
 *   - Gate 1: a forged certificate (HMAC computed by a would-be attacker over
 *     made-up content) is rejected — the verifier's re-derivation does not match.
 *   - Gate 2: tampered content (fields edited after issuance) is rejected.
 *   - Gate 3: a replayed certificate (valid HMAC, but a different expected
 *     per-run salted nonce) is rejected as cached/replayed output from another run.
 *   - Gate 4: a missing/weak salted_nonce (< 16 chars) is rejected.
 *   - Gate 5: a legitimate runCleanRoomGate + gate run yields an accepted
 *     certificate whose salted nonce is echoed inside the signed verdict,
 *     whose HMAC re-derives from the certificate content alone, and whose
 *     GateRegistry evidence hyperedge records cert_id / salted_nonce /
 *     salted_nonce_hmac / inputs_merkle_root / verifier_sha256 / metrics (design
 *     lines 305-307 + 350-353).
 *   - Gate 6: WorkflowSupervisor only commits VERIFIED_COMPLETE when the
 *     out-of-band CleanRoomVerdict is accepted; a forged/cached rejection keeps
 *     the node PENDING (design line 306: no self-reported transition).
 *
 * All tests are offline and deterministic: pure TS + node:crypto, no python,
 * no ledger WAL, no spawned processes.
 *
 * Run: PATH=~/.nvm/versions/node/v22.16.0/bin:$PATH \
 *        node --experimental-strip-types --test --test-concurrency=1 \
 *        tests/startup/m5-clean-room-gate.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  sha256Hex,
  createSaltedNonce,
  inputsMerkleRoot,
  certificateContentForHmac,
  hmacForCertificate,
  verifyHactCertificate,
  runCleanRoomGate,
} from "../../packages/08-fleet/src/verifier.ts";
import { GateRegistry } from "../../packages/03-ledger/src/hact/certificates.ts";
import type { HactCertificate } from "../../packages/03-ledger/src/hact/types.ts";
import {
  parseWorkflowMarkdown,
  WorkflowSupervisor,
} from "../../packages/08-fleet/src/workflow.ts";
import type { CleanRoomVerdict } from "../../packages/08-fleet/src/verifier.ts";

const CERT_ID = "m5-gate-cert";
const ROOT = "".padEnd(16, "0");
const VERIFIER_SRC = "#!/bin/sh\n# immutable verification script overlaid from main\n";

function legitCert(saltedNonce: string, rootHash = ROOT): HactCertificate {
  const cert: HactCertificate = {
    certId: CERT_ID,
    rootHash,
    verdict: "PASS",
    saltedNonce,
    hmacSha256: "",
    issuedAtIso: new Date().toISOString(),
  };
  cert.hmacSha256 = hmacForCertificate(saltedNonce, certificateContentForHmac(cert));
  return cert;
}

test("Gate 1: forged certificate (attacker HMAC over made-up content) is rejected", () => {
  const forged = legitCert(createSaltedNonce());
  // An attacker replaces the HMAC with an HMAC computed over DIFFERENT content
  // (e.g. a pre-baked fake result whose fields they cannot predict the nonce for).
  forged.verdict = "UNKNOWN"; // tamper: silently change the verdict
  forged.hmacSha256 = hmacForCertificate(forged.saltedNonce, "attacker-picked-content\n");
  const verdict = verifyHactCertificate(forged);
  assert.equal(verdict.accepted, false);
  assert.match(verdict.reason, /hmac mismatch/);
});

test("Gate 2: tampered certificate content (fields edited after issuance) is rejected", () => {
  const cert = legitCert(createSaltedNonce());
  // Tamper with the signed content after issuance while keeping the old HMAC.
  const tampered: HactCertificate = { ...cert, verdict: "FAIL" };
  const verdict = verifyHactCertificate(tampered);
  assert.equal(verdict.accepted, false);
  assert.match(verdict.reason, /hmac mismatch/);
});

test("Gate 3: replayed certificate (valid HMAC, wrong per-run nonce) is rejected", () => {
  const cert = legitCert(createSaltedNonce());
  // The clean-room runner expected a DIFFERENT per-run nonce this run.
  const expectedThisRun = createSaltedNonce();
  const verdict = verifyHactCertificate(cert, expectedThisRun);
  assert.equal(verdict.accepted, false);
  assert.match(verdict.reason, /salted_nonce mismatch/);
});

test("Gate 4: missing/weak salted_nonce (< 16 chars) is rejected", () => {
  const weak = legitCert("short");
  assert.equal(verifyHactCertificate(weak).accepted, false);
  assert.match(verifyHactCertificate(weak).reason, /missing\/weak salted_nonce/);
  const missing: HactCertificate = { ...legitCert(createSaltedNonce()), saltedNonce: "" };
  assert.equal(verifyHactCertificate(missing).accepted, false);
});

test("Gate 5: legitimate clean-room run — nonce echoed in signed verdict, HMAC re-derives, registry hyperedge recorded", () => {
  const registry = new GateRegistry(ROOT);
  const sampleNonce = createSaltedNonce();
  const result = runCleanRoomGate(
    {
      certId: CERT_ID,
      rootHash: ROOT,
      verdict: "PASS",
      inputFiles: ["tests/startup/m5-clean-room-gate.test.ts", "packages/08-fleet/src/verifier.ts"],
      verifierScriptContent: VERIFIER_SRC,
      gateId: "m5-clean-room",
    },
    registry,
  );
  // HACT verifier injected its own per-run nonce; it is echoed in the signed verdict.
  assert.equal(result.verdict.accepted, true);
  assert.equal(result.verdict.saltedNonceEcho, result.saltedNonce);
  assert.ok(result.saltedNonce.length >= 16);
  // The certificate's HMAC re-derives from the certificate content ALONE (no registry).
  const rederived = hmacForCertificate(
    result.cert.saltedNonce,
    certificateContentForHmac(result.cert),
  );
  assert.equal(rederived, result.cert.hmacSha256);
  // The certificate verifies against its own expected nonce.
  assert.equal(verifyHactCertificate(result.cert, result.saltedNonce).accepted, true);
  // inputs_merkle_root is the deterministic fold over the ACTUAL input file list
  // (not the cert id): recompute it independently and require 16 hex chars.
  const INPUT_FILES = [
    "tests/startup/m5-clean-room-gate.test.ts",
    "packages/08-fleet/src/verifier.ts",
  ] as const;
  const expectedRoot = inputsMerkleRoot([...INPUT_FILES]);
  assert.equal(result.inputsMerkleRoot, expectedRoot);
  assert.match(result.inputsMerkleRoot, /^[0-9a-f]{16}$/);
  // Registry hyperedge fields (design lines 305-307).
  const evidence = result.evidence;
  assert.equal(evidence.details.inputs_merkle_root, expectedRoot);
  assert.equal(evidence.gateId, "m5-clean-room");
  assert.equal(evidence.verdict, "PASS");
  assert.equal(evidence.details.salted_nonce, result.saltedNonce);
  assert.equal(evidence.details.salted_nonce_hmac, result.cert.hmacSha256);
  assert.equal(evidence.details.cert_id, CERT_ID);
  assert.equal(typeof evidence.details.inputs_merkle_root, "string");
  assert.equal(evidence.details.verifier_sha256, sha256Hex(VERIFIER_SRC));
  const metrics = evidence.details.metrics as { inputCount: number; gateCount: number; elapsedMs: number };
  assert.equal(metrics.inputCount, 2);
  assert.ok(metrics.gateCount >= 1);
  assert.ok(metrics.elapsedMs >= 0);
  // Rejected replay of the SAME certificate under a fresh expected nonce.
  assert.equal(verifyHactCertificate(result.cert, sampleNonce).accepted, false);
});

test("Gate 6: WorkflowSupervisor never commits VERIFIED_COMPLETE on a self-reported result", () => {
  const nodes = parseWorkflowMarkdown(`# WORKFLOW.md

## node: clean-room-bound
\`\`\`yaml
id: clean-room-bound
milestone: M5
action: run_clean_room_gate
verification:
  gate: run_clean_room_gate
  timeout_s: 600
\`\`\`
This node's completion must be granted only by the out-of-band verifier.
`);
  const wf = new WorkflowSupervisor(nodes, [], (): CleanRoomVerdict => ({
    certId: "clean-room-bound",
    accepted: false,
    reason: "hmac mismatch — forged/cached output lacking valid per-run salted_nonce HMAC",
    verifiedAtIso: new Date().toISOString(),
    saltedNonceEcho: "",
    inputsMerkleRoot: "n/a",
    verifierSha256: "n/a",
    metrics: { inputCount: 0, gateCount: 0, elapsedMs: 0 },
  }));
  wf.ready();
  assert.equal(wf.claim("clean-room-bound"), true);
  const rejected = wf.certify("clean-room-bound");
  assert.equal(rejected.accepted, false);
  assert.equal(wf.task("clean-room-bound")!.state, "PENDING");
  assert.ok(wf.task("clean-room-bound")!.lastError!.includes("hmac mismatch"));
});
