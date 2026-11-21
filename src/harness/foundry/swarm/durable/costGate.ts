/** Cost-classed actions, dry-run receipt gates, and a native no-progress
 * watchdog.
 *
 * Gap: "no local prover gate before burning NPUs" — expensive actions ran
 * without cheap dry-runs, and stalls had to be caught by hand-written
 * guardian files (trip-wires: >15 min, 0 steps → auto-pause). This module
 * makes both native: actions declare a cost class; `expensive` requires a
 * fresh dry-run receipt before running; the watchdog tracks a progress
 * signal and reports "stalled" when it stops advancing within a window.
 *
 * The gate decides nothing on its own: it answers "is this action admissible
 * given its receipts?" and "has this job stalled?" — callers enforce. */
import { invariant } from "../../kernel.ts";
import { StateStore } from "./stateStore.ts";

export const RECEIPT_SCHEMA = 1;
/** A dry-run receipt older than this (ms) is stale and no longer admits an
 * expensive action. */
export const RECEIPT_FRESH_MS = 15 * 60_000;
/** Default no-progress window for the watchdog. */
export const DEFAULT_STALL_MS = 15 * 60_000;

export type CostClass = "cheap" | "moderate" | "expensive";

export interface DryRunReceipt {
  schema: 1;
  /** Identifies the dry-run that produced this receipt (e.g. a command id). */
  checkId: string;
  /** True when the dry run passed. */
  passed: boolean;
  /** Human-readable evidence line from the dry run. */
  evidence: string;
  at: string;
}

export interface GateDecision {
  allowed: boolean;
  reason: string;
  requiredReceiptFor?: string;
}

export interface StallReport {
  stalled: boolean;
  /** ms since the last progress signal, or null when none was ever seen. */
  silenceMs: number | null;
  lastProgressAt: string | null;
}

function isIso(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

export class CostGate {
  private readonly store: StateStore;
  private readonly receiptFreshMs: number;
  private readonly stallMs: number;

  constructor(directory: string, options: { receiptFreshMs?: number; stallMs?: number } = {}) {
    this.store = new StateStore(directory, "receipts");
    this.receiptFreshMs = options.receiptFreshMs ?? RECEIPT_FRESH_MS;
    this.stallMs = options.stallMs ?? DEFAULT_STALL_MS;
    invariant(Number.isSafeInteger(this.receiptFreshMs) && this.receiptFreshMs > 0, "invalid receipt freshness");
    invariant(Number.isSafeInteger(this.stallMs) && this.stallMs > 0, "invalid stall window");
  }

  /** Record a dry-run result. A failed dry run is recorded too — a stale
   * failing receipt still blocks, which is the point. */
  recordReceipt(receipt: DryRunReceipt): void {
    invariant(receipt.schema === 1, "invalid receipt schema");
    invariant(typeof receipt.checkId === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(receipt.checkId), "invalid check id");
    invariant(typeof receipt.passed === "boolean", "invalid receipt verdict");
    invariant(typeof receipt.evidence === "string" && receipt.evidence.length > 0 && receipt.evidence.length <= 2048, "invalid receipt evidence");
    invariant(isIso(receipt.at), "invalid receipt timestamp");
    this.store.put(`receipt.${receipt.checkId}`, receipt);
  }

  /** Is the action admissible? Cheap and moderate always; expensive needs a
   * passing receipt fresher than receiptFreshMs. */
  admit(actionId: string, cost: CostClass, now = Date.now()): GateDecision {
    invariant(typeof actionId === "string" && actionId.length > 0 && actionId.length <= 128, "invalid action id");
    invariant(["cheap", "moderate", "expensive"].includes(cost), "invalid cost class");
    if (cost !== "expensive") return { allowed: true, reason: `${cost} actions run ungated` };
    const raw = this.store.get(`receipt.${actionId}`) as DryRunReceipt | undefined;
    if (raw === undefined) {
      return { allowed: false, reason: "expensive action has no dry-run receipt; run the cheap dry-run first",
        requiredReceiptFor: actionId };
    }
    if (!raw.passed) {
      return { allowed: false, reason: `dry run failed: ${raw.evidence}`, requiredReceiptFor: actionId };
    }
    const age = now - Date.parse(raw.at);
    if (age > this.receiptFreshMs) {
      return { allowed: false, reason: `dry-run receipt is stale (${Math.round(age / 1000)}s old > ${Math.round(this.receiptFreshMs / 1000)}s); re-run it`,
        requiredReceiptFor: actionId };
    }
    return { allowed: true, reason: `dry run passed ${Math.round(age / 1000)}s ago: ${raw.evidence}` };
  }

  /** Watchdog state: a progress marker plus the last time it advanced. */
  recordProgress(jobId: string, marker: string | number, now = Date.now()): void {
    invariant(typeof jobId === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(jobId), "invalid job id");
    invariant(typeof marker === "string" || (typeof marker === "number" && Number.isFinite(marker)), "invalid progress marker");
    invariant(Number.isSafeInteger(now), "invalid now");
    this.store.put(`progress.${jobId}`, { marker, at: new Date(now).toISOString() });
  }

  /** Has the job stalled? Stalled = a progress record exists but its marker
   * has not advanced within stallMs, OR no progress was ever recorded and
   * the job started more than stallMs ago. */
  stalled(jobId: string, startedAtMs: number | null, now = Date.now()): StallReport {
    invariant(Number.isSafeInteger(now), "invalid now");
    invariant(startedAtMs === null || Number.isSafeInteger(startedAtMs), "invalid start time");
    const record = this.store.get(`progress.${jobId}`) as { marker: string | number; at: string } | undefined;
    if (record === undefined) {
      if (startedAtMs === null) return { stalled: false, silenceMs: null, lastProgressAt: null };
      const silence = now - startedAtMs;
      return { stalled: silence > this.stallMs, silenceMs: silence, lastProgressAt: null };
    }
    const silence = now - Date.parse(record.at);
    return {
      stalled: silence > this.stallMs,
      silenceMs: silence,
      lastProgressAt: record.at,
    };
  }
}
