#!/usr/bin/env node
/**
 * harness-runner.mjs — paired A/B for the long-project drift guard.
 *
 * Both arms replay the SAME seeded tool-call trace through the real
 * DriftGuard state machine. Baseline = flags empty (guard never constructed).
 * Treatment = drift_guard (hard), so the guard's decision is what changes.
 *
 * The runner measures, per scenario:
 *   - drift_actions:   how many groups the host interrupted in the treatment
 *   - groups_to_evidence: groups executed before the first evidence action
 *   - false_blocks:    triggers fired on the legitimate-work scenario
 *
 * It is deterministic and offline: no model, no network, no filesystem writes
 * beyond the JSON output. Emitted JSON is consumed by verify_drift.py.
 */
import { DriftGuard, DEFAULT_DRIFT_CONFIG } from "../../src/harness/long-project/driftGuard.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const contract = JSON.parse(readFileSync(join(HERE, "contract.json"), "utf8"));
const outPath = process.argv.includes("--out")
  ? process.argv[process.argv.indexOf("--out") + 1]
  : "/tmp/long-project-drift.json";

const D = (c) => c.repeat(64).slice(0, 64);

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

/** Translate a scenario step into a DriftGuard observation. The trace is the
 *  same in both arms; only the guard's presence differs. */
function observationFor(step, patchCounter, scopes) {
  const [kind, target, value] = step;
  if (kind === "write_file") return { kind: "mutate", activeMs: 1000, patchHash: D(String(++patchCounter)) };
  if (kind === "run_check") {
    const pass = String(value) === "42";
    return { kind: "verify", activeMs: 500, checkPassed: pass, evidenceRelevant: true,
      ...(pass ? {} : { failureSignature: "behavior:expected 42", coneDigests: { "*": D(String(patchCounter)) } }) };
  }
  if (kind === "read_file") {
    const span = `read:${target}`;
    return { kind: "read", activeMs: 1000, spanKey: span,
      evidenceRelevant: scopes.some(s => target === s || target.startsWith(s + "/")) };
  }
  return { kind: "other", activeMs: 100 };
}

/**
 * Replay one trace under one arm.
 *
 * Baseline: every group runs. Treatment: when the guard interrupts, the host
 * stops executing the remaining *drift* groups (mutations / repeated reads /
 * repeated failures) until the trace's next evidence-relevant group (a check or
 * job submit). This models the real interrupt: the worker is told to produce
 * evidence, so the intervening polish groups never execute. Every group that
 * WOULD have run is still counted in `would_be_groups`, so the two arms are
 * compared on the same trace.
 */
function runScenario(scenario, treatment, seed) {
  const rand = mulberry32(seed);
  const guard = treatment ? new DriftGuard() : null;
  let patchCounter = 0;
  let groupsToEvidence = null;
  let driftActions = 0;
  let interrupts = 0;
  let executedGroups = 0;
  let skippedGroups = 0;
  let interrupted = false;
  const scopes = ["src"];

  for (const [index, step] of scenario.trace.entries()) {
    const jitter = Math.floor(rand() * 200);
    const observation = observationFor(step, patchCounter, scopes);
    observation.activeMs += jitter;
    if (observation.kind === "mutate") patchCounter++;

    // A pending interrupt suppresses only non-evidence groups.
    if (interrupted && !observation.evidenceRelevant) {
      skippedGroups++;
      continue;
    }
    if (observation.evidenceRelevant) interrupted = false;
    executedGroups++;
    if (observation.evidenceRelevant && groupsToEvidence === null) groupsToEvidence = executedGroups;

    if (!guard) continue;
    const signals = guard.observe(observation, "hard");
    if (signals.length) {
      driftActions++;
      interrupts += signals.length;
      interrupted = true;
    }
  }
  const fixed = scenario.trace.some(s => s[0] === "write_file" && String(s[2]) === "42") ||
    (scenario.trace.at(-1)[0] === "run_check" && String(scenario.trace.at(-1)[2]) === "42");
  return {
    id: scenario.id,
    would_be_groups: scenario.trace.length,
    executed_groups: executedGroups,
    skipped_groups: skippedGroups,
    groups_to_evidence: groupsToEvidence,
    drift_actions: driftActions,
    signaled_triggers: interrupts,
    completed: fixed,
  };
}

const results = [];
for (const scenario of contract.scenarios) {
  for (let r = 0; r < contract.repeats; r++) {
    const seed = contract.seed + r * 97;
    results.push({ scenario: scenario.id, repeat: r, arm: "baseline", ...runScenario(scenario, false, seed) });
    results.push({ scenario: scenario.id, repeat: r, arm: "treatment", ...runScenario(scenario, true, seed) });
  }
}
const legitimate = [];
for (const scenario of contract.legitimate_work) {
  for (let r = 0; r < contract.repeats; r++) {
    const seed = contract.seed + r * 97;
    legitimate.push({ scenario: scenario.id, repeat: r, arm: "baseline", ...runScenario(scenario, false, seed) });
    legitimate.push({ scenario: scenario.id, repeat: r, arm: "treatment", ...runScenario(scenario, true, seed) });
  }
}

const payload = { schema: 1, experiment: contract.experiment, kind: "LONG_PROJECT_DRIFT_PAIRED",
  generatedAt: new Date().toISOString(), repeats: contract.repeats,
  baseline_flags: contract.baseline_flags, treatment_flags: contract.treatment_flags,
  results, legitimate, thresholds: { maxUnverifiedMutations: DEFAULT_DRIFT_CONFIG.maxUnverifiedMutations,
    readLoopLimit: DEFAULT_DRIFT_CONFIG.readLoopLimit, evidenceDeadlineMs: DEFAULT_DRIFT_CONFIG.evidenceDeadlineMs } };
writeFileSync(outPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
console.log(outPath);
