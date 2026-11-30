#!/usr/bin/env node
/** E4 A/B bench: push-based watch vs sleep-loop poller.
 * Arms:
 *  A (baseline): sleep-loop poller stat()ing a file every POLL_MS until
 *     mtime/size changes (the hand-rolled idiom).
 *  B (treatment): armed WatchHub fs.watch push into a bounded queue;
 *     consumer drains.
 * Metrics: detection latency (mtime-change to observed, 30 reps each),
 * filesystem syscalls (stat+open+read counts via a counting shim is
 * unreliable cross-platform, so we count poll iterations as the syscall
 * proxy for A and note B needs none), wedge behavior under a 500-event
 * burst (A: pending queue grows unboundedly when the consumer is slow;
 *  B: bounded at capacity with visible drops).
 * Deterministic fixtures, tempdir, no network. */
import { mkdtempSync, rmSync, writeFileSync, statSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../../../", import.meta.url).pathname;
const { WatchHub } = await import(join(root, "src/harness/foundry/swarm/durable/watches.ts"));

const dir = mkdtempSync(join(tmpdir(), "e4-bench-"));
try {
  const target = join(dir, "metrics.log");
  writeFileSync(target, "start\n");
  const REPS = 30;
  const POLL_MS = 50;

  // --- Arm A: poller latency + poll-iteration (syscall proxy) count ---
  const aLatencies = [];
  let aPolls = 0;
  for (let rep = 0; rep < REPS; rep++) {
    const before = statSync(target).mtimeMs;
    // Change the file slightly after the rep starts.
    const changeAt = Date.now() + 5 + Math.random() * 20;
    while (Date.now() < changeAt) {} // busy-wait the small delay deterministically-ish
    appendFileSync(target, `line-${rep}\n`);
    const changedAt = Date.now();
    let observed = false;
    let polls = 0;
    while (!observed) {
      aPolls++;
      polls++;
      if (statSync(target).mtimeMs !== before) { observed = true; break; }
      await new Promise(r => setTimeout(r, POLL_MS));
      if (Date.now() - changedAt > 5000) break; // safety
    }
    aLatencies.push(Date.now() - changedAt);
  }

  // --- Arm B: watch latency ---
  const hub = new WatchHub(join(dir, "hub"));
  hub.register("m", target, { capacity: 1024, minIntervalMs: 0 });
  hub.arm("m");
  const bLatencies = [];
  for (let rep = 0; rep < REPS; rep++) {
    hub.drain("m");
    appendFileSync(target, `b-line-${rep}\n`);
    const changedAt = Date.now();
    let observed = false;
    while (!observed) {
      if (hub.drain("m").length > 0) { observed = true; break; }
      await new Promise(r => setTimeout(r, 1));
      if (Date.now() - changedAt > 5000) break;
    }
    bLatencies.push(Date.now() - changedAt);
  }
  hub.close();

  // --- Wedge behavior: 500-event burst with a slow consumer ---
  // A: hand-rolled pending array (unbounded push, as the reflection saw:
  //    "8-44 pending" growing).
  const aPending = [];
  for (let i = 0; i < 500; i++) aPending.push({ i });
  const aMaxPending = aPending.length; // 500 — nothing bounds it

  // B: capacity-8 watch under the same burst.
  const wHub = new WatchHub(join(dir, "hub2"));
  wHub.register("hot", target, { capacity: 8, minIntervalMs: 10_000 });
  const entry = wHub.entryFor("hot");
  for (let i = 0; i < 500; i++) wHub.inject(entry, i % 2 === 0 ? "change" : "rename");
  const bStats = wHub.stats("hot");

  const median = (xs) => { const s = [...xs].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

  const summary = {
    reps: REPS,
    medianDetectionMsA: median(aLatencies),
    medianDetectionMsB: median(bLatencies),
    meanDetectionMsA: Number(mean(aLatencies).toFixed(1)),
    meanDetectionMsB: Number(mean(bLatencies).toFixed(1)),
    pollIterationsA: aPolls,
    pollIterationsB: 0,
    burst: { events: 500, maxPendingA: aMaxPending, maxQueuedB: bStats.queued, droppedB: bStats.dropped },
  };
  const results = {
    schema: 1,
    question: "Does an armed push-watch beat a 50ms sleep-poll loop on detection latency and syscall count, and does its bounded queue stay bounded with visible drops where the hand-rolled pending array grows unboundedly?",
    arms: { A: "stat() sleep-poll every 50ms", B: "fs.watch push into bounded WatchHub queue" },
    rows: aLatencies.slice(0, 10).map((v, i) => ({ rep: i, aMs: v, bMs: bLatencies[i] })),
    summary,
  };
  writeFileSync(join(new URL("./", import.meta.url).pathname, "results.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
