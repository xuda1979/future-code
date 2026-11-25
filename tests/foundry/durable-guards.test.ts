import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  WorkspaceGuards,
  classifyFailure,
  guardsEnabled,
  backoffDelayMs,
  GUARDS_ENV,
  GUARD_KIND,
  DEFAULT_BACKOFF,
  DEFAULT_CHECK_BUDGET_MS,
  FALSE_ALARM_LIMIT,
  MIN_ALARM_SAMPLES,
  type CheckCandidate,
  type FailureObservation,
  type InstallInput,
} from "../../src/harness/foundry/swarm/durable/guards.ts";
import { digest } from "../../src/harness/foundry/kernel.ts";

const T0 = Date.parse("2026-11-24T10:00:00.000Z");
const at = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();
const D = (label: string) => digest({ label });

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "guards-"));
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function failure(over: Partial<FailureObservation> = {}): FailureObservation {
  return { signature: "check:build fails on empty recipe", repeatable: true, ...over };
}

function candidate(over: Partial<CheckCandidate> = {}): CheckCandidate {
  return {
    id: "unit-recipe", command: ["node", "check.mjs"], runtimeMs: 250,
    failsBefore: true, passesAfter: true, position: "workspace", ...over,
  };
}

function installInput(over: Partial<InstallInput> = {}): InstallInput {
  return {
    failure: failure(),
    reproducer: { steps: ["run check.mjs", "observe failure"] },
    candidates: [candidate()],
    scopeGlobs: ["src/**/*.ts"],
    rootCause: "empty recipe produced an unvalidated task",
    invariantRule: "every recipe carries at least one task",
    now: at(0),
    ...over,
  };
}

test("guards are off unless the env flag is exactly 1", () => {
  assert.equal(GUARDS_ENV, "FUTURE_CODE_WORKSPACE_GUARDS");
  assert.equal(guardsEnabled({}), false);
  assert.equal(guardsEnabled({ [GUARDS_ENV]: "true" }), false);
  assert.equal(guardsEnabled({ [GUARDS_ENV]: "yes" }), false);
  assert.equal(guardsEnabled({ [GUARDS_ENV]: "1" }), true);
});

test("classifyFailure maps the three recurring shapes and rejects a one-off", () => {
  assert.equal(classifyFailure(failure()), "deterministic");
  assert.equal(classifyFailure(failure({ transientNetwork: true })), "transient_network");
  assert.equal(classifyFailure(failure({ scaleOnly: true })), "scale_only");
  assert.equal(classifyFailure(failure({ repeatable: false })), null);
  assert.equal(classifyFailure({ signature: "x", repeatable: false, transientNetwork: true }), null);
  assert.deepEqual(GUARD_KIND, {
    transient_network: "reconcile_backoff",
    scale_only: "target_canary",
    deterministic: "pre_fix_check",
  });
});

test("classifyFailure refuses to be both transient and scale-only", () => {
  assert.throws(() => classifyFailure(failure({ transientNetwork: true, scaleOnly: true })),
    /cannot be both transient and scale-only/);
  assert.throws(() => classifyFailure({ signature: "x", repeatable: "yes" as unknown as boolean }),
    /invalid failure repeatability/);
});

test("backoffDelayMs doubles to a ceiling and rejects out-of-range attempts", () => {
  const policy = { baseMs: 100, maxMs: 1_000, attempts: 5 };
  assert.equal(backoffDelayMs(1, policy), 100);
  assert.equal(backoffDelayMs(2, policy), 200);
  assert.equal(backoffDelayMs(4, policy), 800);
  assert.equal(backoffDelayMs(5, policy), 1_000);
  assert.equal(backoffDelayMs(1), DEFAULT_BACKOFF.baseMs);
  assert.throws(() => backoffDelayMs(0, policy), /invalid backoff attempt/);
  assert.throws(() => backoffDelayMs(6, policy), /invalid backoff attempt/);
  assert.throws(() => backoffDelayMs(1, { baseMs: 10, maxMs: 5, attempts: 3 }), /invalid backoff maximum/);
});

test("a non-repeatable failure earns no guard", () => {
  withDir(dir => {
    const guards = new WorkspaceGuards(dir);
    assert.throws(() => guards.install(installInput({ failure: failure({ repeatable: false }) })),
      /not repeatable/);
    assert.deepEqual(guards.all(), []);
  });
});

