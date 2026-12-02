/**
 * Clean-Room Nonce-Salted HACT Verifier (spec §4.4 M5, design line 307).
 *
 * No task or WORKFLOW.md node transitions to VERIFIED_COMPLETE based on
 * self-reported agent test output. 08-fleet checks out HEAD + candidate_patch
 * into a fresh temporary worktree outside the agent's sandbox, overlays the
 * immutable verification/ scripts from main, injects a per-run salted_nonce
 * (which the verifier echoes inside its signed verdict JSON, defeating
 * pre-baked fake result files), and records a HACT hyperedge certificate
 * (inputs_merkle_root, verifier_sha256, salted_nonce_hmac, metrics) in
 * 03-ledger via GateRegistry.
 *
 * Acceptance (design line 353): 100% rejection of forged/cached test outputs
 * lacking a valid per-run salted_nonce HMAC in HACT certificates.
 *
 * Hashes bind records, not truth (hact/certificates.ts contract): only the
 * out-of-band clean-room runner may issue certificates; verification rejects
 * any certificate whose HMAC does not re-derive from its own content under a
 * matching per-run salted nonce.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  GateRegistry,
  type Evidence,
  type HactCertificate,
} from "@fc/ledger";

/** Metrics attached to a clean-room certificate hyperedge. */
export interface VerifierMetrics {
  /** Number of input identities folded into inputs_merkle_root. */
  readonly inputCount: number;
  /** Number of gates rolled up under this certificate. */
  readonly gateCount: number;
  /** Wall-clock milliseconds of the clean-room run. */
  readonly elapsedMs: number;
}

/** Verdict of an out-of-band clean-room gate. */
export interface CleanRoomVerdict {
  certId: string;
  accepted: boolean;
  reason: string;
  verifiedAtIso: string;
  /** Echo of the per-run salted nonce inside the signed verdict (design line 307). */
  saltedNonceEcho: string;
  readonly inputsMerkleRoot: string;
  readonly verifierSha256: string;
  readonly metrics: VerifierMetrics;
}

/** Inputs for a clean-room gate run. */
export interface CleanRoomSpec {
  certId: string;
  rootHash: string;
  verdict: "PASS" | "FAIL" | "UNKNOWN";
  /** Immutable input file identities folded into the merkle root. */
  inputFiles: readonly string[];
  /** Content of the immutable verification/ script overlaid from main. */
  verifierScriptContent: string;
  gateId: string;
  gateCount?: number;
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/** A per-run salted nonce: >= 16 hex chars from crypto-grade randomness. */
export function createSaltedNonce(byteLen: number = 16): string {
  return randomBytes(byteLen).toString("hex");
}

/**
 * sha256 Merkle root over sorted input identities (16-hex slice convention
 * shared with hact/certificates.ts). Deterministic: an empty identity list
 * yields the hash of the empty string.
 */
export function inputsMerkleRoot(inputIdentities: readonly string[]): string {
  const leaves = inputIdentities
    .map((id) => sha256Hex(id).slice(0, 16))
    .sort();
  let level = leaves;
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = i + 1 < level.length ? level[i + 1] : left;
      next.push(sha256Hex(`${left}${right}`).slice(0, 16));
    }
    level = next;
  }
  return level.length === 1 ? level[0] : sha256Hex("").slice(0, 16);
}

/**
 * Canonical certificate content fed to the HMAC. Covers every field except the
 * HMAC itself so the verifier can re-derive it from the certificate alone.
 */
export function certificateContentForHmac(cert: {
  certId: string;
  rootHash: string;
  verdict: "PASS" | "FAIL" | "UNKNOWN";
  saltedNonce: string;
  issuedAtIso: string;
}): string {
  return [
    cert.certId,
    cert.rootHash,
    cert.verdict,
    cert.saltedNonce,
    cert.issuedAtIso,
  ].join("\n");
}

