/**
 * high_risk — dual gate for destructive operations.
 *
 * Gap: a worker that decides to "clean up" can `rm -rf` a baseline weight
 * directory or `git reset --hard` away another branch's work, and the only thing
 * standing in the way is a static path scope. A path scope is not a risk model:
 * a single allowed directory can contain the only copy of a promoted checkpoint.
 *
 * This module classifies a call as HIGH_RISK, and a HIGH_RISK call executes only
 * after (1) an automatic CoW/hardlink snapshot with a verified rollback script
 * exists, and (2) an independent non-worker sign-off (verifier or operator). It
 * is pure: classification and gate evaluation are functions of the call and the
 * sign-off record. The caller performs the snapshot and the sign-off.
 */
import { invariant } from "../../foundry/kernel.ts";

export const HIGH_RISK_SCHEMA = 1;

export type RiskClass = "LOW" | "MEDIUM" | "HIGH";

export interface RiskAssessment {
  risk: RiskClass;
  reasons: string[];
}

/** Destructive argv patterns. Matched on the literal command string; the caller
 *  passes the exact argv it intends to run (no shell expansion in core). */
const DESTRUCTIVE_PATTERNS: readonly { re: RegExp; reason: string }[] = [
  { re: /\brm\s+-rf?\b/, reason: "recursive force delete" },
  { re: /\bgit\s+reset\s+--hard\b/, reason: "git history/working-tree rewrite" },
  { re: /\bgit\s+push\s+(?:--force|-f)\b/, reason: "force push rewrites remote history" },
  { re: /\bgit\s+clean\s+-[a-z]*f/, reason: "destructive clean of untracked files" },
  { re: /\btruncate\b/, reason: "in-place truncation" },
  { re: /\bdd\s+.*\bof=/, reason: "raw block/device write" },
  { re: /\bmkfs\b/, reason: "filesystem format" },
];

/** Paths whose overwrite/deletion is always high risk regardless of command:
 *  promoted weights, baselines, and any caller-declared protected prefix. */
export interface RiskContext {
  /** Caller-declared protected prefixes (baseline weights, promoted checkpoints). */
  protectedPrefixes: readonly string[];
  /** True when the target is outside all of the caller's owned leases. */
  outsideOwnedLease?: boolean;
}

/** Classify a command (argv joined) and the paths it touches. */
export function assessRisk(argv: readonly string[], touchedPaths: readonly string[], ctx: RiskContext): RiskAssessment {
  invariant(Array.isArray(argv), "invalid argv");
  const reasons: string[] = [];
  const joined = argv.join(" ");
  for (const { re, reason } of DESTRUCTIVE_PATTERNS) {
    if (re.test(joined)) reasons.push(reason);
  }
  for (const path of touchedPaths) {
    const p = path.replace(/\\/g, "/");
    if (ctx.protectedPrefixes.some(prefix => p === prefix || p.startsWith(`${prefix}/`))) {
      reasons.push(`touches protected path ${p}`);
    }
  }
  if (ctx.outsideOwnedLease) reasons.push("target is outside the caller's owned leases");

  const risk: RiskClass = reasons.length >= 2 || reasons.some(r =>
    r.includes("protected") || r.includes("force push") || r.includes("outside")) ? "HIGH"
    : reasons.length === 1 ? "MEDIUM" : "LOW";
  return { risk, reasons };
}

/** A verified pre-execution snapshot record. `rollbackScript` must have been
 *  produced and its checksum recorded; the gate only checks presence + match. */
export interface SnapshotRecord {
  snapshotRef: string;
  rollbackScriptHash: string;
  verified: boolean;
}

/** An independent sign-off. `independent` must be true and the signer must not
 *  be the executing worker. */
export interface SignOff {
  by: string;
  independent: boolean;
  role: "verifier" | "operator";
}

export type GateVerdict =
  | { allow: true; reason: string }
  | { allow: false; code: "SNAPSHOT_REQUIRED" | "SIGNOFF_REQUIRED" | "NOT_INDEPENDENT"; reason: string };

/**
 * Evaluate the dual gate. LOW/MEDIUM risk proceeds (MEDIUM is snapshotted by the
 * caller's existing write-compensation path). HIGH risk requires a verified
 * snapshot AND an independent sign-off.
 */
export function highRiskGate(input: {
  risk: RiskClass;
  snapshot?: SnapshotRecord;
  signOff?: SignOff;
  executingWorkerId: string;
}): GateVerdict {
  if (input.risk !== "HIGH") return { allow: true, reason: `${input.risk} risk proceeds on the standard path` };

  if (!input.snapshot || !input.snapshot.verified || !input.snapshot.rollbackScriptHash) {
    return { allow: false, code: "SNAPSHOT_REQUIRED",
      reason: "HIGH_RISK requires a verified CoW/hardlink snapshot with a rollback script before execution" };
  }
  const signOff = input.signOff;
  if (!signOff) {
    return { allow: false, code: "SIGNOFF_REQUIRED",
      reason: "HIGH_RISK requires an independent verifier or operator sign-off" };
  }
  if (!signOff.independent || signOff.by === input.executingWorkerId) {
    return { allow: false, code: "NOT_INDEPENDENT",
      reason: "the sign-off must come from a party other than the executing worker" };
  }
  return { allow: true, reason: `HIGH_RISK gate satisfied: snapshot ${input.snapshot.snapshotRef} + ${signOff.role} sign-off` };
}
