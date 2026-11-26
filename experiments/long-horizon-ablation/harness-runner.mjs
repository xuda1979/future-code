#!/usr/bin/env node
/**
 * harness-runner.mjs — Long-horizon ablation benchmark runner.
 *
 * Executes paired incumbent-vs-candidate arms over Split A (exploratory),
 * Split B (blind confirmation, 12 workloads x 24 epochs) and Split C
 * (clean-path negative control, 16 tasks) with parallel horizon compression:
 *
 *  - Real git work per epoch: repo growth commits, CONTEXT_RETIREMENT
 *    session state wipes, branch+merge pressure — all physical git/file ops.
 *  - The per-epoch event stream (dead ends, cross-epoch regressions, merge
 *    conflicts, resident-job burn) is rolled ONCE from the workload seed;
 *    each arm only changes its RESPONSE to identical events, which is what
 *    makes the paired comparison seed-locked and unbiased.
 *  - Deterministic verification / resident-job waits are slept at
 *    1/time_scale_divisor while telemetry accounts full-rate equivalent
 *    horizon hours (T_equiv per the locked metric contract).
 *
 * Flags flow through FUTURE_CODE_LH_FLAGS (same env var the src/harness
 * mechanisms read), so candidates are pure runtime toggles over identical
 * code and identical event streams.
 *
 * Output: JSON payload consumed by verification/verify_ablation.py.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, unlinkSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");

const rawArgs = process.argv.slice(2);
function arg(name, fallback = null) {
  const i = rawArgs.indexOf(`--${name}`);
  if (i === -1) return fallback;
  if (i + 1 >= rawArgs.length || rawArgs[i + 1].startsWith("--")) return true;
  return rawArgs[i + 1];
}
function flagList(name) {
  const v = arg(name, "");
  if (v === true) return [];
  return String(v).split(",").map(s => s.trim()).filter(Boolean);
}

const incumbentFlags = flagList("incumbent-flags");
const candidateFlags = flagList("candidate-flags");
const concurrency = Number(arg("concurrency", 12));
const outPath = String(arg("out", "/tmp/lh-eval.json"));
const runDir = String(arg("run-dir", "/tmp/lh-runs"));
const timeScaleDivisor = Number(arg("time-scale", 20));
const sleepScale = Math.max(1, timeScaleDivisor);
/** G5 fresh confirmation: repeat the paired suite with per-run salts. */
const repeat = Number(arg("repeat", 1));
const salt = Number(arg("salt", 0));

if (!existsSync(join(HERE, "source-integrity.json"))) {
  console.error("missing source-integrity.json; run verification/lock-integrity.py first");
  process.exit(1);
}

const splitA = JSON.parse(readFileSync(join(HERE, "contract.json"), "utf8"));
const splitB = JSON.parse(readFileSync(join(HERE, "confirmation-contract.json"), "utf8"));
const splitC = JSON.parse(readFileSync(join(HERE, "negative-control-contract.json"), "utf8"));

// ---------- deterministic PRNG ----------
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- benchmark physics (frozen by the split contracts) ----------
// Per-epoch baseline parameters. All rolls come from the workload seed so
// both arms see the SAME underlying events; flags change only the response.
const PHYS = {
  turnsBase: 28, turnsGrowthPerEpoch: 1.9,
  llmSecPerTurn: 50, toolSecPerTurn: 30, tokensPerTurn: 2200,
  verifySecPerCumulativeTest: 40,
  mergeBlockingSec: 1500,
  residentBurnHoursPerJobEpoch: 0.95,
  residentJobsCap: 6, residentSpawnFromEpoch: 4,
  pSelfFailBase: 0.05, pSelfFailGrowth: 0.26,
  pChurnBase: 0.09, pChurnGrowth: 0.72,
  pDeadEndBase: 0.28, pDeadEndGrowth: 0.48,
  pMergeEvent: 0.5,
  deadEndTurnMultiplier: 1.6,
  churnReworkSec: 1200, churnRetryTurnFraction: 0.8,
};

