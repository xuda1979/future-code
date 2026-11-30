#!/usr/bin/env node
/** E7 A/B bench: artifact ledger vs transcript scan after compaction.
 * Arms:
 *  A (baseline): the only provenance is the session transcript JSONL;
 *     finding "which turn created findings.md" = scan every line of the
 *     JSONL for a Write tool_use with that path. After compaction the
 *     creating turn is gone from the live context and — in the observed
 *     failure — from the retained slice too; we scan the full retained
 *     transcript.
 *  B (treatment): ArtifactLedger recorded at creation time; lookup is
 *     O(1) get by id.
 * Metrics: recall of created artifacts (100 planted) after a simulated
 * compaction that trims 80% of transcript turns; lookup latency; ledger
     * size overhead per artifact.
 * Deterministic: fixed seed, tempdir, no network. */
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../../../", import.meta.url).pathname;
const { ArtifactLedger } = await import(join(root, "src/harness/foundry/swarm/durable/artifacts.ts"));

const dir = mkdtempSync(join(tmpdir(), "e7-bench-"));
try {
  const ARTIFACTS = 100;
  const TURNS = 4000; // transcript turns; artifacts created in the first 20%
  const sessionDir = join(dir, "session");
  const ledger = new ArtifactLedger(sessionDir);

  // --- Build the full transcript + record every artifact in the ledger ---
  const lines = [];
  const created = [];
  for (let turn = 0; turn < TURNS; turn++) {
    if (turn % (TURNS / ARTIFACTS) === 0 && created.length < ARTIFACTS) {
      const id = `docs/report-${String(created.length).padStart(3, "0")}.md`;
      const summary = `Analysis report ${created.length}`;
      lines.push(JSON.stringify({ type: "assistant", message: { content: [
        { type: "tool_use", name: "Write", input: { file_path: id, content: `# ${summary}` } }] } }));
      ledger.record({ schema: 1, id, path: id, summary,
        origin: { session: "sess-20261121", turn }, createdAt: new Date().toISOString() });
      created.push(id);
      continue;
    }
    lines.push(JSON.stringify({ type: "user", message: { content: [{ type: "text", text: `turn ${turn}` }] } }));
    lines.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `ok ${turn}` }] } }));
  }
  const transcriptPath = join(dir, "session.jsonl");
  writeFileSync(transcriptPath, lines.join("\n") + "\n");
  const transcriptBytes = readFileSync(transcriptPath).byteLength;
  const ledgerBytes = readFileSync(join(sessionDir, "artifacts.log")).byteLength;

  // --- Simulate compaction: retain only the last 20% of turns ---
  const retained = lines.slice(Math.floor(lines.length * 0.8));
  writeFileSync(transcriptPath, retained.join("\n") + "\n");

  // --- Arm A: scan the retained transcript for each artifact's creator ---
  const retainedRaw = readFileSync(transcriptPath, "utf8");
  let aFound = 0;
  const aTimes = [];
  for (const id of created) {
    const t0 = process.hrtime.bigint();
    const hit = retainedRaw.includes(JSON.stringify(id));
    aTimes.push(Number(process.hrtime.bigint() - t0) / 1e6);
    if (hit) aFound++;
  }

  // --- Arm B: ledger lookup ---
  let bFound = 0;
  const bTimes = [];
  for (const id of created) {
    const t0 = process.hrtime.bigint();
    const record = ledger.get(id);
    bTimes.push(Number(process.hrtime.bigint() - t0) / 1e6);
    if (record !== undefined && record.path === id) bFound++;
  }
  const median = (xs) => { const s = [...xs].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

  const summary = {
    artifacts: ARTIFACTS,
    transcriptTurns: TURNS,
    retainedAfterCompaction: `${Math.round(retained.length / lines.length * 100)}%`,
    recallA: `${aFound}/${ARTIFACTS}`,
    recallB: `${bFound}/${ARTIFACTS}`,
    medianLookupMsA: Number(median(aTimes).toFixed(4)),
    medianLookupMsB: Number(median(bTimes).toFixed(4)),
    ledgerBytesPerArtifact: Math.round(ledgerBytes / ARTIFACTS),
    transcriptBytes,
    ledgerBytes,
  };
  const results = {
    schema: 1,
    question: "After a compaction that trims 80% of transcript turns, does the artifact ledger recall 100% of created artifacts at O(1) latency where the transcript scan finds 0%?",
    arms: { A: "retained-transcript full scan", B: "ArtifactLedger get() at creation-time record" },
    rows: created.slice(0, 5).map((id, i) => ({ id, aFound: retainedRaw.includes(JSON.stringify(id)), bFound: ledger.get(id) !== undefined })),
    summary,
  };
  writeFileSync(join(new URL("./", import.meta.url).pathname, "results.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
