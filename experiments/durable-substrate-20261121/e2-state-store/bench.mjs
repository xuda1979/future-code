#!/usr/bin/env node
/** E2 A/B bench: queryable state store vs markdown-scan database.
 * Arms:
 *  A (baseline): 3MB append-only markdown log (STATUS.md idiom); lookup =
 *     full-file read + line scan for the latest "## key: value" record.
 *  B (treatment): StateStore; lookup = get(key) on the key index.
 * Metrics: latest-record lookup latency (median of 200 lookups over 20
 * keys), correctness (both must return the same latest value), torn-write
 * resilience (kill-mid-append simulated; baseline naive line parse breaks,
 * treatment discards the torn tail).
 * Deterministic: fixed seed, tempdir fixtures, no network. */
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../../../", import.meta.url).pathname;
const { StateStore } = await import(join(root, "src/harness/foundry/swarm/durable/stateStore.ts"));

const dir = mkdtempSync(join(tmpdir(), "e2-bench-"));
try {
  // --- Build both fixtures with the same data ---
  const KEYS = 20;
  const ROUNDS = 3000; // enough markdown to exceed 3MB
  const markdownLines = [];
  const expectedLatest = new Map();
  const store = new StateStore(dir, "status");
  let seq = 0;
  for (let round = 0; round < ROUNDS; round++) {
    for (let k = 0; k < KEYS; k++) {
      const key = `worker.gpu${k}.state`;
      const value = `round-${round}-epoch-${round * 10 + k}-loss-${(1 / (round + 1)).toFixed(6)}-padding-${"x".repeat(40)}`;
      markdownLines.push(`## ${key}: ${value}`);
      expectedLatest.set(key, value);
      store.put(key, value);
      seq++;
    }
  }
  const markdownPath = join(dir, "STATUS.md");
  writeFileSync(markdownPath, markdownLines.join("\n") + "\n");
  const mdBytes = readFileSync(markdownPath).byteLength;
  const logBytes = readFileSync(join(dir, "status.log")).byteLength;

  // --- Baseline lookup: read all, scan for latest matching line ---
  function markdownLatest(key) {
    const raw = readFileSync(markdownPath, "utf8");
    let latest = null;
    for (const line of raw.split("\n")) {
      if (line.startsWith(`## ${key}: `)) latest = line.slice(`## ${key}: `.length);
    }
    return latest;
  }

  // --- Measure: 200 lookups over the 20 keys ---
  const LOOKUPS = 200;
  let aCorrect = 0, bCorrect = 0;
  const aTimes = [], bTimes = [];
  for (let i = 0; i < LOOKUPS; i++) {
    const key = `worker.gpu${i % KEYS}.state`;
    const expected = expectedLatest.get(key);
    let t0 = process.hrtime.bigint();
    const a = markdownLatest(key);
    aTimes.push(Number(process.hrtime.bigint() - t0) / 1e6);
    if (a === expected) aCorrect++;
    t0 = process.hrtime.bigint();
    const b = store.get(key);
    bTimes.push(Number(process.hrtime.bigint() - t0) / 1e6);
    if (b === expected) bCorrect++;
  }
  const median = (xs) => { const s = [...xs].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

  // --- Torn-write resilience: append a partial line to each fixture ---
  appendFileSync(markdownPath, `## worker.gpu0.state: TORN_PARTIAL_NO_NEWLINE`);
  appendFileSync(join(dir, "status.log"), `{"key":"worker.gpu0.state","value":"TORN`);
  const tornMd = (() => {
    // Naive markdown parse: the torn tail becomes part of the last record.
    const raw = readFileSync(markdownPath, "utf8");
    let latest = null;
    for (const line of raw.split("\n")) {
      if (line.startsWith(`## worker.gpu0.state: `)) latest = line.slice(`## worker.gpu0.state: `.length);
    }
    return latest;
  })();
  const healedStore = new StateStore(dir, "status");
  const tornB = healedStore.get("worker.gpu0.state");

  const summary = {
    fixtureMarkdownBytes: mdBytes,
    fixtureLogBytes: logBytes,
    lookups: LOOKUPS,
    medianLookupMsA: Number(median(aTimes).toFixed(4)),
    medianLookupMsB: Number(median(bTimes).toFixed(4)),
    speedup: Number((median(aTimes) / median(bTimes)).toFixed(1)),
    correctnessA: `${aCorrect}/${LOOKUPS}`,
    correctnessB: `${bCorrect}/${LOOKUPS}`,
    tornWrite: {
      baselineLatestAfterTorn: tornMd,
      baselineCorrupted: tornMd !== expectedLatest.get("worker.gpu0.state"),
      treatmentLatestAfterTorn: tornB,
      treatmentHealed: tornB === expectedLatest.get("worker.gpu0.state"),
    },
  };
  const results = {
    schema: 1,
    question: "Does the key-indexed StateStore beat grep-scanning a 3MB markdown append-log at latest-record lookup, at equal correctness, while surviving torn writes?",
    arms: { A: "markdown append-log full-file scan", B: "StateStore key index get()" },
    rows: aTimes.slice(0, 5).map((t, i) => ({ lookup: i, aMs: t.toFixed(4), bMs: bTimes[i].toFixed(4) })),
    summary,
  };
  writeFileSync(join(new URL("./", import.meta.url).pathname, "results.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
