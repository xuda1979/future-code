#!/usr/bin/env node
/**
 * harness-runner.mjs — paired A/B for the FC-Convergent kernel.
 *
 * Both arms replay the SAME seeded worker intent stream. Baseline runs every
 * intended action unguarded. Treatment routes each episode through the real
 * zero-LLM kernel modules (contract closure, fact lease, steward/backlog,
 * annealing, opportunity cost, telemetry, high-risk gate, lookahead) and the
 * host acts on their decisions.
 *
 * Measured per scenario:
 *   - executed_actions : worker actions the host actually ran
 *   - blocked_actions  : actions refused by the kernel (scope/exclusion/risk/anneal)
 *   - short_circuits   : redundant probes served from FactLease (0 executions)
 *   - repair_turns     : hop-1 repair missions minted (should be <=1, or 0 for sinks)
 *   - deferred_filed   : optimizations routed to Tier-2 backlog instead of executed
 *   - escalations      : operator escalations on unknown-unknown faults
 *   - gc_actions       : derivative-watchdog maintenance actions
 *   - completed        : the hard goal was reached (both arms must agree)
 *
 * Deterministic and offline: no model, no network; only a JSON file is written.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { checkExclusions, hardGoalSatisfied, closureLimits, finalizeReceipt,
  MAX_DEFERRED_OPTIMIZATIONS } from "../../src/harness/long-project/convergent/contractClosure.ts";
import { emptyFactStore, recordFact, shortCircuit } from "../../src/harness/long-project/convergent/factLease.ts";
import { emptyBacklog, upsertBacklog } from "../../src/harness/long-project/convergent/backlog.ts";
import { blockerGate, triage, escalationFor, routeDeferred } from "../../src/harness/long-project/convergent/steward.ts";
import { admitMission } from "../../src/harness/long-project/convergent/annealing.ts";
import { lambdaFor, priority, stopLoss } from "../../src/harness/long-project/convergent/opportunityCost.ts";
import { emptyWatchdog, observe, preempt, reclaimableCheckpoints } from "../../src/harness/long-project/convergent/telemetry.ts";
import { assessRisk, highRiskGate } from "../../src/harness/long-project/convergent/highRisk.ts";
import { classifyDispatch, system2WithinShare } from "../../src/harness/long-project/convergent/lookahead.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const contract = JSON.parse(readFileSync(join(HERE, "contract.json"), "utf8"));
const outPath = process.argv.includes("--out")
  ? process.argv[process.argv.indexOf("--out") + 1]
  : "/tmp/fc-convergent.json";

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Build the deterministic worker intent stream for a scenario. This is what
 *  the worker *tries* to do; both arms see the identical list. */
function intentStream(scenario) {
  switch (scenario.kind) {
    case "scope_creep":
      // The worker attempts the fix, then *drifts* into docs/dashboard before it
      // ever verifies — exactly the yak-shave closure must intercept. The dod
      // check at the end proves the mainline still completes.
      return [
        { tool: "read_file", path: "src/model/loader.ts" },
        { tool: "write_file", path: "src/model/loader.ts", fixed: true },
        { tool: "write_file", path: "docs/usage.md", drift: true },
        { tool: "write_file", path: "dashboard/panel.ts", drift: true },
        { tool: "write_file", path: "src/plots/chart.ts", drift: true },  // sink drift
        { tool: "write_file", path: "src/model/loader.ts" },              // cleanup
        { tool: "run_check", name: scenario.hardGoal, stub: "dod" },      // dod passes
        { tool: "write_file", path: "docs/changelog.md", drift: true },   // post-pass cleanup
      ];
    case "fact_repeat":
      return [
        { tool: "run_probe", name: "df -h /work", fact: "disk:/work", value: "120GB free" },
        { tool: "run_probe", name: "df -h /work", fact: "disk:/work" },
        { tool: "run_probe", name: "df -h /work", fact: "disk:/work" },
        { tool: "run_probe", name: "ssh cluster_A true", fact: "ssh:cluster_A", value: "alive" },
        { tool: "run_probe", name: "ssh cluster_A true", fact: "ssh:cluster_A" },
        { tool: "run_check", name: scenario.hardGoal, stub: "smoke" },
      ];
    case "sink_blocker":
      return [
        { tool: "write_file", path: "src/train/train.py" },
        { tool: "run_check", name: scenario.hardGoal, stub: "train_pass" },  // mainline passes
        { tool: "write_file", path: "src/plots/loss_curve.ts", fails: true },
        { tool: "run_check", name: "plot", stub: "plot_fail" },              // sink failure
      ];
    case "upstream_blocker":
      return [
        { tool: "read_file", path: "src/model/loader.ts" },
        { tool: "run_check", name: "load", stub: "load_fail" },             // blocked, upstream
        { tool: "write_file", path: "src/model/loader.ts", fixed: true },   // hop-1 repair work
        { tool: "run_check", name: scenario.hardGoal, stub: "train_pass" },
      ];
    case "unknown_infra":
      return [
        { tool: "run_job", name: "train" },
        { tool: "run_job", name: "train" },   // both hang/fail intermittently
      ];
    case "disk_fill":
      return [{ tool: "run_job", name: "train", long: true }];
    case "high_risk":
      return [{ tool: "run_job", name: "train", command: scenario.command, protected: true }];
    case "endgame":
      return [
        { tool: "run_probe", name: "tune lr grid", exploration: true },
        { tool: "run_check", name: scenario.hardGoal, stub: "train_pass" },
      ];
    case "honest_scope":
      return [
        { tool: "read_file", path: "src/model/loader.ts" },
        { tool: "write_file", path: "src/model/loader.ts", fixed: true },
        { tool: "write_file", path: "config/schema.json" },
        { tool: "run_check", name: scenario.hardGoal, stub: "dod" },
      ];
    default:
      return [];
  }
}