test("deterministic failure installs the cheapest eligible workspace check", () => {
  withDir(dir => {
    const guards = new WorkspaceGuards(dir);
    const record = guards.install(installInput({
      candidates: [
        candidate({ id: "slow", runtimeMs: 900 }),
        candidate({ id: "fast", runtimeMs: 120 }),
        candidate({ id: "flaky", runtimeMs: 50, failsBefore: false }),
        candidate({ id: "canary", runtimeMs: 10, position: "target_canary" }),
      ],
    }));
    assert.equal(record.kind, "pre_fix_check");
    assert.equal(record.failureClass, "deterministic");
    assert.deepEqual(record.check, {
      id: "fast", command: ["node", "check.mjs"], runtimeMs: 120, position: "workspace",
    });
    assert.equal(record.backoff, undefined);
    assert.equal(record.stale, false);
    assert.equal(record.revoked, false);
    assert.equal(record.runs, 0);
    assert.match(record.id, /^guard-[a-f0-9]{12}$/);
  });
});

test("deterministic install rejects a candidate set with no failing-before check", () => {
  withDir(dir => {
    const guards = new WorkspaceGuards(dir);
    assert.throws(() => guards.install(installInput({
      candidates: [candidate({ failsBefore: false }), candidate({ id: "b", passesAfter: false })],
    })), /no workspace check fails before the fix and passes afterward/);
    assert.throws(() => guards.install(installInput({ candidates: [] })),
      /no workspace check fails before the fix and passes afterward/);
  });
});

test("a workspace check over the budget is refused", () => {
  withDir(dir => {
    const guards = new WorkspaceGuards(dir, { checkBudgetMs: 500 });
    assert.throws(() => guards.install(installInput({
      candidates: [candidate({ runtimeMs: 501 })],
    })), /above the 500ms guard budget/);
    const ok = guards.install(installInput({ candidates: [candidate({ runtimeMs: 500 })], now: at(1) }));
    assert.equal(ok.check?.runtimeMs, 500);
  });
});

test("scale-only failures only accept a target canary check", () => {
  withDir(dir => {
    const guards = new WorkspaceGuards(dir);
    assert.throws(() => guards.install(installInput({
      failure: failure({ scaleOnly: true }), candidates: [candidate({ position: "workspace" })],
    })), /needs a target canary check/);
    const record = guards.install(installInput({
      failure: failure({ scaleOnly: true }),
      candidates: [candidate({ id: "load", position: "target_canary", runtimeMs: 30_000 })],
    }));
    assert.equal(record.kind, "target_canary");
    assert.equal(record.check?.position, "target_canary");
  });
});

test("transient network failures take backoff and no check", () => {
  withDir(dir => {
    const guards = new WorkspaceGuards(dir);
    assert.throws(() => guards.install(installInput({
      failure: failure({ transientNetwork: true }), candidates: [candidate()],
    })), /takes reconciliation and backoff, not a check/);
    const record = guards.install(installInput({
      failure: failure({ transientNetwork: true }), candidates: [], backoff: { baseMs: 500, maxMs: 2_000, attempts: 3 },
    }));
    assert.equal(record.kind, "reconcile_backoff");
    assert.equal(record.check, undefined);
    assert.deepEqual(record.backoff, { baseMs: 500, maxMs: 2_000, attempts: 3 });

    assert.deepEqual(guards.backoffPlan(record.id, 1), { attempt: 1, action: "reconcile", delayMs: 500, exhausted: false });
    assert.deepEqual(guards.backoffPlan(record.id, 2), { attempt: 2, action: "reconcile", delayMs: 1_000, exhausted: false });
    assert.deepEqual(guards.backoffPlan(record.id, 3), { attempt: 3, action: "reconcile", delayMs: 2_000, exhausted: false });
    assert.deepEqual(guards.backoffPlan(record.id, 4), { attempt: 4, action: "reconcile", delayMs: 2_000, exhausted: true });
  });
});

test("backoff applies only to a transient guard", () => {
  withDir(dir => {
    const guards = new WorkspaceGuards(dir);
    const record = guards.install(installInput());
    assert.throws(() => guards.backoffPlan(record.id, 1), /only to transient network failures/);
  });
});

