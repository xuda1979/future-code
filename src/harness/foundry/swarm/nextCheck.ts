/**
 * Milestone protocol — pure shadow next-check selector and wire projections.
 *
 * v4.3 design §5 (wire projections) and §11 (first change set, line 336):
 *   "Add the next-check record and event projection to SessionJournal. Put the
 *    exclusive owner and writer queue around the existing Store transactions.
 *    Call a pure selector in shadow from SwarmDriver at dispatch and resume.
 *    Pass job identities to ResearchJobs and emit typed candidates into existing
 *    independent verification. Keep the original scheduler and root supervisor
 *    on the acceptance path."
 *
 * This module contains NO I/O and NO database access: it is a pure function
 * from (objective, next check, job key, three-clock state) to a Decision, plus
 * the sealed wire types and §9 calibration/trace record shapes. SwarmDriver
 * journals the resulting decision as shadow telemetry only
 * ("nextCheck.decision.shadow"), following the existing SHADOW_MODE pattern
 * used by governor.ban.shadow / invariant.trip.shadow / drift.signal.shadow,
 * so the fast CLI lane is never mutated while the selector is being qualified.
 *
 * v4.3 changes vs v4.2 §5:
 *  - Fence is two counters {ownerGeneration, leaseGeneration} (was one number).
 *  - dueMs is REQUIRED on NextCheck (was optional).
 *  - Decision.verify carries a CandidateRef (was a bare sealed tree digest);
 *    payload kinds are tree | artifacts | combined (§8.1 materialization).
 *  - SessionEvent is v:2 with thread, seq Counter, actor and payloadRef.
 *  - Sha256 is a lowercase tagged SHA-256 digest; Counter is a decimal string
 *    within the durable integer range; seq is a monotone committed cursor.
 *
 * The scheduler keeps tasks and spawn_edges authoritative (§5); these types
 * are advisory wire projections for measuring where hours go (§1.2, §9).
 */
import { invariant } from "../kernel.ts";

/** Lowercase tagged SHA-256 digest (64 hex chars, §5 "Validate closed tagged
 * variants at the wire"). */
export type Sha256 = string;
/** Decimal string within the durable integer range (§5). */
export type Counter = string;
/** Digest alias retained for v4.2 callers; prefer Sha256 for new wire uses. */
export type Digest = Sha256;

export function isSha256(v: unknown): v is Sha256 {
  return typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
}
export function isCounter(v: unknown): v is Counter {
  return typeof v === "string" && /^(0|[1-9][0-9]{0,17})$/.test(v);
}
/** Git object identity carried by the repository's object format (§5). */
export interface GitTree {
  format: "sha1" | "sha256";
  oid: string;
}
/** Two generation counters fencing owner restarts and worker leases (§5,
 * §4.1 "Increment ownerGeneration after lock acquisition, before admitting
 * writes" / "Check live owner and lease generations on state mutations"). */
export interface Fence {
  ownerGeneration: Counter;
  leaseGeneration: Counter;
}
export function isFence(v: unknown): v is Fence {
  return typeof v === "object" && v !== null && isCounter((v as Fence).ownerGeneration) &&
    isCounter((v as Fence).leaseGeneration);
}
export function fenceEq(a: Fence, b: Fence): boolean {
  return a.ownerGeneration === b.ownerGeneration && a.leaseGeneration === b.leaseGeneration;
}

/** Sealed payload kinds (§5, §8.1 materialization). */
export type Payload =
  | { kind: "tree"; treeDigest: GitTree }
  | { kind: "artifacts"; artifactManifest: Sha256 }
  | { kind: "combined"; treeDigest: GitTree; artifactManifest: Sha256 };
/** Identity of a sealed candidate handed to independent verification (§5,
 * §5.1 "Seal Git trees and checkpoint manifests as distinct payload types"). */
export interface CandidateRef {
  candidateId: Sha256;
  payload: Payload;
}

export interface NextCheck {
  runId: string;
  milestoneId: string;
  objectiveHash: Sha256;
  checkHash: Sha256;
  inputHash: Sha256;
  fence: Fence;
  /** Milliseconds after the decision at which the named evidence is due.
   * Required under v4.3 §5. */
  dueMs: number;
  /** Identity of the running accelerator job this check awaits. */
  jobKey?: string;
}

export type Decision =
  | { kind: "dispatch"; logicalId: string; check: NextCheck }
  | { kind: "wait"; wakeMs: number; jobKey?: string }
  | { kind: "reconcile"; logicalId: string }
  | { kind: "verify"; candidate: CandidateRef };

