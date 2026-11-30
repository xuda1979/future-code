#!/usr/bin/env node
/** E7 A/B bench: durable artifact ledger vs session-transcript scanning.
 * Arms:
 *  A (baseline): find "which turn created reports/findings.md" by scanning
 *     the session transcript JSONL (the only place the origin was recorded).
 *     Compaction drops the oldest turns; after enough compaction the origin
 *     turn is gone and the scan finds nothing.
 *  B (treatment): ArtifactLedger.get() — O(1) key lookup into the ledger's
 *     durable store; compaction of the transcript is irrelevant.
 * Metrics:
 *  1. recall: fraction of created artifacts whose origin (session+turn) is
 *     recoverable after each compaction stage (baseline collapses to 0).
 *  2. lookup latency: median ms for one origin lookup.
 *  3. ledger size overhead: bytes per recorded artifact (bar: <= 4KB/100).
 * Deterministic: fixed transcript fixture, staged compaction, tempdir. */
import { mkdtempSync, rmSync, writeFileSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../../../", import.meta.url).pathname;
const { ArtifactLedger } = await import(join(root, "src/harness/foundry/swarm/durable/artifacts.ts"));

const dir = mkdtempSync(join(tmpdir(), "e7-bench-"));
try {
  // ---------- Fixture: 120 artifacts across 600 transcript turns ----------
  const ARTIFACTS = 120;
  const TURNS = 600;
  const transcript = [];
  const truth = new Map();
  for (let turn = 1; turn <= TURNS; turn++) {
    const entry = { type: "assistant", turn, content: `work on step ${turn}` };
    if (turn % 5 === 0) {
      const i = turn / 5 - 1;
      const id = `out/report-${String(i).padStart(3, "0")}.md`;
      entry.tool = { name: "write", path: id, bytes: 100 + i };
      truth.set(id, { session: "sess-e7", turn });
    }
    transcript.push(entry);
  }
  const transcriptPath = join(dir, "transcript.jsonl");
  writeFileSync(transcriptPath, transcript.map(e => JSON.stringify(e)).join("\n") + "\n");

  // ---------- Arm A: transcript scan, with staged compaction ----------
  function scanTranscript(targetId) {
    const raw = readText(transcriptPath);
    let found = null;
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry.tool?.name === "write" && entry.tool?.path === targetId) found = { session: "sess-e7", turn: entry.turn };
    }
    return found;
  }
  function readText(path) { return readFileSync(path, "utf8"); }
  function compactTranscript(keepTurns) {
    const raw = readText(transcriptPath);
    const kept = raw.split("\n").filter(l => {
      if (!l.trim()) return false;
      try { return JSON.parse(l).turn > TURNS - keepTurns; } catch { return false; }
    });
    writeFileSync(transcriptPath, kept.join("\n") + "\n");
  }

  const stages = [
    { name: "no compaction", keepTurns: TURNS },
    { name: "50% compacted", keepTurns: Math.floor(TURNS / 2) },
    { name: "90% compacted", keepTurns: Math.floor(TURNS / 10) },
    { name: "context-trimmed (only last 5 turns)", keepTurns: 5 },
  ];
  const baselineRecall = [];
  for (const stage of stages) {
    compactTranscript(stage.keepTurns);
    let recovered = 0;
    for (const [id] of truth) if (scanTranscript(id) !== null) recovered += 1;
    baselineRecall.push({ stage: stage.name, recovered, recall: +(recovered / ARTIFACTS).toFixed(4) });
  }

  // ---------- Arm B: ledger lookup after the same compaction ----------
  const ledgerDir = join(dir, "ledger");
  const ledger = new ArtifactLedger(ledgerDir);
  for (const [id, origin] of truth) {
    ledger.record({ schema: 1, id, path: id, summary: `Report ${id}`,
      origin, createdAt: new Date(Date.now() + origin.turn).toISOString() });
  }
  const ledgerRecall = [];
  for (const stage of stages) {
    let recovered = 0;
    for (const [id, origin] of truth) {
      const found = ledger.get(id);
      if (found && found.origin.turn === origin.turn && found.origin.session === origin.session) recovered += 1;
    }
    ledgerRecall.push({ stage: stage.name, recovered, recall: +(recovered / ARTIFACTS).toFixed(4) });
  }

  // ---------- Latency: single origin lookup, 200 reps each ----------
  function median(values) { const s = [...values].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; }
  const baselineLatencies = [];
  compactTranscript(TURNS); // restore full transcript for a fair latency arm
  for (let i = 0; i < 200; i++) {
    const id = `out/report-${String(i % ARTIFACTS).padStart(3, "0")}.md`;
    const t0 = process.hrtime.bigint();
    scanTranscript(id);
    baselineLatencies.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  const treatmentLatencies = [];
  for (let i = 0; i < 200; i++) {
    const id = `out/report-${String(i % ARTIFACTS).padStart(3, "0")}.md`;
    const t0 = process.hrtime.bigint();
    ledger.get(id);
    treatmentLatencies.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }

  // ---------- Ledger overhead ----------
  const ledgerBytes = statSync(join(ledgerDir, "artifacts.log")).size;
  const bytesPerArtifact = ledgerBytes / ARTIFACTS;

  const results = {
    schema: 1,
    question: "After transcript compaction, does the artifact ledger recover 100% of created-artifact origins at O(1) lookup where transcript scanning collapses to 0%, within <=4KB overhead per 100 artifacts?",
    arms: { A: "session transcript JSONL scan", B: "ArtifactLedger.get()" },
    recall: { baseline: baselineRecall, treatment: ledgerRecall },
    latency: {
      baselineMedianMs: +median(baselineLatencies).toFixed(4),
      treatmentMedianMs: +median(treatmentLatencies).toFixed(4),
      speedup: +(median(baselineLatencies) / median(treatmentLatencies)).toFixed(1),
    },
    overhead: { ledgerBytes, artifacts: ARTIFACTS, bytesPerArtifact: +bytesPerArtifact.toFixed(1) },
  };
  writeFileSync(new URL("./results.json", import.meta.url).pathname, JSON.stringify(results, null, 2) + "\n");
  console.log(JSON.stringify(results, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
