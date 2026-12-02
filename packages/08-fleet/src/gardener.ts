/**
 * fc-gardener scheduled doc/quality cleanup workflow (spec §4.4 M5,
 * design line 351).
 *
 * QUALITY_SCORE.md is a derived ledger: "regenerate it with
 * `fc gardener --refresh`, never edit by hand during a milestone"
 * (QUALITY_SCORE.md header contract). This module owns the refresh —
 * it recomputes the per-package score table from fresh host-side probes
 * (CleanlinessProbe) plus measured latency, and emits the canonical
 * QUALITY_SCORE.md body deterministically.
 *
 * Layer 8: imports only same-package SLO types; no upward imports.
 */
import type { CleanlinessProbe, CleanlinessGrade } from "./slo.ts";
import { gradeCleanliness } from "./slo.ts";

/** Latency component grade (0..100) for one package. */
export interface LatencyProbe {
  readonly packageId: string;
  /** Host-measured p50/p99 in ms from the package's own milestone gate. */
  readonly p50Ms: number;
  readonly p99Ms: number;
  /** The package's milestone latency budget (p99 bound, ms). */
  readonly p99BudgetMs: number;
}

/** Everything gardener needs to grade one package row. */
export interface GardenerRowInput {
  readonly probe: CleanlinessProbe;
  readonly latency: LatencyProbe;
}

/** One rendered QUALITY_SCORE.md table row. */
export interface ScoreRow {
  readonly packageId: string;
  readonly layersOk: number;
  readonly testsOk: number;
  readonly evidencesOk: number;
  readonly docOk: number;
  readonly latencyOk: number;
  /** Mean of the five components, one decimal, as rendered. */
  readonly composite: number;
  readonly raw: GardenerRowInput;
}

function latencyScore(latency: LatencyProbe): number {
  if (latency.p99BudgetMs <= 0) return latency.p99Ms === 0 ? 0 : 100;
  if (latency.p99Ms > latency.p99BudgetMs) return 50;
  const ratio = latency.p99Ms / latency.p99BudgetMs;
  return Math.round((1 - ratio) * 100);
}

/** Grade one package and fold in host-measured latency. */
export function gradeRow(input: GardenerRowInput): ScoreRow {
  const clean = gradeCleanliness(input.probe);
  const lat = latencyScore(input.latency);
  const components = [
    clean.failed.includes("layers_ok") ? 0 : 100,
    clean.failed.includes("tests_ok") ? 0 : 100,
    clean.failed.includes("evidences_ok") ? 0 : 100,
    clean.failed.includes("doc_ok") ? 0 : 100,
    lat,
  ];
  const composite = Math.round((components.reduce((a, b) => a + b, 0) / components.length) * 10) / 10;
  return {
    packageId: input.probe.packageId,
    layersOk: components[0],
    testsOk: components[1],
    evidencesOk: components[2],
    docOk: components[3],
    latencyOk: lat,
    composite,
    raw: input,
  };
}

/**
 * Render the canonical QUALITY_SCORE.md body (table only). Header/legend are
 * maintained by hand as prose; the ledger table is recomputed here so scores
 * can never be hand-edited into acceptance.
 */
export function renderQualityScoreTable(rows: readonly ScoreRow[]): string {
  const sorted = [...rows].sort((a, b) => a.packageId.localeCompare(b.packageId));
  const legend = (v: number) => (v >= 90 ? "healthy" : v >= 75 ? "watch" : "requalify");
  const lines = [
    "| Package | layers_ok | tests_ok | evidences_ok | doc_ok | latency_ok | Composite |",
    "| :--- | :---: | :---: | :---: | :---: | :---: | :---: |",
  ];
  for (const row of sorted) {
    lines.push(
      `| ${row.packageId} | ${row.layersOk} | ${row.testsOk} | ${row.evidencesOk} | ${row.docOk} | ${row.latencyOk} | ${row.composite} (${legend(row.composite)}) |`,
    );
  }
  return lines.join("\n");
}

/**
 * Scheduled cleanup pass: drop placeholder "pending" rows whose inputs
 * vanished and fail rows whose grades requalify, per the QUALITY_SCORE.md
 * contract ("< 75 requalify before next milestone").
 */
export function gardenerCleanupPass(
  rows: readonly ScoreRow[],
  requalifyThreshold = 75,
): { keep: readonly ScoreRow[]; requalify: readonly ScoreRow[] } {
  return {
    keep: rows.filter((r) => r.composite >= requalifyThreshold),
    requalify: rows.filter((r) => r.composite < requalifyThreshold),
  };
}
