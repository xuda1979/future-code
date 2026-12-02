/**
 * Domain Adapter Two-Speed Contract (spec §4 M5, design lines 295-305).
 *
 * Every domain adapter (chip-verification, llm-post-training, surface,
 * scientific-research) MUST implement the two-speed verification protocol.
 *
 * - run_fast_inner_loop: deterministic 1-10% subsample executed in <= 10s,
 *   compared against a differential oracle. Gives --fast oracle signals
 *   without a full clean-room run.
 * - run_clean_room_gate: full tamper-evident verification inside an isolated
 *   clean-room worktree, bound to a per-run salted nonce supplied by
 *   08-fleet. The adapter MUST echo the nonce back inside its signed verdict
 *   JSON so pre-baked fake result files are defeated.
 *
 * Layer 1 imports nothing from other @fc layers (LAYER_ORDER contract linter
 * [FC-LINT-LAYER-001]); this module is pure types, so implementations may
 * live in higher layers (adapters/*, 08-fleet).
 */

/** Subsampled --fast verdict: deterministic signal, not a clean-room proof. */
export interface FastVerdict {
  readonly samplePct: number;
  readonly seed: number;
  /** Differential oracle verdict at subsample scale. */
  readonly verdict: "PASS" | "FAIL" | "UNKNOWN";
  /** Number of subsampled cases executed. */
  readonly casesRun: number;
  /** Wall-clock ms (must be <= 10000 per contract). */
  readonly elapsedMs: number;
  readonly oracleMatched: boolean;
  readonly details: Record<string, unknown>;
}

/** Payload a clean-room gate returns after full tamper-evident verification. */
export interface GateCertificatePayload {
  readonly gateId: string;
  readonly rootHash: string;
  readonly verdict: "PASS" | "FAIL" | "UNKNOWN";
  /** The per-run salted nonce injected by 08-fleet, echoed back verbatim. */
  readonly saltedNonce: string;
  /** sha256 over the adapter's signed verdict JSON (nonce echoed inside). */
  readonly hmacSha256: string;
  readonly issuedAtIso: string;
  readonly metrics: {
    readonly inputCount: number;
    readonly gateCount: number;
    readonly elapsedMs: number;
  };
}

/**
 * Two-speed protocol every domain adapter implements. Structural typing keeps
 * Python (fc_adapter_sdk) and TS facades interchangeable at the TS boundary.
 */
export interface DomainAdapter {
  /**
   * Executes a deterministic 1-10% subsample in <= 10s and compares against a
   * differential oracle.
   */
  run_fast_inner_loop(
    workspace: string,
    sample_pct?: number,
    seed?: number,
  ): FastVerdict;

  /**
   * Runs full tamper-evident verification in an isolated clean-room worktree,
   * bound to a per-run salted nonce.
   */
  run_clean_room_gate(
    clean_worktree: string,
    salted_nonce: string,
  ): GateCertificatePayload;
}

/** Structural check helper: is a candidate a valid DomainAdapter? */
export function isDomainAdapter(
  candidate: unknown,
): candidate is DomainAdapter {
  if (typeof candidate !== "object" || candidate === null) return false;
  const c = candidate as Record<string, unknown>;
  return (
    typeof c.run_fast_inner_loop === "function" &&
    typeof c.run_clean_room_gate === "function"
  );
}
