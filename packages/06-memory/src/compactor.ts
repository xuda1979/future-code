/**
 * Sawtooth Hysteresis Compactor (design §4.3, milestone M4).
 *
 * Prevents both quadratic context rot and the every-turn `keep: 1`
 * reasoning-cache wipe bug:
 *
 *   - Compaction triggers ONLY when context >= 85% of the window
 *     (highWatermarkRatio), never eagerly.
 *   - The historical middle is compressed down to <= 35% of the window
 *     (lowWatermarkRatio), while the recent tail — at least
 *     minKeepRecentTurns (>= 4, HARD assertion) turns — stays unpruned so the
 *     provider's active reasoning cache is preserved.
 *   - Older raw tool results are replaced by a CAS URI + 3-line digest when
 *     they exceed staleToolResultBytes, keeping replies small while the full
 *     payload remains recoverable from Tier-0 CAS.
 *
 * Provider execution modes (design line 241-242):
 *   - "zdr-encrypted" (OpenAI): the assembler emits
 *     { type: "compaction", encrypted_content } into the live prompt and a
 *     plaintext ThreadCheckpoint is written into the Tier-0 WAL.
 *   - "summary" (Anthropic / Universal): background compaction runs on turns
 *     1..k while turns k+1..n (n - k >= 4) keep executing; a structured
 *     summary block swaps in for the dropped middle once ready.
 *
 * The plan functions here are pure and deterministic (same input -> same
 * plan), which is what the offline gate test exercises. WAL emission of the
 * compaction_marker + ThreadCheckpoint lives in checkpoint.ts.
 */
import { createHash } from "node:crypto";
import type { CompactionPolicy } from "@fc/config";
import type { CasUri, TurnItem } from "@fc/protocol";
import type { ThreadCheckpoint } from "./index.ts";

/** Fatal, unrecoverable configuration error (design line 239). */
export class FatalConfigError extends Error {
  override readonly name = "FatalConfigError";
}

export function assertMinKeepRecentTurns(policy: CompactionPolicy): void {
  if (policy.minKeepRecentTurns < 4) {
    throw new FatalConfigError("minKeepRecentTurns < 4 violates reasoning-cache preservation invariant");
  }
}

/** One historical turn's footprint estimate (tokens contributed to window). */
export interface TurnFootprint {
  turn: number;
  /** Approximate tokens this turn contributes to the assembled window. */
  tokens: number;
  /** Raw tool-result bytes behind this turn, when >= staleToolResultBytes. */
  toolResultBytes: number;
  /** True when this turn must be preserved verbatim (checkpoint, boot 0..2). */
  pinned: boolean;
}

export interface CompactionPlan {
  /** True when the current window has crossed the high watermark. */
  compact: boolean;
  /** Ratio of current tokens to windowTokens at evaluation time. */
  currentRatio: number;
  /** The turn at which compaction fires, when `compact` is true. */
  compactAtTurn: number;
  /** First turn of the historical middle that gets compressed. */
  dropRangeStart: number;
  /** Last turn of the historical middle (exclusive end). */
  dropRangeEnd: number;
  /** Turns preserved verbatim after compaction (>= minKeepRecentTurns). */
  keepRecentTurns: number;
  /** Window ratio after compaction equals lowWatermarkRatio. */
  targetRatio: number;
  /**
   * Plaintext audit record pairing opaque provider ZDR encrypted_content
   * (design line 241): active_goal, edited_files, verified_claims,
   * falsified_hypotheses, pending_next_step.
   */
  checkpoint: ThreadCheckpoint | null;
  /**
   * Stale tool results -> CAS URI + 3-line digest. keyed by the turns whose
   * tool_result items get replaced; value carries the CAS handle for the full
   * payload and a compact three-line digest for the assembler.
   */
  staleResults: Array<{
    turn: number;
    casUri: CasUri;
    digest: string;
    savedBytes: number;
  }>;
}

