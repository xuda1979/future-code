/**
 * @fc/config (Layer 02) — model capability profiles, TOML policy loader,
 * compatibility policy knobs (Sawtooth watermarks, stale-tool result caps).
 */
import type { LayerName } from "@fc/protocol";

/** High/low watermark ratios for Sawtooth Hysteresis Compaction (spec §FIX-5). */
export interface CompactionPolicy {
  highWatermarkRatio: number; // 0.85 — compact only at >= 85% of window
  lowWatermarkRatio: number; // 0.35 — compact down to 35%
  minKeepRecentTurns: number; // >= 4 (hard FatalConfigError assertion)
  staleToolResultBytes: number; // 16_384
}

export const DEFAULT_COMPACTION_POLICY: CompactionPolicy = {
  highWatermarkRatio: 0.85,
  lowWatermarkRatio: 0.35,
  minKeepRecentTurns: 4,
  staleToolResultBytes: 16_384,
};

export interface ModelCapabilityProfile {
  providerProfile: "openai-responses" | "anthropic-messages" | "universal-gateway";
  /** Provider-aligned tool surface (spec §3.1): <= 6 turn-0 primitives. */
  tools: string[];
  supportsDeferLoading: boolean;
}

export type { LayerName };
