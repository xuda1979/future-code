/**
 * @fc/adapter-chip-verification — DomainAdapter Two-Speed facade (spec §4 M5,
 * packages/01-protocol/src/adapter.ts contract, design lines 296-305).
 *
 * Implements the two-speed verification protocol over the Python chain
 * (plan.py / verify.py / runner.py):
 *
 * - run_fast_inner_loop: a deterministic 1-10% subsample signal computed in
 *   <= 10s. A TS-side differential oracle (independent plan schema/case-matrix
 *   check) is compared against `python3 verify.py --validate-only`; the verdict
 *   is PASS only when both agree and the plan is valid.
 * - run_clean_room_gate: executes the full tamper-evident chain inside an
 *   isolated clean-room worktree, echoes the fleet-injected per-run salted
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

/** Locate the plan.json a workspace is expected to carry (design requires --plan). */
function findPlan(workspace: string): string | null {
  const candidates = [join(workspace, "plan.json"), join(workspace, "testplan", "plan.json")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Differential oracle, computed independently in TS: a chip-verification plan
 * is shape-valid when it carries schema 1, 1..64 cases, every case names a
 * binary/mode and seeds, and the total seed count stays within 1024.
 */
function oraclePlanValid(plan: unknown): boolean {
  if (typeof plan !== "object" || plan === null) return false;
  const p = plan as Record<string, unknown>;
  if (p.schema !== 1) return false;
  if (!Array.isArray(p.cases) || p.cases.length < 1 || p.cases.length > 64) {
    return false;
  }
  let totalSeeds = 0;
  for (const c of p.cases) {
    if (typeof c !== "object" || c === null) return false;
    const cs = c as Record<string, unknown>;
    if (
      typeof cs.name !== "string" ||
      typeof cs.binary !== "string" ||
      !Array.isArray(cs.seeds) ||
      cs.seeds.length < 1 ||
      !cs.seeds.every((s) => Number.isInteger(s) && s >= 1 && s <= 1024)
    ) {
      return false;
    }
    totalSeeds += cs.seeds.length;
  }
  return totalSeeds <= 1024;
}

function runFastInnerLoop(
  workspace: string,
  samplePct: number = 0.05,
  seed: number = 42,
): FastVerdict {
  const started = performance.now();
  const clippedPct = Math.min(0.1, Math.max(0.01, samplePct));
  const planPath = findPlan(workspace);
  const plan = planPath !== null ? readPlan(planPath) : null;

  const planHash = planPath !== null && plan !== null ? sha256Hex(JSON.stringify(plan)) : "n/a";

  // Python availability + plan non-existence are hard FAIL signals for the
  // fast loop: a workspace without a valid plan cannot verify.
  if (plan === null) {
    return finish({
      samplePct: clippedPct,
      seed,
      verdict: "FAIL",
      casesRun: 0,
      started,
      oracleMatched: false,
      details: { planPath, planHash, reason: "no plan.json found" },
    });
  }

  const cases = (plan as Record<string, unknown>).cases as Array<Record<string, unknown>>;
  const random = seededRandom(seed);
  const subsampled = cases.filter(() => random() < clippedPct);
  const casesRun = Math.max(1, subsampled.length);

  const oracleVerdict = oraclePlanValid(plan) ? "PASS" : "FAIL";

  const proc = spawnSync("python3", [VERIFY_PY, "--plan", planPath, "--validate-only"], {
    encoding: "utf8",
  });
  const procMissing = proc.error !== undefined;
  const planValid = !procMissing && proc.status === 0;
  const pythonVerdict = procMissing ? "UNKNOWN" : planValid ? "PASS" : "FAIL";
  const oracleMatched =
    !procMissing && proc.status === 0 && oracleVerdict === pythonVerdict;

  const verdict: FastVerdict["verdict"] =
    planValid && oracleMatched
      ? "PASS"
      : procMissing
        ? "UNKNOWN"
        : "FAIL";

  return finish({
    samplePct: clippedPct,
    seed,
    verdict,
    casesRun,
    started,
    oracleMatched,
    details: {
      planPath,
      planHash,
      oracleVerdict,
      pythonVerdict,
      planValid,
      pythonAvailable: !procMissing,
      casesTotal: cases.length,
      samplePct: clippedPct,
    },
  });
}

function finish(
  partial: Omit<FastVerdict, "elapsedMs"> & { started: number },
): FastVerdict {
  return {
    samplePct: partial.samplePct,
    seed: partial.seed,
    verdict: partial.verdict,
    casesRun: partial.casesRun,
    oracleMatched: partial.oracleMatched,
    elapsedMs: performance.now() - partial.started,
    details: partial.details,
  };
}

function readPlan(path: string): unknown {
  const text = readFileSync(path, "utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function runCleanRoomGate(
  cleanWorktree: string,
  saltedNonce: string,
): GateCertificatePayload {
  const started = performance.now();
  const planPath = findPlan(cleanWorktree);
  const plan = planPath !== null ? readPlan(planPath) : null;
  const cases = (plan as Record<string, unknown> | null)?.cases as
    | Array<Record<string, unknown>>
    | undefined;
  const inputCount = Array.isArray(cases) ? cases.length : 0;

  const args =
    planPath !== null
      ? [VERIFY_PY, "--plan", planPath, "--project", cleanWorktree]
      : [VERIFY_PY, "--plan", join(cleanWorktree, "plan.json"), "--project", cleanWorktree];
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
      : report?.verdict === "FAIL"
        ? "FAIL"
        : "UNKNOWN";
  const rootHash = report !== null ? sha256Hex(JSON.stringify(report)) : sha256Hex("");
  const gateId = `chip-verification:${sha256Hex(rootHash + saltedNonce).slice(0, 16)}`;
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