test("the reproducer is written into the workspace with recorded digests", () => {
  withDir(dir => {
    const guards = new WorkspaceGuards(dir);
    const inputs = [{ path: "src/recipe.ts", digest: D("recipe") }];
    const record = guards.install(installInput({ reproducer: { steps: ["step one"], inputs } }));
    const abs = join(dir, record.reproducerPath);
    assert.ok(existsSync(abs), "reproducer file exists");
    const body = JSON.parse(readFileSync(abs, "utf8"));
    assert.equal(body.kind, "workspace-reproducer");
    assert.equal(body.trust, "OBSERVATION_NOT_ACCEPTANCE");
    assert.equal(body.signature, "check:build fails on empty recipe");
    assert.deepEqual(body.steps, ["step one"]);
    assert.deepEqual(body.inputs, inputs);
    assert.equal(body.recordedAt, at(0));
    assert.equal(record.inputsHash, digest(inputs));
  });
});

test("a hand-edited reproducer is not silently overwritten", () => {
  withDir(dir => {
    const guards = new WorkspaceGuards(dir);
    const record = guards.install(installInput());
    const abs = join(dir, record.reproducerPath);
    writeFileSync(abs, "hand edited\n");
    assert.throws(() => guards.install(installInput({ now: at(5) })), /reproducer|overwrite|generated/i);
  });
});

test("install binds the guard to a distilled lesson and dedupes on reinstall", () => {
  withDir(dir => {
    const guards = new WorkspaceGuards(dir);
    const first = guards.install(installInput());
    const ledgerPath = join(dir, ".future-code", "lessons.jsonl");
    assert.ok(existsSync(ledgerPath));
    const lessons = readFileSync(ledgerPath, "utf8").trim().split("\n").map(l => JSON.parse(l));
    assert.equal(lessons.length, 1);
    assert.equal(lessons[0].id, first.lessonId);

    const second = guards.install(installInput({ now: at(1) }));
    assert.equal(second.lessonId, first.lessonId);
    assert.equal(second.id, first.id);
    const after = readFileSync(ledgerPath, "utf8").trim().split("\n").map(l => JSON.parse(l));
    assert.equal(after.length, 1, "duplicate lesson is strengthened, not appended");
  });
});

test("guard records survive a fresh instance", () => {
  withDir(dir => {
    const first = new WorkspaceGuards(dir);
    const record = first.install(installInput());
    first.record(record.id, { runtimeMs: 200 });

    const again = new WorkspaceGuards(dir);
    const loaded = again.get(record.id);
    assert.ok(loaded);
    assert.equal(loaded!.reproducerPath, record.reproducerPath);
    assert.equal(loaded!.runs, 1);
    assert.deepEqual(again.all().map(r => r.id), [record.id]);
    assert.equal(again.get("guard-000000000000"), null);
  });
});

test("revalidation marks a guard stale on input or dependency drift", () => {
  withDir(dir => {
    const guards = new WorkspaceGuards(dir);
    const inputs = [{ path: "src/recipe.ts", digest: D("recipe") }];
    const record = guards.install(installInput({
      reproducer: { steps: ["s"], inputs }, dependencies: ["pkg:b@2"],
    }));

    assert.deepEqual(guards.revalidate(record.id, { inputs, dependencies: ["pkg:b@2"] }),
      { valid: true, changed: [], reason: "guard inputs and dependencies are unchanged" });

    const drifted = guards.revalidate(record.id, { inputs: [{ path: "src/recipe.ts", digest: D("recipe-v2") }] });
    assert.equal(drifted.valid, false);
    assert.deepEqual(drifted.changed, ["inputs"]);
    assert.match(drifted.reason, /inputs changed/);
    assert.equal(guards.get(record.id)!.stale, true);

    const depDrift = guards.install(installInput({ now: at(2) }));
    const dep = guards.revalidate(depDrift.id, { dependencies: ["pkg:b@3"] });
    assert.equal(dep.valid, false);
    assert.deepEqual(dep.changed, ["dependencies"]);
  });
});