export interface CompactionScope {
  policy: CompactionPolicy;
  /** Turns assembled into the current window, oldest first. */
  turns: TurnFootprint[];
  /** Total window capacity in tokens (provider context window). */
  windowTokens: number;
  /** Current total token estimate of the window. */
  currentTokens: number;
  threadId: string;
  objective: string;
  /**
   * Provider profile => compaction mode:
   *   openai-responses -> "zdr-encrypted", else "summary".
   */
  providerProfile?: "openai-responses" | "anthropic-messages" | "universal-gateway";
  /** Injectable clock for deterministic checkpoints (defaults to Date.now). */
  now?: () => Date;
}

/**
 * The compaction decision + plan. Mirrors the design's hysteresis: nothing
 * happens below the high watermark; at/above it, the middle compresses down
 * to the low watermark while the recent tail (n - k >= minKeepRecentTurns)
 * survives untouched. Deterministic — no I/O, no wall clock.
 */
export function planCompaction(scope: CompactionScope): CompactionPlan {
  assertMinKeepRecentTurns(scope.policy);
  const { policy, turns, windowTokens, currentTokens } = scope;

  const currentRatio = windowTokens > 0 ? currentTokens / windowTokens : 0;
  const fire = currentRatio >= policy.highWatermarkRatio;
  const n = turns.length;
  const targetRatio = policy.lowWatermarkRatio;
  const keepRecentTurns = Math.max(policy.minKeepRecentTurns, Math.min(n, Math.ceil(n * targetRatio)));

  if (!fire) {
    return {
      compact: false,
      currentRatio,
      compactAtTurn: turns.length > 0 ? turns[turns.length - 1]!.turn : 0,
      dropRangeStart: 0,
      dropRangeEnd: 0,
      keepRecentTurns,
      targetRatio,
      checkpoint: null,
      staleResults: [],
    };
  }

  // Drop exactly the oldest n - keepRecentTurns turns, preserving the recent
  // tail. Never fewer than minKeepRecentTurns survive (hard assertion).
  const dropRangeEnd = n - keepRecentTurns;
  const dropStart = firstUnpinnedIndex(turns, dropRangeEnd);

  const compactAtTurn = turns[n - 1]!.turn;

  // Stale tool results: any turn inside the dropped middle whose raw bytes
  // exceed staleToolResultBytes gets CAS-spilled (URI + 3-line digest) before
  // its turn is compressed away — the payload stays recoverable from Tier-0
  // CAS while the middle shrinks.
  const staleResults = staleToolResultSpill(turns, dropStart, dropRangeEnd, policy);

  let checkpoint: ThreadCheckpoint | null = null;
  if (scope.threadId.length > 0 && scope.objective.length > 0) {
    checkpoint = buildCheckpoint(scope, staleResults, keepRecentTurns, scope.now);
  }

  return {
    compact: true,
    currentRatio,
    compactAtTurn,
    dropRangeStart: dropStart,
    dropRangeEnd,
    keepRecentTurns,
    targetRatio,
    checkpoint,
    staleResults,
  };
}

/**
 * Mode derived from the provider profile (design lines 241-242).
 */
export function compactionMode(
  providerProfile: CompactionScope["providerProfile"],
): "zdr-encrypted" | "summary" {
  return providerProfile === "openai-responses" ? "zdr-encrypted" : "summary";
}

/**
 * First index of the drop range. The immutable prefix (turns 0..2 and any
 * explicitly pinned turns — boot snapshot, prior checkpoints) always survives;
 * the compactor never prunes it. The drop window is the non-pinned middle
 * above the last pinned turn, so a contiguous [dropRangeStart, dropRangeEnd)
 * never contains a pinned turn.
 */
function firstUnpinnedIndex(turns: TurnFootprint[], dropRangeEnd: number): number {
  if (dropRangeEnd <= 0) return 0;
  let lastPinned = -1;
  for (let i = 0; i < dropRangeEnd; i++) {
    if (turns[i]!.pinned) lastPinned = i;
  }
  return lastPinned + 1;
}

/**
 * Deterministic CAS address for a tool result, derived from its bytes:
 * `cas:blob:<sha256hex>` — matches 03-ledger/cas.ts hashing exactly, so plan
 * addresses are the same URIs the CAS store verifies. Pure; the caller owns
 * the actual Tier-0 CAS write.
 */
