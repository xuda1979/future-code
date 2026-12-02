/**
 * Shared type surface for the three polymorphic provider harnesses
 * (packages/05-tools/polymorphic/, spec §4.2).
 *
 * Layering rule: Layer 05 must NOT import from Layer 07 (07-brain). The
 * `ToolDefinition` shape is therefore redeclared locally, structurally
 * identical to the prefix-assembler contract ({name, description <= 12 lines,
 * parameters?}) so the deterministic Block-1 assembler accepts these objects
 * unchanged.
 */

/** Structural mirror of @fc/brain ToolDefinition (deterministic sort by name). */
export interface ToolDefinition {
  readonly name: string;
  /** <= 12 lines; spec §4.1 Block-1 contract. */
  readonly description: string;
  readonly parameters?: unknown;
}

/** A parsed tool argument payload before dispatch (canonical JSON object). */
export type ToolArguments = Record<string, unknown>;

/** Result envelope every harness returns to fc-daemon for WAL recording. */
export interface HarnessCallResult {
  callId: string;
  ok: boolean;
  /** Human-readable concise result (<= 16 KB inline; larger spills to CAS). */
  conciseText: string;
  /** Optional CAS spillover URI when conciseText exceeded the inline cap. */
  casUri?: `cas:${string}:${string}`;
  exitCode: number;
  /** Fuzzy-whitespace diagnostics on exact-match edit failure (Gateway). */
  diagnostics?: string[];
}

/** Provider profile keys, aligned with @fc/config ModelCapabilityProfile. */
export type ProviderProfile = "openai-responses" | "anthropic-messages" | "universal-gateway";
