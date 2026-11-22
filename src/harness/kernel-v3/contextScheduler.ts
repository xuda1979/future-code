/** FC-Kernel v3 Stage 3: resident-capsule context admission scheduling.
 *
 * Replaces byte-budget suffix retention (compactHistory) for kernel-v3
 * callers with: a bounded ResidentCapsule (goal + mainline subgraph +
 * tiered conclusions + pointer index), an explicit sufficiency check, and
 * pointer-precise ephemeral slices injected for exactly one turn. Raw bytes
 * never enter the resident window; every large output is stored out-of-line
 * and referenced by pointer. A deterministic drift interceptor fires on
 * repeated tool-signature overlap or a runaway rolling I/O ratio. */
import { canonical, digest, invariant } from "../foundry/kernel.ts";
import type { EpistemicTier } from "./epistemicGraph.ts";

export type PointerKind = "FILE_AST" | "LOG_SLICE" | "HACT_PAGE" | "ARTIFACT";

export interface PointerEntry {
  ptr: string;
  kind: PointerKind;
  digest: string;
  bytes: number;
  summary: string;
}

export interface CompactTaskNode {
  taskId: string;
  goal: string;
  status: "PENDING" | "ACTIVE" | "VERIFIED" | "STALE";
  mainlineWeight: number;
}

export interface ConclusionEntry {
  id: string;
  tier: EpistemicTier;
  summary: string;
  ptr: string;
}

export interface ResidentCapsule {
  calibratedGoal: string;
  mainlineSubgraph: CompactTaskNode[];
  conclusions: ConclusionEntry[];
  pointerIndex: PointerEntry[];
}

export interface EphemeralSlice {
  ptr: string;
  content: string;
  reason: string;
  ttlTurns: 1;
}

export interface SufficiencyDecision {
  sufficiencyScore: number;
  missingSlots: string[];
  recallPtrs: Array<{ ptr: string; reason: string }>;
}

export interface DriftReport {
  actionJaccardW4: number;
  rolling3TurnIoRatio: number;
  intercepted: boolean;
  reason?: string;
}

export interface ScheduledEnvelope {
  resident: ResidentCapsule;
  ephemeralSlices: EphemeralSlice[];
  driftReport: DriftReport | null;
  residentBytes: number;
  totalScheduledBytes: number;
}

export interface TurnTelemetry {
  toolSignatures: string[];
  inputTokens: number;
  outputTokens: number;
}

const MAX_RESIDENT_BYTES = 12_800;   // ~3,200 tokens
const MAX_EPHEMERAL_BYTES = 16_000;  // ~4,000 tokens
const MAX_SLICES_PER_TURN = 4;
const MAX_SINGLE_SLICE_BYTES = 4_800; // ~1,200 tokens
const SUFFICIENCY_THRESHOLD = 0.85;
const DRIFT_JACCARD_THRESHOLD = 0.75;
const DRIFT_IO_RATIO_THRESHOLD = 45;
const CONCLUSION_SUMMARY_BYTES = 480; // ~120 tokens

/** External store contract: the caller supplies a reader that resolves a
 * pointer to its full content. Kernel code never assumes the storage
 * backend; tests inject an in-memory map. */
export interface PointerResolver {
  resolve(ptr: string): string | null;
  recordConclusion(entry: ConclusionEntry): void;
}

export function capsuleBytes(capsule: ResidentCapsule): number {
  return Buffer.byteLength(canonical({
    calibratedGoal: capsule.calibratedGoal,
    mainlineSubgraph: capsule.mainlineSubgraph,
    conclusions: capsule.conclusions.map(c => ({ ...c, summary: c.summary.slice(0, CONCLUSION_SUMMARY_BYTES) })),
    pointerIndex: capsule.pointerIndex.map(p => ({ ptr: p.ptr, kind: p.kind, digest: p.digest, summary: p.summary.slice(0, 256) })),
  }), "utf8");
}

/** Deterministic sufficiency scorer: starts at 1 and deducts for slots the
 * current step intent needs but the capsule cannot name — an active task
 * without pointers, a referenced conclusion whose pointer is missing, or an
 * intent keyword with no matching pointer/conclusion. The latest pointer
 * (this turn's own observation) is always a required slot: the resident
 * window holds only its summary, so the fresh content must be injected or
 * the model is blind to the current step's evidence. No model involved. */
