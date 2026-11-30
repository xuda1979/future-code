#!/usr/bin/env node
/** E6 A/B bench: persistent task queue vs markdown whole-file rewrite.
 * Arms:
 *  A (baseline): bugqueue.md — claim = read whole file, flip one line,
 *     rewrite whole file. 16 real concurrent claimer processes contend for
 *     8 tasks; last-writer-wins loses updates.
 *  B (treatment): TaskQueue — exclusive claim lock + reload-under-lock +
 *     single-line append. Same 16 concurrent claimer processes.
 * Metrics: double-claims (two owners hold the same task), lost claims
 *     (claimers that read pending state but whose write vanished), tasks
 *     left unclaimed, restart survival of the pending set.
 * Deterministic fixtures, tempdir, no network. */
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const root = new URL("../../../", import.meta.url).pathname;
const NODE = process.execPath;
const dir = mkdtempSync(join(tmpdir(), "e6-bench-"));
const TASKS = 8;
const CLAIMERS = 16;

function runClaimers(scriptPath, args, stripTypes = false) {
  return Promise.all(Array.from({ length: CLAIMERS }, (_, c) => new Promise((resolve) => {
    const flags = stripTypes ? ["--experimental-strip-types", scriptPath] : [scriptPath];
    const child = spawn(NODE, [...flags, ...args, `claimer-${c}`], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", d => { out += d; });
    child.on("close", code => resolve({ code, out, claimer: c }));
  })));
}

try {
  // --- Arm A: markdown whole-file rewrite, 16 concurrent processes ---
  const mdPath = join(dir, "bugqueue.md");
  writeFileSync(mdPath, Array.from({ length: TASKS }, (_, i) =>
    `- [ ] task-${i}: fix ${i}`).join("\n") + "\n");
  const claimerA = join(dir, "claim-a.mjs");
  writeFileSync(claimerA, `
    import { readFileSync, writeFileSync } from "node:fs";
    const [path, owner] = process.argv.slice(2);
    const body = readFileSync(path, "utf8");
    const lines = body.split("\\n");
    const index = lines.findIndex(l => l.startsWith("- [ ] "));
    if (index === -1) { console.log("empty"); process.exit(0); }
    const task = lines[index].match(/task-(\\d+)/)[1];
    lines[index] = lines[index].replace("- [ ] ", "- [x] ") + " (owner:" + owner + ")";
    writeFileSync(path, lines.join("\\n"));
    console.log("claimed:" + task + ":" + owner);
  `);
  const aResults = await runClaimers(claimerA, [mdPath]);
  const aClaims = aResults.map(r => r.out.trim()).filter(l => l.startsWith("claimed:"));
  const mdFinal = readFileSync(mdPath, "utf8");
  // Double-claim detection: same task claimed by two owners.
  const aOwnersByTask = new Map();
  for (const line of aClaims) {
    const [, task, owner] = line.split(":");
    if (!aOwnersByTask.has(task)) aOwnersByTask.set(task, new Set());
    aOwnersByTask.get(task).add(owner);
  }
  const aDoubleClaims = [...aOwnersByTask.values()].filter(s => s.size > 1).length;
  // Lost-claim detection: a claimer reported claiming a task whose final
  // state shows a different owner (its write was overwritten).
  let aLostClaims = 0;
  const mdOwners = new Map();
  for (const line of mdFinal.split("\n")) {
    const m = /task-(\d+).*\(owner:(\S+)\)/.exec(line);
    if (m !== null) mdOwners.set(m[1], m[2]);
  }
  for (const line of aClaims) {
    const [, task, owner] = line.split(":");
    if (mdOwners.get(task) !== owner) aLostClaims++;
  }
  const aTasksClaimed = mdOwners.size;
  const aEmptyMisses = aResults.filter(r => r.out.trim() === "empty").length;

  // --- Arm B: TaskQueue, same 16 concurrent processes ---
  const queueDir = join(dir, "queue");
  const { TaskQueue } = await import(join(root, "src/harness/foundry/swarm/durable/queue.ts"));
  const setupQueue = new TaskQueue(queueDir, "bugs");
  for (let i = 0; i < TASKS; i++) setupQueue.add(`task-${i}`, `fix ${i}`);
  const claimerB = join(dir, "claim-b.mjs");
  writeFileSync(claimerB, `
    const { TaskQueue } = await import(${JSON.stringify(join(root, "src/harness/foundry/swarm/durable/queue.ts"))});
    const [queueDir, owner] = process.argv.slice(2);
    const queue = new TaskQueue(queueDir, "bugs");
    const result = queue.claim(owner);
    if (result.claimed !== null) console.log("claimed:" + result.claimed.id.replace("task-", "") + ":" + owner);
    else console.log("miss:" + result.reason);
  `);
  const bResults = await runClaimers(claimerB, [queueDir], true);
  const bClaims = bResults.map(r => r.out.trim()).filter(l => l.startsWith("claimed:"));
  const bOwnersByTask = new Map();
  for (const line of bClaims) {
    const [, task, owner] = line.split(":");
    if (!bOwnersByTask.has(task)) bOwnersByTask.set(task, new Set());
    bOwnersByTask.get(task).add(owner);
  }
  const bDoubleClaims = [...bOwnersByTask.values()].filter(s => s.size > 1).length;
  const finalQueue = new TaskQueue(queueDir, "bugs");
  const bTasksClaimed = finalQueue.list("claimed").length + finalQueue.list("done").length;
  const bPendingAfter = finalQueue.pending().length;
  const bLockBusy = bResults.filter(r => r.out.trim() === "miss:lock-busy").length;
  const bEmptyMisses = bResults.filter(r => r.out.trim() === "miss:empty").length;

  // Claims reported but not reflected on disk = lost.
  let bLostClaims = 0;
  const diskOwners = new Map(finalQueue.list().map(t => [t.id.replace("task-", ""), t.owner ?? null]));
  for (const line of bClaims) {
    const [, task, owner] = line.split(":");
    if (diskOwners.get(task) !== owner) bLostClaims++;
  }

  // --- Restart survival ---
  const q2 = new TaskQueue(queueDir, "bugs");
  const pendingBefore = q2.pending().map(t => t.id);
  const q3 = new TaskQueue(queueDir, "bugs");
  const restartSurvived = JSON.stringify(pendingBefore) === JSON.stringify(q3.pending().map(t => t.id));

  const summary = {
    tasks: TASKS, claimers: CLAIMERS,
    markdownArm: {
      claimsReported: aClaims.length,
      tasksClaimedOnDisk: aTasksClaimed,
      doubleClaims: aDoubleClaims,
      lostClaims: aLostClaims,
      emptyMisses: aEmptyMisses,
      tasksLeftPending: TASKS - aTasksClaimed,
    },
    queueArm: {
      claimsReported: bClaims.length,
      tasksClaimedOnDisk: bTasksClaimed,
      doubleClaims: bDoubleClaims,
      lostClaims: bLostClaims,
      lockBusyMisses: bLockBusy,
      emptyMisses: bEmptyMisses,
      tasksLeftPending: bPendingAfter,
    },
    restartSurvival: restartSurvived,
  };
  const results = {
    schema: 1,
    question: "Under 16 real concurrent claimer processes contending for 8 tasks, does the TaskQueue produce zero double-claims and zero lost claims where whole-file markdown rewrites corrupt the queue?",
    arms: { A: "bugqueue.md whole-file read-modify-write", B: "TaskQueue lock + reload + append claim" },
    rows: [],
    summary,
  };
  writeFileSync(join(new URL("./", import.meta.url).pathname, "results.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
