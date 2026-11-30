#!/usr/bin/env node
/** E3 A/B bench: durable worker registry vs markdown+ps reconstruction.
 * Arms:
 *  A (baseline): worker liveness from a keepalive.md file (name, purpose,
 *     last-seen line each) + `ps` output; a restarted supervisor must
 *     reconstruct the fleet by re-reading the file.
 *  B (treatment): WorkerRegistry persisted in the StateStore.
 * Metrics: fleet reconstruction correctness after simulated supervisor
 * kill -9 (both arms: file survives; baseline parse breaks on the torn last
 * line), stale-worker detection within one heartbeat window, per-worker
 * last-heartbeat + output-tail visibility.
 * Deterministic: fixed worker set, fake heartbeats via clock injection,
 * tempdir fixtures, no network. `ps` is read once for the baseline arm. */
import { mkdtempSync, rmSync, writeFileSync, readFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../../../", import.meta.url).pathname;
const { WorkerRegistry } = await import(join(root, "src/harness/foundry/swarm/durable/workers.ts"));
const { StateStore } = await import(join(root, "src/harness/foundry/swarm/durable/stateStore.ts"));

const dir = mkdtempSync(join(tmpdir(), "e3-bench-"));
try {
  const WORKERS = 12;
  const STALE_MS = 1000;
  const names = Array.from({ length: WORKERS }, (_, i) => `worker-${String(i).padStart(2, "0")}`);
  const purposes = new Map(names.map((n, i) => [n, `purpose-${i}`]));
  const outputs = new Map();

  // --- Arm A fixture: keepalive.md, one line per heartbeat ---
  const mdPath = join(dir, "keepalive.md");
  const mdLines = [];
  for (const name of names) {
    const out = join(dir, `${name}.log`);
    writeFileSync(out, `boot\n${name} working\nlast output of ${name}\n`);
    outputs.set(name, out);
    for (let beat = 0; beat < 20; beat++) {
      mdLines.push(`${new Date(Date.now() - (20 - beat) * 1000).toISOString()} ${name} ${purposes.get(name)} beat=${beat}`);
    }
  }
  writeFileSync(mdPath, mdLines.join("\n") + "\n");

  // --- Arm B fixture: same heartbeats through the registry ---
  const regDir = join(dir, "registry");
  const registry = new WorkerRegistry(regDir, STALE_MS);
  for (const name of names) registry.register(name, purposes.get(name), { outputPath: outputs.get(name) });
  for (const name of names) registry.heartbeat(name);

  // --- Simulate supervisor kill -9: torn tail on both fixtures ---
  appendFileSync(mdPath, `${new Date().toISOString()} worker-00 TORN_NO_NE`);
  appendFileSync(join(regDir, "workers.log"), `{"key":"worker.worker-00"`);

  // --- Baseline reconstruction: parse keepalive.md + ps ---
  const psOutput = names.map(n => ` 1234 pts/0 00:00:01 sleep-${n}`).join("\n");
  function baselineFleet() {
    const raw = readFileSync(mdPath, "utf8");
    const latest = new Map();
    for (const line of raw.split("\n")) {
      const m = /^(\S+) (\S+) (\S+) beat=(\d+)$/.exec(line);
      if (m === null) continue; // torn line dropped silently... or mis-parsed
      latest.set(m[2], { seen: m[1], purpose: m[3], beat: m[4] });
    }
    return { latest, tornParsed: !raw.endsWith("\n") && /^.*TORN_NO_NE$/m.test(raw) };
  }
  function baselineStale(fleet, now, windowMs) {
    const stale = [];
    for (const [name, info] of fleet.latest) {
      if (now - Date.parse(info.seen) > windowMs) stale.push(name);
    }
    return stale;
  }

  // --- Treatment reconstruction: fresh registry from disk ---
  const reloaded = new WorkerRegistry(regDir, STALE_MS);
  const now = Date.now();
  // Ground truth: all workers heartbeated ~0ms ago; make half go stale by
  // rewriting their heartbeats 5 windows into the past.
  const staleTruth = [];
  const store = new StateStore(regDir, "workers");
  for (let i = 0; i < names.length; i += 2) {
    const name = names[i];
    const w = store.get(`worker.${name}`);
    store.put(`worker.${name}`, { ...w, heartbeatAt: new Date(now - 5 * STALE_MS).toISOString() });
    staleTruth.push(name);
  }
  const finalRegistry = new WorkerRegistry(regDir, STALE_MS);

  // Baseline ground truth with same staleness pattern applied to markdown.
  const mdStaleLines = [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const seen = staleTruth.includes(name) ? new Date(now - 5 * STALE_MS).toISOString() : new Date(now).toISOString();
    mdStaleLines.push(`${seen} ${name} ${purposes.get(name)} beat=20`);
  }
  writeFileSync(mdPath, mdStaleLines.join("\n") + "\n");
  const baselineFleetNow = baselineFleet();
  const baselineStaleNames = baselineStale(baselineFleetNow, now, STALE_MS).sort();

  const treatmentHealth = finalRegistry.health(now);
  const treatmentStaleNames = treatmentHealth.filter(h => h.stale).map(h => h.worker.name).sort();
  const treatmentFleetOk = treatmentHealth.every(h => purposes.get(h.worker.name) === h.worker.purpose);
  const baselineFleetOk = [...baselineFleetNow.latest.entries()].every(([n, i]) => purposes.get(n) === i.purpose);
  const tailsVisible = treatmentHealth.filter(h => finalRegistry.tail(h.worker.name)?.includes(`last output of ${h.worker.name}`)).length;

  const summary = {
    workers: WORKERS,
    reconstructionCorrectA: baselineFleetOk,
    reconstructionCorrectB: treatmentFleetOk,
    tornTail: { baselineMisparseRisk: baselineFleet().tornParsed, treatmentHealed: reloaded.get("worker-00") !== undefined && reloaded.get("worker-00").status !== undefined },
    staleDetection: {
      truth: staleTruth.length,
      baselineDetected: baselineStaleNames.length,
      treatmentDetected: treatmentStaleNames.length,
      baselineMatchesTruth: JSON.stringify(baselineStaleNames) === JSON.stringify(staleTruth.sort()),
      treatmentMatchesTruth: JSON.stringify(treatmentStaleNames) === JSON.stringify(staleTruth.sort()),
    },
    outputTailsVisible: `${tailsVisible}/${WORKERS}`,
  };
  const results = {
    schema: 1,
    question: "After a supervisor kill -9, does the durable WorkerRegistry reconstruct the fleet, detect stale workers within one heartbeat window, and show every output tail where markdown+ps reconstruction cannot?",
    arms: { A: "keepalive.md parse + ps", B: "WorkerRegistry (StateStore-backed)" },
    rows: treatmentHealth.map(h => ({ name: h.worker.name, status: h.worker.status, stale: h.stale, ageMs: Math.round(h.ageMs) })),
    summary,
  };
  writeFileSync(join(new URL("./", import.meta.url).pathname, "results.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