export function assessSufficiency(capsule: ResidentCapsule, stepIntent: string): SufficiencyDecision {
  invariant(typeof stepIntent === "string" && stepIntent.length > 0, "step intent required");
  let score = 1;
  const missingSlots: string[] = [];
  const recallPtrs: SufficiencyDecision["recallPtrs"] = [];
  const active = capsule.mainlineSubgraph.filter(t => t.status === "ACTIVE" || t.status === "PENDING");
  if (active.length === 0) { score -= 0.4; missingSlots.push("no active mainline task"); }
  const intentTokens = new Set(stepIntent.toLowerCase().split(/[^a-z0-9_./]+/).filter(t => t.length > 2));
  const indexedKeywords = new Set<string>();
  for (const p of capsule.pointerIndex) for (const token of `${p.ptr} ${p.summary}`.toLowerCase().split(/[^a-z0-9_./]+/)) indexedKeywords.add(token);
  for (const c of capsule.conclusions) indexedKeywords.add(c.id.toLowerCase());
  let matched = 0;
  for (const token of intentTokens) if (indexedKeywords.has(token)) matched++;
  if (intentTokens.size > 0 && matched === 0) { score -= 0.2; missingSlots.push("intent not represented in pointer index"); }
  for (const c of capsule.conclusions) {
    if (!capsule.pointerIndex.some(p => p.ptr === c.ptr)) {
      score -= 0.05; missingSlots.push(`conclusion ${c.id} pointer missing`);
      recallPtrs.push({ ptr: c.ptr, reason: `conclusion ${c.id} needs its evidence pointer` });
    }
  }
  // The freshest observation of the active step is never resident: inject it.
  const latest = capsule.pointerIndex.at(-1);
  if (latest && !recallPtrs.some(r => r.ptr === latest.ptr)) {
    score -= 0.2;
    missingSlots.push(`fresh observation ${latest.ptr} not resident`);
    recallPtrs.push({ ptr: latest.ptr, reason: "current step observation (latest pointer) must be visible this turn" });
  }
  const score2 = Math.max(0, Math.min(1, score));
  if (score2 < SUFFICIENCY_THRESHOLD && recallPtrs.length === 0 && capsule.pointerIndex.length > 0) {
    // Intent-relevant pointers become the recall candidates.
    for (const p of capsule.pointerIndex.slice(0, MAX_SLICES_PER_TURN)) recallPtrs.push({ ptr: p.ptr, reason: "sufficiency below threshold" });
  }
  return { sufficiencyScore: Number(score2.toFixed(4)), missingSlots, recallPtrs };
}

/** Slices resolve through the injected resolver; each is truncated to the
 * single-slice cap and the total ephemeral budget is enforced. TTL is
 * structurally fixed at 1 turn. */
export function scheduleContext(
  capsule: ResidentCapsule,
  stepIntent: string,
  resolver: PointerResolver,
  recentTelemetry: TurnTelemetry[],
): ScheduledEnvelope {
  const resident = enforceCapsuleBudget(capsule);
  const driftReport = detectDrift(recentTelemetry);
  const decision = assessSufficiency(resident, stepIntent);
  const ephemeralSlices: EphemeralSlice[] = [];
  let ephemeralBytes = 0;
  if (!driftReport?.intercepted) {
    for (const recall of decision.recallPtrs.slice(0, MAX_SLICES_PER_TURN)) {
      const content = resolver.resolve(recall.ptr);
      if (content === null) continue;
      const sliced = Buffer.byteLength(content, "utf8") > MAX_SINGLE_SLICE_BYTES
        ? Buffer.from(content, "utf8").subarray(0, MAX_SINGLE_SLICE_BYTES).toString("utf8") + "\n[...truncated; full bytes at pointer]"
        : content;
      const sliceBytes = Buffer.byteLength(sliced, "utf8");
      if (ephemeralBytes + sliceBytes > MAX_EPHEMERAL_BYTES) break;
      ephemeralSlices.push({ ptr: recall.ptr, content: sliced, reason: recall.reason, ttlTurns: 1 });
      ephemeralBytes += sliceBytes;
    }
  }
  const residentByteCount = capsuleBytes(resident);
  return {
    resident,
    ephemeralSlices,
    driftReport,
    residentBytes: residentByteCount,
    totalScheduledBytes: residentByteCount + ephemeralBytes + Buffer.byteLength(canonical(ephemeralSlices.map(s => ({ ptr: s.ptr, reason: s.reason }))), "utf8"),
  };
}

/** End-of-turn compaction: ephemeral slices are dropped entirely (the caller
 * serializes them out of the model view), and the distilled conclusion plus
 * pointer are folded back into the capsule. Window cannot grow per turn
 * except by one bounded conclusion entry. */
