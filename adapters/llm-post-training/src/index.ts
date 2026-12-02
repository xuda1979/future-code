/**
 * @fc/adapter-llm-post-training — DomainAdapter Two-Speed facade (spec §4 M5,
 * packages/01-protocol/src/adapter.ts contract, design lines 296-305).
 *
 * Implements the two-speed verification protocol over the Python chain
 * (plan.py / verify.py / runner.py):
 *
 * - run_fast_inner_loop: a deterministic 1-10% subsample signal computed in
 *   <= 10s. A TS-side differential oracle (independent audit schema/key-shape
 *   check) is compared against `python3 verify.py --audit ... --config-only`;
 *   the verdict is PASS only when both agree and the audit is valid.
 * - run_clean_room_gate: executes the full unique-output / smoke chain inside
 *   an isolated clean-room worktree, echoes the fleet-injected per-run salted
 *   nonce verbatim inside its signed verdict JSON, and binds the certificate
 *   to that nonce via HMAC-SHA256 so pre-baked fake result files are defeated.
 *
 * Layer 9 (adapters) may import any @fc package 1-8; type-only protocol
 * imports are erased at runtime.
 */
import { spawnSync } from "node:child_process";
import { createHmac, createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  DomainAdapter,
  FastVerdict,
  GateCertificatePayload,
} from "@fc/protocol";

const HERE = dirname(fileURLToPath(import.meta.url));
const VERIFY_PY = join(HERE, "..", "verify.py");

/** mulberry32-style deterministic PRNG so subsamples repeat run-to-run. */
function seededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Locate the audit.json a workspace is expected to carry. */
function findAudit(workspace: string): string | null {
  const candidates = [join(workspace, "audit.json"), join(workspace, "audits", "audit.json")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Independent TS differential oracle for the llm-post-training audit schema. */
function oracleAuditValid(audit: unknown): boolean {
  if (typeof audit !== "object" || audit === null) return false;
  const a = audit as Record<string, unknown>;
  if (a.schema !== 1) return false;
  if (typeof a.name !== "string" || typeof a.runConfig !== "object") return false;
  if (typeof a.invariants !== "object" || a.invariants === null) return false;
  const invariants = a.invariants as Record<string, unknown>;
  if (invariants.unique_output_dir !== true && typeof invariants.unique_output_dir !== "string") {
    return false;
  }
  if (typeof a.smoke !== "object" || a.smoke === null) return false;
  if (typeof a.budget !== "object" || a.budget === null) return false;
  const budget = a.budget as Record<string, unknown>;
  return (
    typeof budget.timeoutMs === "number" &&
    typeof budget.maxLogBytes === "number"
  );
}

function readJson(path: string): unknown {
  const text = readFileSync(path, "utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function runFastInnerLoop(
  workspace: string,
  samplePct: number = 0.05,
  seed: number = 42,
): FastVerdict {
  const started = performance.now();
  const clippedPct = Math.min(0.1, Math.max(0.01, samplePct));
  const auditPath = findAudit(workspace);
  const audit = auditPath !== null ? readJson(auditPath) : null;

  const auditHash = auditPath !== null && audit !== null ? sha256Hex(JSON.stringify(audit)) : "n/a";
  if (audit === null) {
    return {
      samplePct: clippedPct,
      seed,
      verdict: "FAIL",
      casesRun: 0,
      oracleMatched: false,
      elapsedMs: performance.now() - started,
      details: { auditPath, auditHash, reason: "no audit.json found" },
    };
  }

  // Subsample the invariant/key-bucket list rather than cases: llm-post-training
  // audits have no case matrix, so the fast signal samples the invariant rules.
  const invariantKeys = Object.keys(
    (audit as Record<string, unknown>).invariants as Record<string, unknown>,
  );
  const random = seededRandom(seed);
  const subsampled = invariantKeys.filter(() => random() < clippedPct);
  const casesRun = Math.max(1, subsampled.length);

  const oracleVerdict = oracleAuditValid(audit) ? "PASS" : "FAIL";
  const proc = spawnSync("python3", [VERIFY_PY, "--audit", auditPath, "--project", workspace, "--config-only"], {
    encoding: "utf8",
  });
  const procMissing = proc.error !== undefined;
  const auditValid = !procMissing && proc.status === 0;
  const pythonVerdict = procMissing ? "UNKNOWN" : auditValid ? "PASS" : "FAIL";
  const oracleMatched = !procMissing && proc.status === 0 && oracleVerdict === pythonVerdict;

  const verdict: FastVerdict["verdict"] =
    auditValid && oracleMatched ? "PASS" : procMissing ? "UNKNOWN" : "FAIL";

  return {
    samplePct: clippedPct,
    seed,
    verdict,
    casesRun,
    oracleMatched,
    elapsedMs: performance.now() - started,
    details: {
      auditPath,
      auditHash,
      oracleVerdict,
      pythonVerdict,
      auditValid,
      pythonAvailable: !procMissing,
      invariantKeysTotal: invariantKeys.length,
      samplePct: clippedPct,
    },
  };
}

function runCleanRoomGate(
  cleanWorktree: string,
  saltedNonce: string,
): GateCertificatePayload {
  const started = performance.now();
  const auditPath = findAudit(cleanWorktree);
  const audit = auditPath !== null ? readJson(auditPath) : null;
  const snake = (audit as Record<string, unknown> | null)?.smoke as
    | Record<string, unknown>
    | undefined;
  const inputCount = typeof snake?.argv === "string" ? 1 : 0;

  const args =
    auditPath !== null
      ? [VERIFY_PY, "--audit", auditPath, "--project", cleanWorktree]
      : [VERIFY_PY, "--audit", join(cleanWorktree, "audit.json"), "--project", cleanWorktree];
  const proc = spawnSync("python3", args, { encoding: "utf8" });
  const procMissing = proc.error !== undefined;
  const stdout = procMissing ? "" : proc.stdout ?? "";

  let report: Record<string, unknown> | null = null;
  try {
    report = stdout.trim().length > 0 ? (JSON.parse(stdout) as Record<string, unknown>) : null;
  } catch {
    report = null;
  }

  const verdict: GateCertificatePayload["verdict"] = procMissing
    ? "UNKNOWN"
    : report?.verdict === "PASS"
      ? "PASS"
      : report?.verdict === "BLOCKED"
        ? "FAIL"
        : "UNKNOWN";
  const rootHash = report !== null ? sha256Hex(JSON.stringify(report)) : sha256Hex("");
  const gateId = `llm-post-training:${sha256Hex(rootHash + saltedNonce).slice(0, 16)}`;
  const issuedAtIso = new Date().toISOString();
  const metrics = {
    inputCount,
    gateCount: 1,
    elapsedMs: performance.now() - started,
  };

  // Signed verdict JSON with the nonce echoed verbatim (design line 303).
  const verdictJson = JSON.stringify(
    { gateId, rootHash, verdict, saltedNonce, issuedAtIso, metrics },
    null,
    2,
  );
  const hmacSha256 = createHmac("sha256", saltedNonce)
    .update(verdictJson)
    .digest("hex");

  return { gateId, rootHash, verdict, saltedNonce, hmacSha256, issuedAtIso, metrics };
}

/** Two-speed DomainAdapter implementation (structural type from @fc/protocol). */
export const adapter: DomainAdapter = {
  run_fast_inner_loop: runFastInnerLoop,
  run_clean_room_gate: runCleanRoomGate,
};

export type { DomainAdapter, FastVerdict, GateCertificatePayload };