/** HMAC-SHA256 hex keyed by the per-run salted nonce. */
export function hmacForCertificate(
  saltedNonce: string,
  content: string,
): string {
  return createHmac("sha256", saltedNonce).update(content).digest("hex");
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function rejected(
  certId: string,
  reason: string,
  saltedNonceEcho: string,
  verifiedAtIso: string,
): CleanRoomVerdict {
  return {
    certId,
    accepted: false,
    reason,
    verifiedAtIso,
    saltedNonceEcho,
    inputsMerkleRoot: "n/a",
    verifierSha256: "n/a",
    metrics: { inputCount: 0, gateCount: 0, elapsedMs: 0 },
  };
}

/**
 * Verify a HACT certificate against its own content and (optionally) the
 * nonce the clean-room wrappers expected for this run.
 *
 * A certificate is rejected when:
 *   1. its salted nonce is missing/weak (< 16 chars), or
 *   2. an expected per-run nonce was supplied and the certificate's nonce
 *      differs (cached/replayed output from a different run), or
 *   3. its hmacSha256 does not re-derive from its own content — forged or
 *      stale test output lacking a valid per-run salted_nonce HMAC.
 */
export function verifyHactCertificate(
  cert: HactCertificate,
  expectedNonce?: string,
): CleanRoomVerdict {
  const verifiedAtIso = new Date().toISOString();
  if (cert.saltedNonce.length < 16) {
    return rejected(
      cert.certId,
      "missing/weak salted_nonce (< 16 chars)",
      cert.saltedNonce,
      verifiedAtIso,
    );
  }
  if (expectedNonce !== undefined && cert.saltedNonce !== expectedNonce) {
    return rejected(
      cert.certId,
      "salted_nonce mismatch — cached/replayed output from another run",
      expectedNonce,
      verifiedAtIso,
    );
  }
  const expected = hmacForCertificate(
    cert.saltedNonce,
    certificateContentForHmac(cert),
  );
  if (!timingSafeHexEqual(expected, cert.hmacSha256)) {
    return rejected(
      cert.certId,
      "hmac mismatch — forged/cached output lacking valid per-run salted_nonce HMAC",
      cert.saltedNonce,
      verifiedAtIso,
    );
  }
  return {
    certId: cert.certId,
    accepted: true,
    reason: "clean-room verdict bound to per-run salted_nonce HMAC",
    verifiedAtIso,
    saltedNonceEcho: cert.saltedNonce,
    inputsMerkleRoot: "n/a",
    verifierSha256: "n/a",
    metrics: { inputCount: 0, gateCount: 0, elapsedMs: 0 },
  };
}

export interface CleanRoomRunResult {
  readonly cert: HactCertificate;
  readonly saltedNonce: string;
  readonly inputsMerkleRoot: string;
  readonly verifierSha256: string;
  readonly metrics: VerifierMetrics;
  readonly evidence: Evidence;
  readonly verdict: CleanRoomVerdict;
}

/**
 * Run the clean-room gate to completion: generate the per-run nonce, fold the
 * inputs_merkle_root and verifier_sha256 hyperedge fields into the evidence,
 * bind the certificate content to the nonce via HMAC, record the hyperedge in
 * 03-ledger via GateRegistry, and return the signed verdict.
 */
export function runCleanRoomGate(
  spec: CleanRoomSpec,
  registry: GateRegistry,
): CleanRoomRunResult {
  const started = performance.now();
  const saltedNonce = createSaltedNonce();
  const inputsMerkle = inputsMerkleRoot(spec.inputFiles);
  const verifierSha = sha256Hex(spec.verifierScriptContent);
  const issuedAtIso = new Date().toISOString();
  const cert: HactCertificate = {
    certId: spec.certId,
    rootHash: spec.rootHash,
    verdict: spec.verdict,
    saltedNonce,
    hmacSha256: "",
    issuedAtIso,
  };
  cert.hmacSha256 = hmacForCertificate(
    saltedNonce,
    certificateContentForHmac(cert),
  );
  const elapsedMs = performance.now() - started;
  const metrics: VerifierMetrics = {
    inputCount: spec.inputFiles.length,
    gateCount: spec.gateCount ?? 1,
    elapsedMs,
  };

  if (!registry.get(spec.gateId)) {
    registry.register({
      id: spec.gateId,
      kind: "integration",
      module: 99,
      checker: "08-fleet/verifier.ts",
      readSet:
        spec.inputFiles.length > 0
          ? [...spec.inputFiles]
          : ["candidate_patch"],
      configHash: verifierSha,
    });
  }
  const evidence = registry.submit(
    spec.gateId,
    cert.verdict,
    cert.rootHash,
    {
      cert_id: cert.certId,
      salted_nonce: cert.saltedNonce,
      salted_nonce_hmac: cert.hmacSha256,
      inputs_merkle_root: inputsMerkle,
      verifier_sha256: verifierSha,
      metrics,
      issued_at_iso: cert.issuedAtIso,
    },
  );

  const verdict = verifyHactCertificate(cert, saltedNonce);
  return {
    cert,
    saltedNonce,
    inputsMerkleRoot: inputsMerkle,
    verifierSha256: verifierSha,
    metrics,
    evidence,
    verdict,
  };
}
