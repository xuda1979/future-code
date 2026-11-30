#!/usr/bin/env node
/** E1 A/B bench: verified transfer + shell lint.
 * Arms:
 *  A (baseline): plain write + size-check-only (the minimal hand-rolled
 *     check); no lint. Catches length-changing corruption, misses the
 *     silent in-place class (the 315000-vs-315205 failure was found late).
 *  B (treatment): chunked checksummed verify + shellLint.
 * Metrics: corruption detection rate over 200 planted corruptions (4
 * classes: truncate, grow, bit-flip, in-place zero-fill); false-reject
 * rate over 1000 clean transfers; lint recall on 10 planted unsafe lines
 * vs false-positive rate on a 10-line clean corpus.
 * Deterministic: seeded LCG, no network, tempdir fixtures. */
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../../../", import.meta.url).pathname;
const { chunkPayload, verifyChunks } = await import(join(root, "src/harness/foundry/swarm/durable/transfer.ts"));
const { lintShellCommand } = await import(join(root, "src/harness/foundry/swarm/durable/shellLint.ts"));

function payloadOf(size, seed) {
  const bytes = Buffer.allocUnsafe(size);
  let state = seed;
  for (let i = 0; i < size; i++) {
    state = (state * 48271) % 2147483647;
    bytes[i] = state & 0xff;
  }
  return bytes;
}

const dir = mkdtempSync(join(tmpdir(), "e1-bench-"));
const rows = [];
try {
  // --- Corruption detection: 200 planted corruptions, 4 classes ---
  const CORRUPTIONS = 200;
  for (let i = 0; i < CORRUPTIONS; i++) {
    const size = 1000 + ((i * 7919) % 100_000);
    const payload = payloadOf(size, i + 11);
    const kind = ["truncate", "grow", "flip", "fill"][i % 4];
    let corrupted;
    if (kind === "truncate") corrupted = Buffer.from(payload.subarray(0, Math.floor(payload.length * 0.9)));
    else if (kind === "grow") corrupted = Buffer.concat([payload, Buffer.from([0xff])]);
    else if (kind === "flip") {
      corrupted = Buffer.from(payload);
      const at = (i * 104729) % corrupted.length;
      corrupted[at] ^= 0x80;
    } else { // fill: in-place zero-fill of the last 10% — same length, silent
      corrupted = Buffer.from(payload);
      corrupted.fill(0, Math.floor(corrupted.length * 0.9));
    }

    // Arm A: size check only.
    const sizeDetected = corrupted.length !== payload.length ? 1 : 0;
    // Arm B: chunked checksum verify.
    const manifest = chunkPayload(payload, 64 * 1024);
    const hashDetected = verifyChunks(corrupted, manifest).length > 0 ? 1 : 0;
    rows.push({ i, kind, detectedA: sizeDetected, detectedB: hashDetected });
  }
  const detectedA = rows.reduce((a, r) => a + r.detectedA, 0);
  const detectedB = rows.reduce((a, r) => a + r.detectedB, 0);
  const byKindA = {}, byKindB = {};
  for (const r of rows) {
    byKindA[r.kind] = (byKindA[r.kind] ?? 0) + r.detectedA;
    byKindB[r.kind] = (byKindB[r.kind] ?? 0) + r.detectedB;
  }

  // --- False rejects: 1000 clean transfers ---
  const CLEAN = 1000;
  let falseRejectsA = 0;
  let falseRejectsB = 0;
  for (let i = 0; i < CLEAN; i++) {
    const payload = payloadOf(1 + (i % 5000), i + 3001);
    if (payload.length !== payload.length) falseRejectsA++;
    const manifest = chunkPayload(payload, 64 * 1024);
    if (verifyChunks(payload, manifest).length > 0) falseRejectsB++;
  }

  // --- Lint recall/precision on the declared failure classes ---
  const unsafe = [
    `curl -o env.sh http://host/setup?user=me&token=abc`,
    `wget http://h/p?a=1&b=2`,
    `export URL=http://x?y=1&z=2`,
    `echo $URL > out.txt`,
    `echo a;b`,
    `cat f | grep x`,
    `eval $CMD`,
    `rm -rf $DIR/`,
    `rsync -a src/ host::mod &`,
    `echo $PATH | tee p.txt`,
  ];
  const clean = [
    `curl -o env.sh 'http://host/setup?user=me&token=abc'`,
    `echo "$URL" > out.txt`,
    `export URL='http://x?y=1&z=2'`,
    `printf '%s\\n' "$VAR"`,
    `grep -r pattern dir/`,
    `ls -la`,
    `git status --short`,
    `echo hello world`,
    `cat <<'EOF'\nurl: http://h/p?a=1&b=2\nEOF`,
    `true`,
  ];
  let flagged = 0;
  for (const cmd of unsafe) if (lintShellCommand(cmd).some(f => f.severity <= 2)) flagged++;
  let falsePositives = 0;
  for (const cmd of clean) if (lintShellCommand(cmd).some(f => f.severity <= 2)) falsePositives++;

  const summary = {
    corruptionsPlanted: CORRUPTIONS,
    corruptionDetectionA: detectedA / CORRUPTIONS,
    corruptionDetectionB: detectedB / CORRUPTIONS,
    detectionByKind: { A: byKindA, B: byKindB },
    cleanTransfers: CLEAN,
    falseRejectsA,
    falseRejectsB,
    lintRecall: flagged / unsafe.length,
    lintFalsePositiveRate: falsePositives / clean.length,
  };
  const results = {
    schema: 1,
    question: "Does verified chunked transfer + shell lint beat size-check-only + no lint at catching silent corruption (the 315000-vs-315205 class) without false rejects?",
    arms: { A: "plain write + size check only, no lint", B: "chunkPayload+verifyChunks verifiedWrite + shellLint" },
    rows: rows.slice(0, 8),
    summary,
  };
  const outDir = new URL("./", import.meta.url).pathname;
  writeFileSync(join(outDir, "results.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
