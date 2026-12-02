/**
 * @fc/memory (Layer 06) — Sawtooth Hysteresis Compactor, ThreadCheckpoint,
 * 4-tier symmetric wiki store, and the offline fc-dreamer consolidator
 * (spec FIX-5, spec §4 Tier 2/3). Migrates CONTEXT_RETIREMENT_PROTOCOL_v2
 * and experiments/crystallization/compare.py.
 */
import type { CompactionPolicy } from "@fc/config";
import { assertMinKeepRecentTurns } from "./compactor.ts";

export {
  FatalConfigError,
  assertMinKeepRecentTurns,
  planCompaction,
  compactionMode,
  casUriForResult,
  digestLines,
  buildCheckpoint,
  compactionMarker,
} from "./compactor.ts";
export type {
  TurnFootprint,
  CompactionPlan,
  CompactionScope,
} from "./compactor.ts";

export {
  digestWal,
  topicOf,
  consolidateNotes,
  renderTier2,
  renderTier3,
  enforceDocCaps,
  atomicSwapWiki,
  stageWikiTree,
  verifyWikiTree,
} from "./dreamer.ts";
export type { WalDigest } from "./dreamer.ts";

export interface ThreadCheckpoint {
  threadId: string;
  checkpointId: string;
  turn: number;
  /** Plaintext audit record pairing opaque provider ZDR encrypted_content. */
  plaintextContext: string;
  capturedAtIso: string;
}

export interface WikiNote {
  noteId: string;
  tier: 2 | 3;
  /** Symmetric: verified positive patterns AND falsifications share one schema. */
  kind: "positive" | "falsification";
  claim: string;
  evidence: string[];
  lastUpdatedIso: string;
}

export interface CompactRequest {
  policy: CompactionPolicy;
  currentTokens: number;
  windowTokens: number;
  recentTurns: number;
}

/** True only when tokens >= high watermark; sawtooth hysteresis then targets low. */
export function shouldCompact(req: CompactRequest): boolean {
  assertMinKeepRecentTurns(req.policy);
  return req.currentTokens / req.windowTokens >= req.policy.highWatermarkRatio;
}
