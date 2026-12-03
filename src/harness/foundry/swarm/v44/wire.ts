/**
 * v4.4 §5 wire types and boundary validators (Errata A + M1.1).
 *
 * The wire is versioned JSON-RPC. Every digest, counter, fence and decision is
 * validated at the boundary and only then asserted as a branded type. Two
 * defects are closed here deliberately:
 *
 *  - Erratum A: `Counter` decodes to a branded `bigint`, never a string, so a
 *    raw `<` comparison can no longer execute ASCII lexicographic ordering
 *    (`"9" > "10" === true`). Callers must use `compareCounter`.
 *  - Erratum B: the wire `Fence` governs controller-initiated mutations
 *    (`ownerGeneration` + `leaseGeneration`); an admitted job's execution
 *    generation is a separate scope (see `fences.ts`), so a controller owner
 *    bump never reaches into a healthy execution lease.
 *
 * Content digests are tagged (`sha256:` + 64 lowercase hex). Git object ids are
 * untagged lowercase hex whose length is fixed by `format`. Cross-assignment
 * and extraneous fields are rejected, never coerced.
 */
import { invariant } from "../../kernel.ts";

declare const brand: unique symbol;
type Brand<K extends string> = { readonly [brand]: K };

export type WireCounter = string & Brand<"wire-decimal-counter">;
export type Counter = bigint & Brand<"decimal-counter">;
export type Sha256 = string & Brand<"content-sha256">;
export type GitSha1 = string & Brand<"git-sha1">;
export type GitSha256 = string & Brand<"git-sha256">;