/** v4.3 §5 SessionEvent projection (v:2). seq is a monotone committed cursor
 * with possible gaps; actor derives from authenticated transport; payloadRef
 * points at the committed immutable body by digest. */
export interface SessionEvent {
  v: 2;
  thread: string;
  seq: Counter;
  kind: string;
  actor: "host" | "worker" | "verifier";
  logicalId?: string;
  payloadRef: Sha256;
}

/** Three clocks the scheduler reads to place the next check (§5, §9.4:
 * lost contact vs stopped execution vs a measurement that has yet to arrive). */
export interface ThreeClocks {
  /** Last observed host contact (dispatch/resume entry). */
  contactMs: number;
  /** Last execution activity (tool effect / model action completed). */
  executionMs: number;
  /** Last measurement clock (accepted evidence/check evaluation). */
  measurementMs: number;
}

/** §9 M0 calibration key per eligible decision. Manifest-defined check kinds
 * and versioned host error codes. */
export const CHECK_KINDS = ["build", "test", "eval", "checkpoint", "integrate", "other"] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];
export const TURN_BUCKETS = ["0", "1", "2", "3-4", "5+"] as const;
export type TurnBucket = (typeof TURN_BUCKETS)[number];
export const ERROR_FAMILIES = ["none", "build", "check", "contact", "execution", "resource", "authority", "other"] as const;
export type ErrorFamily = (typeof ERROR_FAMILIES)[number];
export interface CalibrationKey {
  adapterId: string;
  checkKind: CheckKind;
  unproductiveTurnBucket: TurnBucket;
  lastErrorFamily: ErrorFamily;
}
export function calibrationKeyToString(k: CalibrationKey): string {
  return `${k.adapterId}|${k.checkKind}|${k.unproductiveTurnBucket}|${k.lastErrorFamily}`;
}

/** §9 M0 span record: scheduler, provider, job, tool and verifier spans carry
 * run/milestone/check identity, input digest, attempt, fence, resource, elapsed
 * interval and dependency edges. Committed milestones and receipts anchor the
 * trace; spans are counted once on the critical path. */
export type SpanScope = "scheduler" | "provider" | "job" | "tool" | "verifier";
export interface TraceSpan {
  scope: SpanScope;
  runId: string;
  milestoneId: string;
  checkHash: Sha256;
  inputHash: Sha256;
  attempt: Counter;
  fence: Fence;
  resource: string;
  startedMs: number;
  elapsedMs: number;
  dependencyEdges: string[];
}

export interface SelectionInput {
  objectiveHash: Sha256;
  runId: string;
  logicalId: string;
  /** The durable next check already on the thread, if any. */
  check: NextCheck | null;
  /** Recovered identity of the running job the worker awaits, if any. */
  jobKey?: string;
  /** Inputs a pending check claimed to require; null/omitted when empty. */
  requiredInputHash?: string | null;
  /** Live fence at this decision point (owner + lease generations). */
  fence: Fence;
  clocks: ThreeClocks;
  /** Deadline policy knobs (future wiring; constants today). */
  budget: {
    /** A healthy not-yet-due accelerator job may park this long before re-check. */
    parkMs: number;
    /** Longest sensible wait before the scheduler must re-evaluate anyway. */
    maxWakeMs: number;
  };
  /** Planned due time for a freshly dispatched next check; defaults to
   * contact + parkMs when omitted. Required on NextCheck under v4.3. */
  dueMs?: number;
}

export const DEFAULT_PARK_MS = 300_000; // 5 min without a named due horizon
export const DEFAULT_MAX_WAKE_MS = 600_000; // never park a planning slot > 10 min
/** A check due within this horizon is treated as due now (no room for a wait). */
export const STALE_BUFFER_MS = 60_000;

/**
 * Durable wait horizon for a healthy, not-yet-due accelerator job. Releases
 * the planning slot (§11 "Waiting releases the slot"). Pure — returns null
 * when the job is due now/overdue (evidence must dispatch) or has no identity.
 */
export function estimateWait(
  check: NextCheck | null,
  nowMs: number,
  parkMs: number,
  maxWakeMs: number,
): number | null {
  if (!check?.jobKey) return null;
  const horizon = check.dueMs - nowMs;
  if (horizon <= STALE_BUFFER_MS) return null; // due now or already overdue
  return Math.min(Math.max(horizon, 1), maxWakeMs);
}