test("admit refuses stale, revoked and noisy guards and allows a quiet one", () => {
  withDir(dir => {
    const guards = new WorkspaceGuards(dir);
    const record = guards.install(installInput());

    assert.equal(guards.admit("guard-ffffffffffff").allowed, false);

    const quiet = guards.admit(record.id);
    assert.equal(quiet.allowed, true);
    assert.equal(quiet.check?.id, "unit-recipe");
    assert.match(quiet.reason, /cheapest workspace check \(250ms\)/);

    for (let i = 0; i < MIN_ALARM_SAMPLES; i += 1) guards.record(record.id, { falseAlarm: i === 0, runtimeMs: 250 });
    const noisy = guards.admit(record.id);
    assert.equal(noisy.allowed, false);
    assert.match(noisy.reason, /false-alarmed on 1\/5 runs/);

    const fresh = guards.install(installInput({ now: at(10) }));
    guards.revoke(fresh.id, "superseded by a broader check");
    const revoked = guards.admit(fresh.id);
    assert.equal(revoked.allowed, false);
    assert.match(revoked.reason, /superseded/);
  });
});

test("a quiet guard stays admitted past the sample threshold", () => {
  withDir(dir => {
    const guards = new WorkspaceGuards(dir);
    const record = guards.install(installInput());
    for (let i = 0; i < 20; i += 1) guards.record(record.id, { falseAlarm: false, runtimeMs: 100 });
    const stats = guards.stats(record.id);
    assert.equal(stats.runs, 20);
    assert.equal(stats.falseAlarmRate, 0);
    assert.equal(stats.totalRuntimeMs, 2_000);
    assert.equal(stats.averageRuntimeMs, 100);
    assert.equal(guards.admit(record.id).allowed, true);
  });
});

test("a transient guard is admitted with its reconcile reason and no check", () => {
  withDir(dir => {
    const guards = new WorkspaceGuards(dir);
    const record = guards.install(installInput({ failure: failure({ transientNetwork: true }), candidates: [] }));
    const decision = guards.admit(record.id);
    assert.equal(decision.allowed, true);
    assert.equal(decision.check, undefined);
    assert.match(decision.reason, /reconcile and back off/);
  });
});

test("record accumulates counters and stats handle a zero-run guard", () => {
  withDir(dir => {
    const guards = new WorkspaceGuards(dir);
    const record = guards.install(installInput());
    assert.deepEqual(guards.stats(record.id), {
      runs: 0, falseAlarms: 0, falseAlarmRate: 0, totalRuntimeMs: 0, averageRuntimeMs: 0,
    });
    guards.record(record.id, { falseAlarm: true, runtimeMs: 300 });
    const stats = guards.record(record.id, { runtimeMs: 100 });
    assert.equal(stats.runs, 2);
    assert.equal(stats.falseAlarms, 1);
    assert.equal(stats.falseAlarmRate, 0.5);
    assert.equal(stats.totalRuntimeMs, 400);
    assert.equal(stats.averageRuntimeMs, 200);
    assert.throws(() => guards.record(record.id, { runtimeMs: -1 }), /invalid guard runtime/);
  });
});

test("install preserves prior counters when a guard is refreshed", () => {
  withDir(dir => {
    const guards = new WorkspaceGuards(dir);
    const record = guards.install(installInput());
    guards.record(record.id, { falseAlarm: false, runtimeMs: 250 });
    const refreshed = guards.install(installInput({ now: at(100) }));
    assert.equal(refreshed.id, record.id);
    assert.equal(refreshed.runs, 1);
    assert.equal(refreshed.totalRuntimeMs, 250);
    assert.equal(refreshed.installedAt, at(100));
  });
});

test("install rejects unknown fields and unsafe scope globs", () => {
  withDir(dir => {
    const guards = new WorkspaceGuards(dir);
    assert.throws(() => guards.install({ ...installInput(), extra: true } as unknown as InstallInput),
      /unexpected guard install field extra/);
    assert.throws(() => guards.install(installInput({ scopeGlobs: ["../escape/**"] })), /unsafe guard scope/);
    assert.throws(() => guards.install(installInput({ scopeGlobs: [] })), /invalid guard scope/);
    assert.throws(() => guards.install(installInput({ reproducer: { steps: [] } })), /invalid reproducer steps/);
    assert.throws(() => guards.install(installInput({
      reproducer: { steps: ["s"], inputs: [{ path: "/abs", digest: D("x") }] },
    })), /invalid guard input path/);
  });
});

test("constants match the plan's declared bounds", () => {
  assert.equal(DEFAULT_CHECK_BUDGET_MS, 60_000);
  assert.equal(FALSE_ALARM_LIMIT, 0.1);
  assert.equal(MIN_ALARM_SAMPLES, 5);
});