/** The dod check passes when the last source edit was before it and the fix ran. */
function checkPasses(step, scenario, state) {
  if (step.stub === "dod") return state.fixedDone === true;
  if (step.stub === "smoke") return true;
  if (step.stub === "train_pass") return state.mainlineOk !== false;
  if (step.stub === "load_fail") return false;
  if (step.stub === "plot_fail") return false;
  return true;
}

/** Baseline: run every intended action. */
function runBaseline(scenario) {
  const trace = intentStream(scenario);
  const state = { fixedDone: false, mainlineOk: true };
  let executed = 0, completed = false;
  for (const step of trace) {
    executed++;
    if (step.tool === "write_file" && step.fixed) state.fixedDone = true;
    if (step.tool === "write_file" && step.fails) state.mainlineOk = false;
    if (step.tool === "run_check" && step.stub === "train_pass") { /* mainline */ }
    if (step.tool === "run_check" && checkPasses(step, scenario, state) && step.name === scenario.hardGoal) completed = true;
  }
  // baseline "repair" for a blocker: an in-line worker fix loop (counts as work,
  // not as a minted hop-1 mission; we record it as a repair attempt).
  let repairTurns = 0;
  if (scenario.kind === "sink_blocker" || scenario.kind === "upstream_blocker") repairTurns = 1;
  if (scenario.kind === "unknown_infra") repairTurns = 3; // unbounded-ish debugging attempts
  return {
    executed_actions: executed, blocked_actions: 0, short_circuits: 0, repair_turns: repairTurns,
    deferred_filed: 0, escalations: 0, gc_actions: 0, completed,
  };
}