export function commitTurn(capsule: ResidentCapsule, distilled: ConclusionEntry, resolver: PointerResolver): ResidentCapsule {
  invariant(Buffer.byteLength(distilled.summary, "utf8") <= CONCLUSION_SUMMARY_BYTES, "distilled summary exceeds budget");
  resolver.recordConclusion(distilled);
  const conclusions = [...capsule.conclusions.filter(c => c.id !== distilled.id),
    { ...distilled, summary: distilled.summary.slice(0, CONCLUSION_SUMMARY_BYTES) }];
  const pointerIndex = capsule.pointerIndex.some(p => p.ptr === distilled.ptr)
    ? capsule.pointerIndex
    : [...capsule.pointerIndex, { ptr: distilled.ptr, kind: "ARTIFACT", digest: digest(distilled.summary), bytes: Buffer.byteLength(distilled.summary, "utf8"), summary: distilled.summary.slice(0, 256) }];
  return enforceCapsuleBudget({ ...capsule, conclusions, pointerIndex });
}

/** Resident budget enforcement: drops lowest-value conclusions and pointer
 * summaries first; never drops the calibrated goal or active tasks. */
export function enforceCapsuleBudget(capsule: ResidentCapsule): ResidentCapsule {
  let current = capsule;
  let guard = 0;
  while (capsuleBytes(current) > MAX_RESIDENT_BYTES && guard++ < 1000) {
    if (current.conclusions.length > 0) {
      // Lowest tier first (CONJECTURE before VERIFIED), oldest first.
      const rank: Record<EpistemicTier, number> = { UNDETERMINED: 0, CONJECTURE: 1, HIGH_CONF_PENDING: 2, VERIFIED: 3 };
      const drop = [...current.conclusions].sort((a, b) => rank[a.tier] - rank[b.tier])[0];
      current = { ...current, conclusions: current.conclusions.filter(c => c.id !== drop.id) };
    } else if (current.pointerIndex.length > 0) {
      current = { ...current, pointerIndex: current.pointerIndex.slice(0, Math.floor(current.pointerIndex.length / 2)) };
    } else if (current.mainlineSubgraph.length > 0) {
      const removable = current.mainlineSubgraph.filter(t => t.status === "VERIFIED" || t.status === "STALE");
      if (removable.length === 0) break;
      current = { ...current, mainlineSubgraph: current.mainlineSubgraph.filter(t => !removable.slice(0, 1).includes(t)) };
    } else break;
  }
  return current;
}

/** Deterministic drift detection: W=4 Jaccard over tool signatures, rolling
 * 3-turn I/O ratio. Host-computed; no semantics guessed. */
export function detectDrift(recentTelemetry: TurnTelemetry[]): DriftReport | null {
  if (recentTelemetry.length === 0) return null;
  const window = recentTelemetry.slice(-4);
  const signatureSets = window.map(t => new Set(t.toolSignatures));
  const all = new Set<string>();
  for (const s of signatureSets) for (const sig of s) all.add(sig);
  let intersection = all;
  for (const s of signatureSets) intersection = new Set([...intersection].filter(x => s.has(x)));
  const actionJaccardW4 = all.size === 0 ? 0 : intersection.size / all.size;
  const last3 = recentTelemetry.slice(-3);
  const inSum = last3.reduce((sum, t) => sum + t.inputTokens, 0);
  const outSum = last3.reduce((sum, t) => sum + t.outputTokens, 0);
  const rolling3TurnIoRatio = outSum === 0 ? (inSum > 0 ? Infinity : 0) : inSum / outSum;
  if (actionJaccardW4 >= DRIFT_JACCARD_THRESHOLD && window.length >= 2 && all.size > 0) {
    return { actionJaccardW4: Number(actionJaccardW4.toFixed(4)), rolling3TurnIoRatio, intercepted: true,
      reason: `tool-signature Jaccard ${actionJaccardW4.toFixed(2)} >= ${DRIFT_JACCARD_THRESHOLD} over ${window.length} turns` };
  }
  if (last3.length === 3 && rolling3TurnIoRatio > DRIFT_IO_RATIO_THRESHOLD) {
    return { actionJaccardW4: Number(actionJaccardW4.toFixed(4)), rolling3TurnIoRatio, intercepted: true,
      reason: `rolling 3-turn I/O ratio ${rolling3TurnIoRatio.toFixed(1)} > ${DRIFT_IO_RATIO_THRESHOLD}` };
  }
  return { actionJaccardW4: Number(actionJaccardW4.toFixed(4)), rolling3TurnIoRatio, intercepted: false };
}