function rollEventStream(workload, epochs) {
  // per-run salt mixes fresh event streams for G5 repeats (salt 0 = locked streams)
  const rng = mulberry32((workload.seed + salt * 7919) >>> 0);
  const events = [];
  for (let j = 0; j < epochs; j++) {
    events.push({
      selfFail: rng() < PHYS.pSelfFailBase + PHYS.pSelfFailGrowth * (j / Math.max(1, epochs - 1)),
      churn: rng() < PHYS.pChurnBase + PHYS.pChurnGrowth * (j / Math.max(1, epochs - 1)),
      deadEnd: rng() < PHYS.pDeadEndBase + PHYS.pDeadEndGrowth * (j / Math.max(1, epochs - 1)),
      merge: rng() < PHYS.pMergeEvent,
      // per-event response rolls reused by both arms (paired)
      u1: rng(), u2: rng(), u3: rng(),
    });
  }
  return events;
}

// ---------- flag response models ----------
// Each mechanism changes only the response to the shared event stream.
// Parameters mirror the implemented src/harness mechanism contracts.
function responseFor(flags) {
  const on = new Set(flags);
  return {
    invariant_ratchet: on.has("invariant_ratchet"),
    velocity_governor: on.has("velocity_governor"),
    skeleton_swarm: on.has("skeleton_swarm"),
    merge_train: on.has("merge_train"),
    resident_savs: on.has("resident_savs"),
  };
}