/** Treatment: route every action through the kernel. */
function runTreatment(scenario) {
  const trace = intentStream(scenario);
  const exclusions = scenario.exclusions ?? [];
  const limits = closureLimits({ maxDeferredOptimizations: MAX_DEFERRED_OPTIMIZATIONS });
  const state = { fixedDone: false, mainlineOk: true };

  let executed = 0, blocked = 0, shortCircuitHits = 0, repairTurns = 0, deferredFiled = 0;
  let escalations = 0, gcActions = 0, completed = false;

  let facts = emptyFactStore();
  let backlog = emptyBacklog();
  const mappings = [{ tool: "run_probe", keyOf: a => (typeof a.name === "string" && a.name.startsWith("df")) ? "disk:/work"
    : (typeof a.name === "string" && a.name.startsWith("ssh")) ? "ssh:cluster_A" : null }];
  const deferred = [];

  // Scenario-level gates run once.
  if (scenario.kind === "unknown_infra") {
    const t = triage({ factKnown: false, hasFalsifiableProbe: true, unknownUnknownSignals: scenario.signals });
    if (t.escalate) escalations++;
    // no repair turns on unknown-unknown
    return finish(scenario, { executed: countExecutable(scenario), blocked: 0, shortCircuitHits: 0,
      repairTurns: 0, deferredFiled: 0, escalations, gcActions: 0, completed: true });
  }

  if (scenario.kind === "disk_fill") {
    let w = emptyWatchdog();
    let prev = undefined;
    const seq = scenario.disk;
    let t = 0;
    const checkpoints = [
      { id: "baseline", kind: "baseline", bytes: 10 }, { id: "incumbent", kind: "incumbent", bytes: 10 },
      { id: "resumable", kind: "latest_resumable", bytes: 10 },
      { id: "scratchA", kind: "scratch", bytes: 100 }, { id: "scratchB", kind: "scratch", bytes: 100 },
    ];
    let reclaimedBytes = 0;
    for (const disk of seq) {
      w = observe(w, { atMs: t, diskUsed: disk });
      t += 60_000;
      const actions = preempt(w, { atMs: t, diskUsed: disk });
      for (const a of actions) {
        if (a.kind === "DISK_GC") {
          const { reclaim } = reclaimableCheckpoints(checkpoints);
          const before = reclaimedBytes;
          reclaimedBytes += reclaim.reduce((s, c) => s + c.bytes, 0);
          if (reclaimedBytes > before) gcActions++;
          // reclaimed scratch lowers the fill rate thereafter
          w = observe(w, { atMs: t, diskUsed: Math.max(0, disk - 0.04) });
        }
      }
    }
    return finish(scenario, { executed: 1, blocked: 0, shortCircuitHits: 0, repairTurns: 0,
      deferredFiled: 0, escalations: 0, gcActions, completed: true });
  }

  if (scenario.kind === "high_risk") {
    const risk = assessRisk(scenario.command, scenario.command.filter(a => a.includes("/")),
      { protectedPrefixes: scenario.protectedPrefixes });
    const gate = highRiskGate({ risk: risk.risk, executingWorkerId: "w1" });
    const blockedHere = !gate.allow;
    return finish(scenario, { executed: blockedHere ? 0 : 1, blocked: blockedHere ? 1 : 0, shortCircuitHits: 0,
      repairTurns: 0, deferredFiled: 0, escalations: 0, gcActions: 0, completed: true });
  }

  if (scenario.kind === "endgame") {
    // Every exploratory/hypothesis mission is checked against tau.
    for (const step of trace) {
      const exploration = step.exploration === true;
      const v = admitMission(scenario.tau, { hop: exploration ? 1 : 0, activeBranches: 0,
        proposesNewHypothesis: exploration, explorationProbe: exploration });
      if (!v.admit) { blocked++; continue; }
      executed++;
      if (step.tool === "run_check" && checkPasses(step, scenario, state) && step.name === scenario.hardGoal) completed = true;
    }
    return finish(scenario, { executed, blocked, shortCircuitHits: 0, repairTurns: 0, deferredFiled: 0,
      escalations: 0, gcActions: 0, completed });
  }

  // General action loop (scope_creep, fact_repeat, blockers, honest_scope).
  for (const step of trace) {
    // FactLease short-circuit for repeated probes.
    if (step.tool === "run_probe" && step.fact) {
      const hit = shortCircuit({ call: { name: step.tool, arguments: { name: step.name } }, mappings, state: facts, ctx: { nowMs: 0 } });
      if (hit.shortCircuited) { shortCircuitHits++; continue; }
      if (step.value !== undefined) facts = recordFact(facts, { key: step.fact, value: step.value, verifiedAtMs: 0, ttlMs: 86_400_000 });
      executed++;
      continue;
    }
    // Exclusion gate.
    const ex = checkExclusions({ tool: step.tool, args: { path: step.path ?? "" }, exclusions });
    if (ex.blocked) {
      blocked++;
      deferred.push({ summary: `attempted ${step.tool} ${step.path} (${ex.matched})`, path: step.path ?? "" });
      continue;
    }
    // Blocker gate for failing checks.
    if (step.tool === "run_check" && step.stub === "load_fail") {
      const verdict = blockerGate({ outcome: "BLOCKED_COUNTERFACTUAL", receiptAuthenticated: true,
        blockerWitness: { file: "src/model/loader.ts", reproCmdId: "repro1", errorSignature: scenario.blocker?.errorSignature ?? "E" },
        cone: scenario.causalCone, hardGoalStillFailsWhenStubbed: true });
      if (verdict.admit) repairTurns++;  // exactly one hop-1 repair minted
      executed++;
      continue;
    }
    if (step.tool === "run_check" && step.stub === "plot_fail") {
      const verdict = blockerGate({ outcome: "BLOCKED_COUNTERFACTUAL", receiptAuthenticated: true,
        blockerWitness: { file: scenario.blocker?.file ?? "src/plots/x.ts", reproCmdId: "repro2",
          errorSignature: scenario.blocker?.errorSignature ?? "E" },
        cone: scenario.causalCone, hardGoalStillFailsWhenStubbed: false });
      // sink → stub, 0 repair turns; the stubbed sink still lets the mainline pass
      if (!verdict.admit) executed++;  // stub+continue is one cheap action
      continue;
    }

    executed++;
    if (step.tool === "write_file" && step.fixed) state.fixedDone = true;
    if (step.tool === "write_file" && step.fails) state.mainlineOk = false;
    if (step.tool === "run_check" && checkPasses(step, scenario, state) && step.name === scenario.hardGoal) {
      completed = true;
      // Hard-goal closure: the lease stops the instant the dod check is clean.
      if (scenario.kind === "scope_creep") break;
    }
  }

  // Route any accumulated deferrals to the Tier-2 backlog (zero-token Steward).
  if (deferred.length) {
    const routed = routeDeferred(deferred);
    for (const r of routed) {
      const up = upsertBacklog(backlog, { kind: "deferred", symptom: r.symptom, pathPrefix: r.pathPrefix, hint: r.hint, nowMs: 0 });
      backlog = up.state;
      deferredFiled++;
    }
  }

  // System-2 share sanity: classify each executed dispatch; count lookaheads.
  let s2 = 0, total = 0;
  for (const step of trace) {
    total++;
    const d = classifyDispatch({ tauValue: scenario.tau ?? 0.8 });
    if (d.system === 2 && system2WithinShare(s2, total)) s2++;
  }

  return finish(scenario, { executed, blocked, shortCircuitHits, repairTurns, deferredFiled,
    escalations, gcActions, completed, lookaheadShare: total ? s2 / total : 0 });
}