/** Largest value representable in a SQLite signed 63-bit INTEGER. */
export const MAX_COUNTER = (1n << 63n) - 1n;
const CANONICAL_DECIMAL = /^(0|[1-9][0-9]*)$/;
const TAGGED_SHA256 = /^sha256:[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export class WireError extends Error {}

/** Decode a canonical unsigned decimal string into a branded bigint. */
export function decodeCounter(value: unknown): Counter {
  invariant(typeof value === "string", "counter must be a string at the wire");
  invariant(CANONICAL_DECIMAL.test(value), "counter must be canonical unsigned decimal");
  const n = BigInt(value);
  if (n > MAX_COUNTER) throw new WireError(`counter exceeds durable 64-bit range: ${value}`);
  return n as Counter;
}

/** Serialize a Counter back to canonical decimal at the JSON-RPC boundary. */
export function encodeCounter(value: Counter): WireCounter {
  invariant(typeof value === "bigint", "counter must be a bigint");
  invariant(value >= 0n && value <= MAX_COUNTER, "counter out of durable range");
  return value.toString() as WireCounter;
}

/** The only permitted ordering operation on counters. */
export function compareCounter(a: Counter, b: Counter): -1 | 0 | 1 {
  invariant(typeof a === "bigint" && typeof b === "bigint", "counters must decode to bigint");
  return a < b ? -1 : a > b ? 1 : 0;
}
export function counterGt(a: Counter, b: Counter): boolean { return compareCounter(a, b) === 1; }
export function counterGte(a: Counter, b: Counter): boolean { return compareCounter(a, b) >= 0; }

/** Accept either an integer or a wire string, then decode; used at the
 * SQLite/JSON seam where legacy rows store counters as INTEGER. */
export function toCounter(value: number | string | bigint): Counter {
  if (typeof value === "bigint") return value as Counter;
  if (typeof value === "number") {
    invariant(Number.isSafeInteger(value) && value >= 0, "counter must be a non-negative safe integer");
    return BigInt(value) as Counter;
  }
  return decodeCounter(value);
}

export function decodeSha256(value: unknown): Sha256 {
  invariant(typeof value === "string" && TAGGED_SHA256.test(value),
    "content digest must be sha256:<64 lowercase hex>");
  return value as Sha256;
}
export function encodeSha256(hex: string): Sha256 {
  invariant(typeof hex === "string" && HEX64.test(hex), "content digest requires 64 lowercase hex digits");
  return `sha256:${hex}` as Sha256;
}
export function sha256Hex(value: Sha256): string {
  invariant(TAGGED_SHA256.test(value), "not a tagged content digest");
  return value.slice("sha256:".length);
}

export type GitObjectFormat = "sha1" | "sha256";
export interface GitTree { format: GitObjectFormat; oid: GitSha1 | GitSha256 }
export function decodeGitOid(value: unknown, format: GitObjectFormat): GitSha1 | GitSha256 {
  invariant(typeof value === "string", "git oid must be a string");
  if (format === "sha1") {
    invariant(HEX40.test(value), "git-sha1 oid must be 40 lowercase hex digits");
    return value as GitSha1;
  }
  invariant(HEX64.test(value), "git-sha256 oid must be 64 lowercase hex digits");
  return value as GitSha256;
}
export function decodeGitTree(obj: unknown): GitTree {
  exactKeys(obj, ["format", "oid"]);
  const format = (obj as GitTree).format;
  invariant(format === "sha1" || format === "sha256", "git tree format must be sha1 or sha256");
  return { format, oid: decodeGitOid((obj as GitTree).oid, format) };
}

export interface Fence {
  storeId: string;
  scopeId: string;
  ownerGeneration: Counter;
  leaseGeneration: Counter;
}
export function decodeFence(obj: unknown): Fence {
  exactKeys(obj, ["storeId", "scopeId", "ownerGeneration", "leaseGeneration"]);
  const f = obj as Record<string, unknown>;
  invariant(typeof f.storeId === "string" && f.storeId.length > 0, "fence needs a storeId");
  invariant(typeof f.scopeId === "string" && f.scopeId.length > 0, "fence needs a scopeId");
  return { storeId: f.storeId, scopeId: f.scopeId,
    ownerGeneration: decodeCounter(f.ownerGeneration), leaseGeneration: decodeCounter(f.leaseGeneration) };
}
export function encodeFence(f: Fence): Record<string, string> {
  return { storeId: f.storeId, scopeId: f.scopeId,
    ownerGeneration: encodeCounter(f.ownerGeneration), leaseGeneration: encodeCounter(f.leaseGeneration) };
}
export function fenceEqual(a: Fence, b: Fence): boolean {
  return a.storeId === b.storeId && a.scopeId === b.scopeId &&
    compareCounter(a.ownerGeneration, b.ownerGeneration) === 0 &&
    compareCounter(a.leaseGeneration, b.leaseGeneration) === 0;
}

export type Payload =
  | { kind: "tree"; treeDigest: GitTree }
  | { kind: "artifacts"; artifactManifest: Sha256 }
  | { kind: "combined"; treeDigest: GitTree; artifactManifest: Sha256 };
export function decodePayload(obj: unknown): Payload {
  invariant(typeof obj === "object" && obj !== null, "payload must be an object");
  const kind = (obj as Payload).kind;
  if (kind === "tree") {
    exactKeys(obj, ["kind", "treeDigest"]);
    return { kind, treeDigest: decodeGitTree((obj as any).treeDigest) };
  }
  if (kind === "artifacts") {
    exactKeys(obj, ["kind", "artifactManifest"]);
    return { kind, artifactManifest: decodeSha256((obj as any).artifactManifest) };
  }
  if (kind === "combined") {
    exactKeys(obj, ["kind", "treeDigest", "artifactManifest"]);
    return { kind, treeDigest: decodeGitTree((obj as any).treeDigest),
      artifactManifest: decodeSha256((obj as any).artifactManifest) };
  }
  throw new WireError("payload kind must be tree | artifacts | combined");
}

export interface CandidateRef { candidateId: Sha256; payload: Payload }
export function decodeCandidateRef(obj: unknown): CandidateRef {
  exactKeys(obj, ["candidateId", "payload"]);
  return { candidateId: decodeSha256((obj as any).candidateId), payload: decodePayload((obj as any).payload) };
}

export interface NextCheck {
  runId: string;
  milestoneId: string;
  objectiveHash: Sha256;
  checkHash: Sha256;
  inputHash: Sha256;
  fence: Fence;
  dueMs: number;
  jobKey?: string;
}
export function decodeNextCheck(obj: unknown): NextCheck {
  exactKeys(obj, ["runId", "milestoneId", "objectiveHash", "checkHash", "inputHash", "fence", "dueMs"], ["jobKey"]);
  const n = obj as Record<string, unknown>;
  invariant(typeof n.runId === "string" && n.runId.length > 0, "next check needs a runId");
  invariant(typeof n.milestoneId === "string" && n.milestoneId.length > 0, "next check needs a milestoneId");
  invariant(typeof n.dueMs === "number" && Number.isFinite(n.dueMs) && n.dueMs >= 0, "next check needs a finite dueMs");
  if (n.jobKey !== undefined) invariant(typeof n.jobKey === "string" && n.jobKey.length > 0, "jobKey must be a non-empty string");
  return {
    runId: n.runId, milestoneId: n.milestoneId,
    objectiveHash: decodeSha256(n.objectiveHash), checkHash: decodeSha256(n.checkHash),
    inputHash: decodeSha256(n.inputHash), fence: decodeFence(n.fence), dueMs: n.dueMs,
    ...(n.jobKey !== undefined ? { jobKey: n.jobKey as string } : {}),
  };
}

export type WakeAtom =
  | { kind: "timer"; dueMs: number }
  | { kind: "job"; jobKey: string; afterSeq: Counter }
  | { kind: "grant"; scopeId: string; afterRevision: Counter }
  | { kind: "evidence"; subjectId: string; afterSeq: Counter }
  | { kind: "capability"; subjectId: string; afterSeq: Counter };
export type WakeCondition = WakeAtom | { kind: "any"; of: [WakeAtom, ...WakeAtom[]] };

export function decodeWakeAtom(obj: unknown): WakeAtom {
  invariant(typeof obj === "object" && obj !== null, "wake atom must be an object");
  const kind = (obj as WakeAtom).kind;
  if (kind === "timer") {
    exactKeys(obj, ["kind", "dueMs"]);
    const dueMs = (obj as any).dueMs;
    invariant(typeof dueMs === "number" && Number.isFinite(dueMs) && dueMs >= 0, "timer needs a finite dueMs");
    return { kind, dueMs };
  }
  if (kind === "job") {
    exactKeys(obj, ["kind", "jobKey", "afterSeq"]);
    invariant(typeof (obj as any).jobKey === "string" && (obj as any).jobKey.length > 0, "job wake needs a jobKey");
    return { kind, jobKey: (obj as any).jobKey, afterSeq: decodeCounter((obj as any).afterSeq) };
  }
  if (kind === "grant") {
    exactKeys(obj, ["kind", "scopeId", "afterRevision"]);
    invariant(typeof (obj as any).scopeId === "string" && (obj as any).scopeId.length > 0, "grant wake needs a scopeId");
    return { kind, scopeId: (obj as any).scopeId, afterRevision: decodeCounter((obj as any).afterRevision) };
  }
  if (kind === "evidence" || kind === "capability") {
    exactKeys(obj, ["kind", "subjectId", "afterSeq"]);
    invariant(typeof (obj as any).subjectId === "string" && (obj as any).subjectId.length > 0, "wake needs a subjectId");
    return { kind, subjectId: (obj as any).subjectId, afterSeq: decodeCounter((obj as any).afterSeq) };
  }
  throw new WireError("unknown wake atom kind");
}
export function decodeWakeCondition(obj: unknown): WakeCondition {
  invariant(typeof obj === "object" && obj !== null, "wake condition must be an object");
  if ((obj as WakeCondition).kind === "any") {
    exactKeys(obj, ["kind", "of"]);
    const of = (obj as any).of;
    invariant(Array.isArray(of) && of.length >= 1, "any-wake needs at least one atom");
    return { kind: "any", of: of.map(decodeWakeAtom) as [WakeAtom, ...WakeAtom[]] };
  }
  return decodeWakeAtom(obj);
}
/** Wire encoding of a wake atom/condition (counters to canonical decimals). */
export function encodeWakeCondition(c: WakeCondition): unknown {
  if (c.kind === "any") return { kind: "any", of: c.of.map(encodeWakeCondition) };
  if (c.kind === "timer") return { kind: c.kind, dueMs: c.dueMs };
  if (c.kind === "job") return { kind: c.kind, jobKey: c.jobKey, afterSeq: encodeCounter(c.afterSeq) };
  if (c.kind === "grant") return { kind: c.kind, scopeId: c.scopeId, afterRevision: encodeCounter(c.afterRevision) };
  return { kind: c.kind, subjectId: c.subjectId, afterSeq: encodeCounter(c.afterSeq) };
}

export type CloseReason = "accepted" | "authorized_stop" | "unrecoverable";
export type Decision =
  | { kind: "dispatch"; logicalId: string; check: NextCheck }
  | { kind: "wait"; wakeMs: number; jobKey?: string }
  | { kind: "park"; blockerId: string; wakeOn: WakeCondition }
  | { kind: "reconcile"; logicalId: string }
  | { kind: "verify"; candidate: CandidateRef }
  | { kind: "close"; reason: CloseReason; evidence: Sha256 };

export function decodeDecision(obj: unknown): Decision {
  invariant(typeof obj === "object" && obj !== null, "decision must be an object");
  const kind = (obj as Decision).kind;
  if (kind === "dispatch") {
    exactKeys(obj, ["kind", "logicalId", "check"]);
    invariant(typeof (obj as any).logicalId === "string" && (obj as any).logicalId.length > 0, "dispatch needs a logicalId");
    return { kind, logicalId: (obj as any).logicalId, check: decodeNextCheck((obj as any).check) };
  }
  if (kind === "wait") {
    exactKeys(obj, ["kind", "wakeMs"], ["jobKey"]);
    const wakeMs = (obj as any).wakeMs;
    invariant(typeof wakeMs === "number" && Number.isFinite(wakeMs) && wakeMs >= 0, "wait needs a non-negative wakeMs");
    if ((obj as any).jobKey !== undefined)
      invariant(typeof (obj as any).jobKey === "string" && (obj as any).jobKey.length > 0, "wait jobKey must be non-empty");
    return { kind, wakeMs, ...((obj as any).jobKey !== undefined ? { jobKey: (obj as any).jobKey } : {}) };
  }
  if (kind === "park") {
    exactKeys(obj, ["kind", "blockerId", "wakeOn"]);
    invariant(typeof (obj as any).blockerId === "string" && (obj as any).blockerId.length > 0, "park needs a blockerId");
    return { kind, blockerId: (obj as any).blockerId, wakeOn: decodeWakeCondition((obj as any).wakeOn) };
  }
  if (kind === "reconcile") {
    exactKeys(obj, ["kind", "logicalId"]);
    invariant(typeof (obj as any).logicalId === "string" && (obj as any).logicalId.length > 0, "reconcile needs a logicalId");
    return { kind, logicalId: (obj as any).logicalId };
  }
  if (kind === "verify") {
    exactKeys(obj, ["kind", "candidate"]);
    return { kind, candidate: decodeCandidateRef((obj as any).candidate) };
  }
  if (kind === "close") {
    exactKeys(obj, ["kind", "reason", "evidence"]);
    const reason = (obj as any).reason;
    invariant(reason === "accepted" || reason === "authorized_stop" || reason === "unrecoverable", "invalid close reason");
    return { kind, reason, evidence: decodeSha256((obj as any).evidence) };
  }
  throw new WireError("unknown decision kind");
}

/** Wire encoding of a Decision (counters to canonical decimals). */
export function encodeDecision(d: Decision): Record<string, unknown> {
  switch (d.kind) {
    case "dispatch":
      return { kind: d.kind, logicalId: d.logicalId, check: encodeNextCheck(d.check) };
    case "wait":
      return { kind: d.kind, wakeMs: d.wakeMs, ...(d.jobKey !== undefined ? { jobKey: d.jobKey } : {}) };
    case "park":
      return { kind: d.kind, blockerId: d.blockerId, wakeOn: encodeWakeCondition(d.wakeOn) };
    case "reconcile":
      return { kind: d.kind, logicalId: d.logicalId };
    case "verify":
      return { kind: d.kind, candidate: encodeCandidateRef(d.candidate) };
    case "close":
      return { kind: d.kind, reason: d.reason, evidence: d.evidence };
  }
}
export function encodeNextCheck(n: NextCheck): Record<string, unknown> {
  return { runId: n.runId, milestoneId: n.milestoneId, objectiveHash: n.objectiveHash, checkHash: n.checkHash,
    inputHash: n.inputHash, fence: encodeFence(n.fence), dueMs: n.dueMs,
    ...(n.jobKey !== undefined ? { jobKey: n.jobKey } : {}) };
}
export function encodeCandidateRef(c: CandidateRef): Record<string, unknown> {
  return { candidateId: c.candidateId, payload: encodePayload(c.payload) };
}
export function encodePayload(p: Payload): Record<string, unknown> {
  if (p.kind === "tree") return { kind: p.kind, treeDigest: p.treeDigest };
  if (p.kind === "artifacts") return { kind: p.kind, artifactManifest: p.artifactManifest };
  return { kind: p.kind, treeDigest: p.treeDigest, artifactManifest: p.artifactManifest };
}

export interface SessionEvent {  v: 3;
  thread: string;
  seq: Counter;
  kind: string;
  actor: "host" | "worker" | "verifier";
  logicalId?: string;
  payloadRef: Sha256;
}
export function decodeSessionEvent(obj: unknown): SessionEvent {
  exactKeys(obj, ["v", "thread", "seq", "kind", "actor", "payloadRef"], ["logicalId"]);
  const e = obj as Record<string, unknown>;
  invariant(e.v === 3, "session event must be v3");
  invariant(typeof e.thread === "string" && e.thread.length > 0, "session event needs a thread");
  invariant(typeof e.kind === "string" && e.kind.length > 0, "session event needs a kind");
  invariant(e.actor === "host" || e.actor === "worker" || e.actor === "verifier", "invalid session event actor");
  if (e.logicalId !== undefined) invariant(typeof e.logicalId === "string" && e.logicalId.length > 0, "logicalId must be non-empty");
  return { v: 3, thread: e.thread, seq: decodeCounter(e.seq), kind: e.kind,
    actor: e.actor, payloadRef: decodeSha256(e.payloadRef),
    ...(e.logicalId !== undefined ? { logicalId: e.logicalId as string } : {}) };
}
export function encodeSessionEvent(e: SessionEvent): Record<string, unknown> {
  return { v: 3, thread: e.thread, seq: encodeCounter(e.seq), kind: e.kind, actor: e.actor,
    payloadRef: e.payloadRef, ...(e.logicalId !== undefined ? { logicalId: e.logicalId } : {}) };
}

/** Reject extraneous fields and require every key before any coercion. */
export function exactKeys(value: unknown, required: readonly string[], optional: readonly string[] = []): void {
  invariant(typeof value === "object" && value !== null && !Array.isArray(value),
    "wire value must be an object");
  const present = Object.keys(value as object).sort();
  const allowed = new Set([...required, ...optional]);
  for (const key of required) invariant(present.includes(key), `missing required field ${key}`);
  for (const key of present) invariant(allowed.has(key), `unexpected field ${key}`);
}