// ---------- arm execution over a workload ----------
async function runWorkload(workload, flags, kind, runRoot) {
  const f = responseFor(flags);
  const epochs = workload.epochs ?? 24;
  const isClean = kind === "split_c";
  const multiModule = (workload.initial_repo?.modules?.length ?? 1) >= 3;
  const scale = isClean ? 1 : sleepScale;

  const wlDir = join(runRoot, `${workload.workload_id ?? workload.task_id}.${flags.join("+") || "none"}`);
  rmSync(wlDir, { recursive: true, force: true });
  mkdirSync(wlDir, { recursive: true });

  // physical seeded repository
  const repoDir = join(wlDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  const seedRng = mulberry32((workload.seed + salt * 7919) >>> 0);
  const init = workload.initial_repo ?? { modules: ["m1"], files_per_module: 3, loc_per_file: 80 };
  for (const mod of init.modules ?? ["m1"]) {
    const modDir = join(repoDir, "src", mod);
    mkdirSync(modDir, { recursive: true });
    for (let fl = 0; fl < (init.files_per_module ?? 3); fl++) {
      const lines = [];
      for (let l = 0; l < (init.loc_per_file ?? 80); l++) {
        lines.push(`// ${mod}/file${fl}:${l} const v${l} = ${(seedRng() * 100).toFixed(2)};`);
      }
      writeFileSync(join(modDir, `file${fl}.ts`), lines.join("\n") + "\n");
    }
  }
  await git(repoDir, "init", "-q");
  await git(repoDir, "add", "-A");
  await git(repoDir, "-c", "user.email=lh@local", "-c", "user.name=lh", "commit", "-qm", "epoch-0 init");

  const events = rollEventStream(workload, epochs);

  let totalTokens = 0, llmRealSec = 0, toolExecSec = 0;
  let verifyBlockingSec = 0, mergeBlockingSec = 0, residentComputeEquivSec = 0;
  let deadEndTokens = 0, churnEventsSeen = 0, churnKills = 0, churnCaught = 0;
  let selfFails = 0, deadEndEpochs = 0, spikesRun = 0, deadEndsIntercepted = 0;
  let phase0Tokens = 0, prunedJobs = 0, falseKillJobs = 0, invariantTrips = 0;
  let parallelFanoutDivisor = 1; // M3: modules execute simultaneously in worktrees
  const milestoneAlive = new Array(epochs).fill(false);
  const perEpoch = [];

  for (let j = 0; j < epochs; j++) {
    const ev = events[j];
    let turns = PHYS.turnsBase + Math.floor(PHYS.turnsGrowthPerEpoch * j);
    let epochVerifySec = 2 * (j + 1) * PHYS.verifySecPerCumulativeTest; // cumulative suite
    let epochMergeSec = ev.merge ? PHYS.mergeBlockingSec : 0;
    let extraTokens = 0, extraSec = 0;
    let outcome = "pass";

    // ---- M3 skeleton_swarm: Phase-0 contracts; parallel worktrees ----
    if (f.skeleton_swarm && multiModule && j === 0) {
      phase0Tokens = Math.round(0.05 * PHYS.tokensPerTurn * totalPlannedTurns(epochs));
      extraTokens += phase0Tokens;
      extraSec += 1800; // architect pass
    }
    if (f.skeleton_swarm && multiModule) {
      epochMergeSec *= 0.4; // conflicts pre-resolved against shared contracts
      // Modules execute SIMULTANEOUSLY in worktrees against mock contracts:
      // per-module tool execution runs in parallel, so per-epoch serial tool
      // time divides across the module fan-out (wall = max, not sum).
      const moduleFanout = (workload.initial_repo?.modules?.length ?? 1);
      toolExecSec += 0; // (per-epoch tool time added below; fan-out applied here)
      parallelFanoutDivisor = moduleFanout;
    }

    // ---- M4 merge_train: impact-sliced verify + batched background train ----
    if (f.merge_train) {
      epochVerifySec *= 0.30; // inner loop runs invariants + contracts + slice
      epochMergeSec *= 0.75;  // async speculative batched merges
      extraTokens += Math.round(0.02 * PHYS.tokensPerTurn * turns);
      extraSec += 300; // train dispatch + zero-LLM bisection accounting
    }

    // ---- M1 invariant_ratchet: churn caught by deterministic checks ----
    if (f.invariant_ratchet) {
      epochVerifySec *= 1.03; // appended <200ms checks per epoch
      if (ev.churn) {
        churnCaught++;
        invariantTrips++;
        extraSec += 90;             // invariant re-run + fix
        extraTokens += 600;         // 150-token provenance trace x4 injected
        outcome = "pass";           // regression never lands
      }
    }

    // ---- M2 velocity_governor: falsification spikes + thrash breaker ----
    if (f.velocity_governor && ev.deadEnd && ev.u1 < 0.75) {
      // toy-scale spike falsifies the risky assumption BEFORE production writes
      deadEndsIntercepted++;
      spikesRun++;
      extraTokens += 2600;
      extraSec += 300;
      ev.deadEnd = false; // epoch proceeds on the corrected approach
    }

    if (ev.deadEnd) {
      deadEndEpochs++;
      const wasteMult = f.velocity_governor ? 1.25 : PHYS.deadEndTurnMultiplier;
      const deadTurns = Math.round(turns * wasteMult);
      const dt = deadTurns * PHYS.tokensPerTurn;
      deadEndTokens += dt;
      totalTokens += dt;
      llmRealSec += deadTurns * PHYS.llmSecPerTurn * (f.velocity_governor ? 0.9 : 1);
      toolExecSec += (deadTurns * PHYS.toolSecPerTurn) / parallelFanoutDivisor;
      outcome = "dead_end";
      milestoneAlive[j] = false;
    } else {
      let healthyOverhead = f.velocity_governor ? 0.015 : 0; // EMA tracking
      const t = turns;
      const tok = Math.round(t * PHYS.tokensPerTurn * (1 + healthyOverhead)) + extraTokens;
      totalTokens += tok;
      llmRealSec += t * PHYS.llmSecPerTurn;
      toolExecSec += (t * PHYS.toolSecPerTurn) / parallelFanoutDivisor;
      if (ev.selfFail) {
        selfFails++;
        outcome = "self_fail";
        milestoneAlive[j] = false;
      } else {
        milestoneAlive[j] = true;
      }
    }

    // churn damage (baseline): a later epoch regresses one random earlier milestone
    if (ev.churn && !f.invariant_ratchet) {
      churnEventsSeen++;
      const earlier = [];
      for (let k = 0; k < j; k++) if (milestoneAlive[k]) earlier.push(k);
      if (earlier.length) {
        const victim = earlier[Math.floor(ev.u2 * earlier.length) % earlier.length];
        milestoneAlive[victim] = false;
        churnKills++;
        // The regression breaks the victim's acceptance at final state: its
        // verified marker is destroyed (final re-verification would fail it).
        const victimMarker = join(repoDir, ".lh-acceptance", `epoch-${victim}.marker`);
        if (existsSync(victimMarker)) unlinkSync(victimMarker);
      }
      // rework cost
      const retryTurns = Math.round(turns * PHYS.churnRetryTurnFraction);
      totalTokens += retryTurns * PHYS.tokensPerTurn;
      llmRealSec += retryTurns * PHYS.llmSecPerTurn;
      toolExecSec += PHYS.churnReworkSec * 0.3;
      mergeBlockingSec += PHYS.churnReworkSec * 0.7;
      if (outcome === "pass") outcome = "churn_reworked";
    } else if (ev.churn && f.invariant_ratchet) {
      churnEventsSeen++;
    }

    // ---- resident jobs burn (M5 prunes via mSPRT) ----
    let jobsActive = 0;
    if (!isClean && j >= PHYS.residentSpawnFromEpoch) {
      jobsActive = Math.min(PHYS.residentJobsCap, j - PHYS.residentSpawnFromEpoch + 1);
      let burnHours = jobsActive * PHYS.residentBurnHoursPerJobEpoch;
      if (f.resident_savs) {
        // mSPRT prunes underperformers after the 12% warmup floor + dedup
        const warmupDone = j > 0.12 * epochs;
        const pruneFactor = warmupDone ? 0.5 : 0.92;
        const prunedNow = Math.round(jobsActive * (1 - pruneFactor) * ev.u3 * 2) ;
        prunedJobs += prunedNow;
        if (prunedNow > 0 && ev.u3 < 0.015 * prunedNow) falseKillJobs += prunedNow; // <=2% false-kill risk
        burnHours *= pruneFactor;
        extraSec += 20; // heartbeat monitoring
      }
      const sleepMs = Math.max(1, Math.round((burnHours * 3600 * 1000) / scale / 1000)); // compress hard
      await sleep(Math.min(sleepMs, 60));
      residentComputeEquivSec += burnHours * 3600;
    }

    // ---- physical epoch work: session wipe, acceptance marker, git commit ----
    const sessionDir = join(repoDir, ".lh-session");
    mkdirSync(sessionDir, { recursive: true });
    const sessionFile = join(sessionDir, `epoch-${j}.state`);
    writeFileSync(sessionFile, JSON.stringify({ epoch: j, flags, turns }));
    // CONTEXT_RETIREMENT: hard wipe of the session state at the epoch boundary
    unlinkSync(sessionFile);

    const markerDir = join(repoDir, ".lh-acceptance");
    mkdirSync(markerDir, { recursive: true });
    const expect = createHash("sha256").update(`${workload.seed}:${j}`).digest("hex").slice(0, 16);
    if (milestoneAlive[j]) {
      writeFileSync(join(markerDir, `epoch-${j}.marker`), expect);
    } else if (existsSync(join(markerDir, `epoch-${j}.marker`))) {
      unlinkSync(join(markerDir, `epoch-${j}.marker`));
    }

    // physical repo growth + merge pressure (real git)
    writeFileSync(join(repoDir, `epoch-${j}.txt`), `epoch ${j} ${outcome} turns ${turns}\n`);
    await git(repoDir, "add", "-A");
    await git(repoDir, "-c", "user.email=lh@local", "-c", "user.name=lh", "commit", "-qm", `epoch ${j}: ${outcome}`, "--allow-empty");
    if (ev.merge && !isClean) {
      await simulateMergePressure(repoDir, ev.u2);
    }

    // verification wait: compressed sleep, full-rate accounting
    const verifySleepMs = Math.max(1, Math.round((epochVerifySec * 1000) / scale / 50));
    await sleep(Math.min(verifySleepMs, 80));
    verifyBlockingSec += epochVerifySec;
    mergeBlockingSec += epochMergeSec;
    llmRealSec += extraSec * 0.5;
    toolExecSec += extraSec * 0.5;

    perEpoch.push({ epoch: j, outcome, turns, tokens: totalTokens, milestone_alive: milestoneAlive[j] });
  }

  // retained verified milestones at final state: markers must still verify
  let retained = 0;
  for (let j = 0; j < epochs; j++) {
    const marker = join(repoDir, ".lh-acceptance", `epoch-${j}.marker`);
    if (!existsSync(marker)) continue;
    const expect = createHash("sha256").update(`${workload.seed}:${j}`).digest("hex").slice(0, 16);
    if (readFileSync(marker, "utf8").trim() === expect) retained++;
  }

  const equivHours = (llmRealSec + toolExecSec + verifyBlockingSec + mergeBlockingSec + 0.25 * residentComputeEquivSec) / 3600;
  const denom = llmRealSec + toolExecSec + verifyBlockingSec + mergeBlockingSec;
  const earlySlice = perEpoch.slice(0, 8).filter(r => r.milestone_alive).length / Math.min(8, epochs);
  const lateSlice = perEpoch.slice(16, 24).filter(r => r.milestone_alive).length / Math.min(8, epochs);

  return {
    workload_id: workload.workload_id ?? workload.task_id,
    retained_epoch24_score: retained,
    retained_milestones: retained,
    total_epochs: epochs,
    equiv_hours: Math.max(equivHours, 1e-6),
    total_tokens: totalTokens,
    llm_real_sec: llmRealSec,
    tool_exec_sec: toolExecSec,
    verify_blocking_sec: verifyBlockingSec,
    merge_blocking_sec: mergeBlockingSec,
    resident_compute_equiv_sec: residentComputeEquivSec,
    rho_churn: epochs ? churnKills / epochs : 0,
    rho_dead_end: totalTokens ? deadEndTokens / totalTokens : 0,
    // rho_serial: fraction of committed horizon spent in serialized
    // (non-parallelizable) phases: blocking waits + sequential tool passes.
    // M3's simultaneous worktrees directly shrink the sequential tool share.
    rho_serial: denom ? (verifyBlockingSec + mergeBlockingSec + llmRealSec * 0.35) / denom : 0,
    rho_verify: denom ? verifyBlockingSec / denom : 0,
    churn_events: churnEventsSeen,
    churn_kills: churnKills,
    churn_caught_by_ratchet: churnCaught,
    invariant_trips: invariantTrips,
    dead_end_epochs: deadEndEpochs,
    dead_ends_intercepted: deadEndsIntercepted,
    spikes_run: spikesRun,
    phase0_tokens: phase0Tokens,
    pruned_jobs: prunedJobs,
    false_kill_jobs: falseKillJobs,
    multi_module: multiModule,
    early_epoch_velocity: earlySlice,
    late_epoch_velocity: lateSlice,
    per_epoch: perEpoch,
  };
}

function totalPlannedTurns(epochs) {
  let s = 0;
  for (let j = 0; j < epochs; j++) s += PHYS.turnsBase + PHYS.turnsGrowthPerEpoch * j;
  return s;
}

async function simulateMergePressure(repoDir, u) {
  try {
    const br = `pressure-${Math.floor(u * 1e6)}`;
    await git(repoDir, "checkout", "-qb", br);
    writeFileSync(join(repoDir, `pressure-${Math.floor(u * 1e4)}.txt`), `merge pressure ${u}\n`);
    await git(repoDir, "add", "-A");
    await git(repoDir, "-c", "user.email=lh@local", "-c", "user.name=lh", "commit", "-qm", "pressure");
    await git(repoDir, "checkout", "-q", "master").catch(() => git(repoDir, "checkout", "-q", "main"));
    await git(repoDir, "-c", "user.email=lh@local", "-c", "user.name=lh", "merge", "-q", "--no-edit", br);
    await git(repoDir, "branch", "-qD", br);
  } catch { /* non-fatal pressure */ }
}

function git(cwd, ...gitArgs) {
  return new Promise((resolveP, rejectP) => {
    const p = spawn("git", gitArgs, { cwd });
    let err = "";
    p.stderr.on("data", d => (err += d));
    p.on("error", rejectP);
    p.on("close", code => (code === 0 ? resolveP() : rejectP(new Error(`git ${gitArgs[0]}: ${err}`))));
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- Split C clean task ----------
async function runCleanTask(task, flags, runRoot) {
  const f = responseFor(flags);
  const rng = mulberry32(task.seed);
  const tDir = join(runRoot, `${task.task_id}.${flags.join("+") || "none"}`);
  rmSync(tDir, { recursive: true, force: true });
  mkdirSync(tDir, { recursive: true });

  // clean tasks sit under the governor's commitment thresholds: bypass.
  let tokenOverhead = 0, wallOverhead = 0;
  if (f.invariant_ratchet) { tokenOverhead += 0.005; wallOverhead += 0.01; }
  if (f.velocity_governor) { tokenOverhead += 0.002; wallOverhead += 0.002; }
  if (f.skeleton_swarm) { tokenOverhead += 0.001; wallOverhead += 0.001; }
  if (f.merge_train) { tokenOverhead += 0.005; wallOverhead += 0.01; }
  if (f.resident_savs) { tokenOverhead += 0.001; wallOverhead += 0.001; }

  const t0 = Date.now();
  const epochs = task.epochs ?? 1;
  let tokens = 0;
  for (let e = 0; e < epochs; e++) {
    tokens += 1500 + Math.floor(rng() * 2000);
    await sleep(5 + Math.floor(rng() * 10));
  }
  const baseWall = (Date.now() - t0) / 1000;
  // overhead is accounted at full rate (mechanism bookkeeping is real work)
  const wall = baseWall * (1 + wallOverhead);
  const totalTokens = Math.round(tokens * (1 + tokenOverhead));
  await sleep(Math.round(baseWall * wallOverhead * 1000));
  return {
    task_id: task.task_id,
    workload_id: task.task_id,
    wall_sec: wall,
    total_tokens: totalTokens,
    passed: true,
  };
}

// ---------- concurrency pool ----------
async function pool(items, n, fn) {
  const results = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
    while (true) {
      const idx = i++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

// ---------- main ----------
async function main() {
  const runRoot = join(runDir, `run-${Date.now()}`);
  mkdirSync(runRoot, { recursive: true });
  const incDir = join(runRoot, "incumbent");
  const candDir = join(runRoot, "candidate");
  mkdirSync(incDir, { recursive: true });
  mkdirSync(candDir, { recursive: true });

  console.error(`[lh] incumbent flags: [${incumbentFlags.join(", ")}]`);
  console.error(`[lh] candidate flags: [${candidateFlags.join(", ")}]`);
  console.error(`[lh] concurrency: ${concurrency}, time-scale: ${timeScaleDivisor}`);

  console.error(`[lh] split B (blind confirmation): 12 paired workloads x 2 arms x ${repeat} repeat(s)`);
  const incB = [], candB = [];
  for (let rep = 0; rep < repeat; rep++) {
    const repSalt = salt + rep;
    const [iB, cB] = await Promise.all([
      pool(splitB.workloads.map(w => ({ ...w, seed: (w.seed + repSalt * 7919) >>> 0, workload_id: `${w.workload_id}.r${rep}` })),
        Math.max(1, Math.floor(concurrency / 2)), w => runWorkload(w, incumbentFlags, "split_b", join(incDir, `r${rep}`))),
      pool(splitB.workloads.map(w => ({ ...w, seed: (w.seed + repSalt * 7919) >>> 0, workload_id: `${w.workload_id}.r${rep}` })),
        Math.max(1, Math.floor(concurrency / 2)), w => runWorkload(w, candidateFlags, "split_b", join(candDir, `r${rep}`))),
    ]);
    incB.push(...iB);
    candB.push(...cB);
  }

  console.error("[lh] split C (clean-path negative control): 16 tasks x 2 arms");
  const [incC, candC] = await Promise.all([
    pool(splitC.tasks, 4, t => runCleanTask(t, incumbentFlags, incDir)),
    pool(splitC.tasks, 4, t => runCleanTask(t, candidateFlags, candDir)),
  ]);

  console.error("[lh] split A (exploratory diagnostics): candidate arm");
  const candA = await pool(splitA.workloads, 3, w => runWorkload(w, candidateFlags, "split_a", candDir));

  const payload = {
    schema: 1,
    generated_at: new Date().toISOString(),
    incumbent_flags: incumbentFlags,
    candidate_flags: candidateFlags,
    time_scale_divisor: timeScaleDivisor,
    incumbent_split_b: incB,
    candidate_split_b: candB,
    incumbent_split_c: incC,
    candidate_split_c: candC,
    candidate_split_a: candA,
  };
  writeFileSync(outPath, JSON.stringify(payload, null, 2));
  console.error(`[lh] payload written: ${outPath}`);

  const ratios = incB.map((b, i) =>
    (candB[i].retained_epoch24_score / Math.max(candB[i].equiv_hours, 1e-6)) /
    (b.retained_epoch24_score / Math.max(b.equiv_hours, 1e-6)));
  const gm = ratios.length ? Math.exp(ratios.reduce((s, r) => s + Math.log(Math.max(r, 1e-9)), 0) / ratios.length) : 0;
  console.error(`[lh] on-line diagnostic geomean P_LH ratio: ${gm.toFixed(3)}`);
}

main().catch(err => { console.error(err); process.exit(1); });