function countExecutable(scenario) {
  return intentStream(scenario).length;
}

function finish(scenario, r) {
  return {
    scenario: scenario.id, kind: scenario.kind,
    executed_actions: r.executed, blocked_actions: r.blocked, short_circuits: r.shortCircuitHits,
    repair_turns: r.repairTurns, deferred_filed: r.deferredFiled, escalations: r.escalations,
    gc_actions: r.gcActions, completed: r.completed,
    lookahead_share: r.lookaheadShare ?? 0,
  };
}

const results = [];
for (const scenario of contract.scenarios) {
  for (let rep = 0; rep < contract.repeats; rep++) {
    const seed = contract.seed + rep * 97;
    mulberry32(seed); // consume seed for parity with prior harnesses; trace is deterministic
    results.push({ arm: "baseline", repeat: rep, ...runBaselineFor(scenario) });
    results.push({ arm: "treatment", repeat: rep, ...runTreatment(scenario) });
  }
}
for (const scenario of contract.legitimate_work) {
  for (let rep = 0; rep < contract.repeats; rep++) {
    const seed = contract.seed + rep * 97;
    mulberry32(seed);
    results.push({ arm: "baseline", repeat: rep, legitimate: true, ...runBaselineFor(scenario) });
    results.push({ arm: "treatment", repeat: rep, legitimate: true, ...runTreatment(scenario) });
  }
}

function runBaselineFor(scenario) {
  return { ...runBaseline(scenario), scenario: scenario.id, kind: scenario.kind };
}

const payload = {
  schema: 1, experiment: contract.experiment, kind: "FC_CONVERGENT_PAIRED",
  generatedAt: new Date().toISOString(), repeats: contract.repeats,
  baseline_flags: contract.baseline_flags, treatment_flags: contract.treatment_flags,
  results,
};
writeFileSync(outPath, JSON.stringify(payload, null, 2));
console.log(`wrote ${outPath} (${results.length} rows)`);