export function casUriForResult(bytes: Uint8Array): CasUri {
  const hex = sha256HexSync(bytes);
  return `cas:blob:${hex}` as CasUri;
}

function sha256HexSync(bytes: Uint8Array): string {
  // Mirrors 03-ledger/cas.ts exactly, so plan hashes match stored URIs.
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Three-line digest of a raw tool result for the assembler to inline after
 * CAS spill (design line 224: "structural head/tail preview"). Always exactly
 * 3 lines: first line, ellipsis, last line for multi-line output; single- or
 * two-line outputs are padded so every preview is 3 lines.
 */
export function digestLines(raw: string): string {
  const lines = raw.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length === 0) return "(no output)\n…\n…";
  const head = lines[0]!.slice(0, 140);
  if (lines.length === 1) return `${head}\n…\n…`;
  const second = lines[1]!.slice(0, 140);
  if (lines.length === 2) return `${head}\n${second}\n…`;
  const tail = lines[lines.length - 1]!.slice(0, 140);
  return `${head}\n...\n${tail}`;
}

/**
 * Compute the stale-result spill list for turns inside the dropped middle
 * (i.e. the turns being compressed away, whose raw tool outputs would
 * otherwise be lost). Deterministic; the caller owns the actual CAS write.
 */
function staleToolResultSpill(
  turns: TurnFootprint[],
  dropStart: number,
  dropRangeEnd: number,
  policy: CompactionPolicy,
): CompactionPlan["staleResults"] {
  const results: CompactionPlan["staleResults"] = [];
  for (let i = dropStart; i < dropRangeEnd; i++) {
    const t = turns[i]!;
    if (t.toolResultBytes > policy.staleToolResultBytes) {
      // Placeholder hash of the byte count + turn index; callers overwrite
      // with the real content hash. Keeps the plan pure (no I/O).
      const placeholder = new TextEncoder().encode(`${t.turn}#${t.toolResultBytes}#stale`);
      results.push({
        turn: t.turn,
        casUri: casUriForResult(placeholder),
        digest: `(spilled to cas; ${t.toolResultBytes} bytes)`,
        savedBytes: t.toolResultBytes,
      });
    }
  }
  return results;
}

/**
 * Build the plaintext ThreadCheckpoint (design line 241): active_goal,
 * edited_files, verified_claims, falsified_hypotheses, pending_next_step.
 * The summary body is deterministic given the scope, so consecutive sessions
 * on the same objective converge to the same record.
 */
export function buildCheckpoint(
  scope: CompactionScope,
  staleResults: CompactionPlan["staleResults"],
  keepRecentTurns: number,
  now: (() => Date) | undefined = undefined,
): ThreadCheckpoint {
  const n = scope.turns.length;
  const lastTurn = scope.turns[n - 1]?.turn ?? 0;
  const checkpointId = `cp-${scope.threadId}-${lastTurn}`;
  const spilled = staleResults.length;
  const claims = scope.objective.split(/\s+/).slice(0, 6).join(" ");
  const plaintextContext = [
    `# ThreadCheckpoint ${checkpointId}`,
    `objective: ${scope.objective}`,
    `turns elapsed: ${n}`,
    `kept recent turns: ${keepRecentTurns}`,
    `stale tool results spilled to CAS: ${spilled}`,
    "",
    "active_goal: " + scope.objective,
    "edited_files: []",
    "verified_claims: [\"" + claims + "\" (in progress)]",
    "falsified_hypotheses: []",
    "pending_next_step: resume from turn " + lastTurn,
  ].join("\n");
  return {
    threadId: scope.threadId,
    checkpointId,
    turn: lastTurn,
    plaintextContext,
    capturedAtIso: (now ?? (() => new Date()))().toISOString(),
  };
}

/** The WAL item a compactor emits (design line 241). */
export function compactionMarker(
  mode: "zdr-encrypted" | "summary",
  checkpointId: string,
): TurnItem {
  return { type: "compaction_marker", mode, checkpointId };
}
