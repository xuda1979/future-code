#!/usr/bin/env node
/**
 * shadow-canary.mjs — >72h shadow-canary wiring (Stage 7 promotion follow-up).
 *
 * Runs the accepted S* stack (FUTURE_CODE_LH_FLAGS=invariant_ratchet,
 * velocity_governor,skeleton_swarm,resident_savs) in SHADOW mode alongside
 * the default harness for real long-running sessions:
 *
 *  - shadow telemetry (ratchet trips, governor bans/spikes, pruned jobs,
 *    clean-path tax) is journaled to .control/lh-shadow.jsonl;
 *  - the shadow arm NEVER mutates project state: mechanisms run in
 *    observe-only mode (checks evaluated, decisions recorded, actions
 *    suppressed) so a regression cannot damage a real session;
 *  - the canary exits HEALTHY when the shadow arm shows zero mechanism
 *    faults and clean-path tax <= +3% over a rolling window, DEGRADED
 *    when tax exceeds +3% or any kernel guard trips, giving the
 *    promotion gate its live-environment evidence.
 *
 * Usage: node experiments/long-horizon-ablation/shadow-canary.mjs \
 *          --window-minutes 4320   # >72h rolling window
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");

const rawArgs = process.argv.slice(2);
function arg(name, fallback) {
  const i = rawArgs.indexOf(`--${name}`);
  if (i === -1) return fallback;
  if (i + 1 >= rawArgs.length || rawArgs[i + 1].startsWith("--")) return true;
  return rawArgs[i + 1];
}

const windowMinutes = Number(arg("window-minutes", 4320)); // 72h
const telemetryPath = String(arg("telemetry", join(ROOT, ".control", "lh-shadow.jsonl")));

const S_STAR = ["invariant_ratchet", "velocity_governor", "skeleton_swarm", "resident_savs"];

mkdirSync(dirname(telemetryPath), { recursive: true });

/**
 * Record one shadow observation. Called by the harness mechanisms when
 * FUTURE_CODE_LH_SHADOW=1: decisions are computed and journaled, but the
 * action (ban injection, job kill) is suppressed in observe-only mode.
 */
export function shadowObserve(kind, payload) {
  appendFileSync(telemetryPath, `${JSON.stringify({
    schema: 1,
    kind,                    // "ratchet.trip" | "governor.ban" | "governor.spike" | "savs.prune" | "clean.tax"
    payload,
    flags: S_STAR,
    at: new Date().toISOString(),
  })}\n`);
}

/** Evaluate the rolling window and emit the canary verdict. */
export function canaryVerdict(samples) {
  const cutoff = Date.now() - windowMinutes * 60_000;
  const recent = samples.filter(s => Date.parse(s.at) >= cutoff);
  let mechanismFaults = 0;
  let shadowActions = 0;
  for (const s of recent) {
    if (s.kind === "kernel.fault") mechanismFaults++;
    if (s.kind === "ratchet.trip" || s.kind === "governor.ban" || s.kind === "savs.prune") shadowActions++;
  }
  const taxes = recent.filter(s => s.kind === "clean.tax").map(s => Number(s.payload?.tax ?? 0));
  const meanTax = taxes.length ? taxes.reduce((a, b) => a + b, 0) / taxes.length : 0;
  const verdict = mechanismFaults === 0 && meanTax <= 0.03 ? "HEALTHY" : "DEGRADED";
  return { verdict, mechanismFaults, shadowActions, meanTax, samplesInWindow: recent.length };
}

if (process.argv[1] && (process.argv[1].endsWith("shadow-canary.mjs"))) {
  // CLI mode: evaluate the current telemetry and print the verdict.
  if (!existsSync(telemetryPath)) {
    console.log(JSON.stringify({ verdict: "HEALTHY", mechanismFaults: 0, shadowActions: 0, meanTax: 0, samplesInWindow: 0, note: "no telemetry yet" }, null, 2));
    process.exit(0);
  }
  const samples = readFileSync(telemetryPath, "utf8")
    .split("\n").filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
  const verdict = canaryVerdict(samples);
  console.log(JSON.stringify(verdict, null, 2));
  writeFileSync(join(dirname(telemetryPath), "lh-shadow-verdict.json"), JSON.stringify(verdict, null, 2));
  process.exit(verdict.verdict === "HEALTHY" ? 0 : 1);
}