/**
 * §11 action selection at dispatch/resume. Starting from the durable next
 * check (if any), pick a single shadow Decision:
 *  - reconcile when the evidence a pending check requires no longer matches
 *    the thread's current inputs or the live owner/lease fence (stale input /
 *    stale manifest / fenced-out check);
 *  - wait when a healthy job is not yet due (durable wait releases the slot);
 *  - dispatch the named check when its evidence is due or there is no job
 *    (feasible direct work).
 * The selector never mutates anything; callers journal the decision and its
 * forecast errors in shadow mode.
 */
export function selectNextCheck(input: SelectionInput): Decision {
  const { check, logicalId, objectiveHash, runId } = input;
  const inputFresh = input.requiredInputHash === undefined || input.requiredInputHash === null ||
    (check !== null && check.inputHash === input.requiredInputHash);

  if (check !== null) {
    // A pending named check whose required evidence no longer pins the current
    // thread inputs (stale manifest / stale inputs), or whose fence no longer
    // matches the live owner+lease generations, must reconcile first.
    if (!inputFresh || !fenceEq(check.fence, input.fence) || check.objectiveHash !== objectiveHash) {
      return { kind: "reconcile", logicalId };
    }
    // Evidence due now or already overdue: dispatch the named check.
    if (check.dueMs - input.clocks.contactMs <= STALE_BUFFER_MS) {
      return { kind: "dispatch", logicalId, check };
    }
    // Park a healthy, not-yet-due accelerator job: durable wait releases the slot.
    if (check.jobKey !== undefined) {
      const wakeMs = estimateWait(check, input.clocks.contactMs, input.budget.parkMs, input.budget.maxWakeMs);
      if (wakeMs !== null) return { kind: "wait", wakeMs, jobKey: check.jobKey };
    }
  }

  // Feasible direct work: dispatch the next named check for this milestone.
  const nextCheck: NextCheck = {
    runId,
    milestoneId: "active",
    objectiveHash,
    checkHash: check?.checkHash ?? objectiveHash,
    inputHash: input.requiredInputHash ?? "",
    fence: input.fence,
    dueMs: input.dueMs ?? input.clocks.contactMs + input.budget.parkMs,
    ...(input.jobKey !== undefined ? { jobKey: input.jobKey } : {}),
  };
  return { kind: "dispatch", logicalId, check: nextCheck };
}

/** Structural validation of a Decision (used by tests and the wire boundary).
 * Pure; never throws on mis-shaped input except for programming faults. */
export function assertDecision(d: Decision): asserts d is Decision {
  invariant(typeof d === "object" && d !== null && "kind" in d,
    "nextCheck: decision must be an object with a kind");
  if (d.kind === "dispatch") {
    invariant(typeof d.logicalId === "string" && d.logicalId.length > 0, "nextCheck: dispatch needs a logicalId");
    invariant(typeof d.check === "object" && d.check !== null &&
      typeof d.check.runId === "string" && isSha256(d.check.objectiveHash) &&
      isFence(d.check.fence) && typeof d.check.dueMs === "number" && Number.isFinite(d.check.dueMs),
      "nextCheck: dispatch needs a valid NextCheck");
  } else if (d.kind === "wait") {
    invariant(typeof d.wakeMs === "number" && Number.isFinite(d.wakeMs) && d.wakeMs >= 0,
      "nextCheck: wait needs a non-negative wakeMs");
  } else if (d.kind === "reconcile") {
    invariant(typeof d.logicalId === "string" && d.logicalId.length > 0, "nextCheck: reconcile needs a logicalId");
  } else if (d.kind === "verify") {
    invariant(typeof d.candidate === "object" && d.candidate !== null && isSha256(d.candidate.candidateId),
      "nextCheck: verify needs a candidate with a candidateId");
    const p = d.candidate.payload;
    invariant(typeof p === "object" && p !== null && (p.kind === "tree" || p.kind === "artifacts" || p.kind === "combined"),
      "nextCheck: verify needs a tree|artifacts|combined payload");
    if (p.kind !== "artifacts") invariant(typeof p.treeDigest === "object" && p.treeDigest !== null &&
      (p.treeDigest.format === "sha1" || p.treeDigest.format === "sha256") && typeof p.treeDigest.oid === "string",
      "nextCheck: tree payload needs a GitTree digest");
    if (p.kind !== "tree") invariant(isSha256(p.artifactManifest), "nextCheck: artifacts payload needs a manifest digest");
  } else {
    invariant(false, "nextCheck: unknown decision kind");
  }
}
