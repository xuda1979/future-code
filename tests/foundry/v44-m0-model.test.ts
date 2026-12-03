/**
 * M0 exit gate (v4.4 §2, §3.1, §9): span coverage on replay fixtures,
 * exposed/avoidable share accounting, and the companion model parity + CLI.
 *
 * Also runs the Python model self-check so the Tailwind of definitions in
 * calibration.ts and future_code_v4_4_model.py cannot drift.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import {
  unionLength, exposedAndAvoidable, modelledSpeedup, turnBucket, calibrationKeyV44,
} from "../../src/harness/foundry/swarm/v44/attempts.ts";
import {
  redirectThreshold, redirectNet, pairedBenefit, routeExcluded, deadlineBandGate, MIN_PILOT_PAIRS,
} from "../../src/harness/foundry/swarm/v44/calibration.ts";

const repo = fileURLToPath(new URL("../..", import.meta.url));

test("overlapping spans are charged once (union, not sum)", () => {
  assert.equal(unionLength([{ startMs: 0, endMs: 10 }, { startMs: 5, endMs: 15 }]), 15);
  assert.equal(unionLength([{ startMs: 0, endMs: 5 }, { startMs: 5, endMs: 10 }]), 10);
  assert.equal(unionLength([]), 0);
});

test("exposed share f=E/T0 and avoidable share d=A/E; A is clipped to E", () => {
  const t0 = 1000;
  // Two exposed spans overlap once: [0,400) and [300,600) -> 600 exposed.
  const exposed = [{ startMs: 0, endMs: 400 }, { startMs: 300, endMs: 600 }];
  // Avoidable spans extend beyond exposed; clipping must keep A <= E.
  const avoidable = [{ startMs: 100, endMs: 200 }, { startMs: 550, endMs: 900 }];
  const r = exposedAndAvoidable(t0, exposed, avoidable);
  assert.equal(r.eMs, 600);
  assert.equal(r.aMs, 150); // [100,200) + [550,600)
  assert.equal(r.f, 0.6);
  assert.equal(r.d, 0.25);
});

test("modelled speedup matches the spec's 168h table", () => {
  assert.ok(Math.abs(modelledSpeedup(0.6, 0.9, 0.8, 0.02) - 1.70) < 0.01);
  assert.ok(Math.abs(modelledSpeedup(0.2, 0.9, 0.8, 0.02) - 1.14) < 0.01);
  assert.ok(Math.abs(modelledSpeedup(0.9, 0.9, 0.8, 0.02) - 2.69) < 0.01);
  // f=60%, d=50% -> 1.28x.
  assert.ok(Math.abs(modelledSpeedup(0.6, 0.5, 0.8, 0.02) - 1.28) < 0.01);
});

test("calibration key buckets unproductive turns and joins error family", () => {
  assert.equal(turnBucket(0), "0");
  assert.equal(turnBucket(3), "3-4");
  assert.equal(turnBucket(9), "5+");
  assert.equal(calibrationKeyV44({ adapterId: "a", checkKind: "test", unproductiveTurnBucket: "5+", lastErrorFamily: "build" }),
    "a|test|5+|build");
});

test("redirect threshold with B=20 F=6 g=1 is 26.9%; net saving positive only above it", () => {
  const pStar = redirectThreshold(6, 1, 20);
  assert.ok(Math.abs(pStar - 0.269) < 0.001);
  assert.ok(Math.abs(redirectThreshold(60, 1, 20) - 0.7625) < 0.001); // F=60 -> 76.25%
  assert.ok(redirectNet(pStar + 0.05, 20, 6, 1) > 0);
  assert.ok(redirectNet(pStar - 0.05, 20, 6, 1) < 0);
});

test("pilot gate: conservative lower bound route pruning only at n>=15", () => {
  const small = Array.from({ length: MIN_PILOT_PAIRS - 1 }, () => ({ baselineMinutes: 100, candidateMinutes: 80 }));
  assert.equal(pairedBenefit(small).eligible, false);
  const big = Array.from({ length: MIN_PILOT_PAIRS }, () => ({ baselineMinutes: 100, candidateMinutes: 80 }));
  assert.equal(pairedBenefit(big).eligible, true);
  // Noisy cohort can have positive mean but a non-positive lower bound.
  const noisy = Array.from({ length: 15 }, (_, i) => ({ baselineMinutes: 100, candidateMinutes: i % 2 ? 40 : 160 }));
  assert.equal(pairedBenefit(noisy).eligible, false);
});

test("§3.2 yield ceiling excludes the slower GLM-5.3 route", () => {
  // baseline 2/3 at 110.53s vs 196.77s candidate: baseline yield ceiling met.
  assert.equal(routeExcluded(2 / 3, 110.53, 196.77), true);
});

test("§11.1 band gate pairs throughput with milestone non-inferiority", () => {
  const ok = deadlineBandGate({ band: "5-10", logSpeedRatios: Array(20).fill(Math.log(1.2)),
    milestoneAccept: { candidate: 5, baseline: 4 } });
  assert.equal(ok.pass, true);
  // Same speed but a milestone-acceptance regression must fail the band.
  const regressed = deadlineBandGate({ band: "5-10", logSpeedRatios: Array(20).fill(Math.log(1.2)),
    milestoneAccept: { candidate: 3, baseline: 5 } });
  assert.equal(regressed.milestoneNonInferior, false);
  assert.equal(regressed.pass, false);
});

test("companion future_code_v4_4_model.py runs (3.10+) and self-checks", () => {
  const py = process.env.PYTHON ?? "python3";
  const script = join(repo, "src/harness/foundry/swarm/v44/future_code_v4_4_model.py");
  const r = spawnSync(py, [script], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /speedup=1\.70x/);
});

test("companion model scores a frozen cohort from --calibration-data", () => {
  const py = process.env.PYTHON ?? "python3";
  const script = join(repo, "src/harness/foundry/swarm/v44/future_code_v4_4_model.py");
  const data = join(repo, "tests/foundry/v44-calibration-fixture.json");
  const r = spawnSync(py, [script, "--calibration-data", data], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.redirect.eligible, true);
  assert.equal(parsed.route.excluded, true);
  assert.equal(parsed.bands[0].pass, true);
});
