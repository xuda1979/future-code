import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CostGate, RECEIPT_FRESH_MS, DEFAULT_STALL_MS } from "../../src/harness/foundry/swarm/durable/costGate.ts";

function receipt(over: Partial<Parameters<CostGate["recordReceipt"]>[0]> = {}) {
  return { schema: 1 as const, checkId: "train.launch", passed: true, evidence: "prover checked 64/64 claims", at: new Date().toISOString(), ...over };
}

test("cheap and moderate actions run ungated; expensive requires a receipt", () => {
  const dir = mkdtempSync(join(tmpdir(), "cost-gate-"));
  try {
    const gate = new CostGate(dir);
    assert.equal(gate.admit("format", "cheap").allowed, true);
    assert.equal(gate.admit("test-suite", "moderate").allowed, true);
    const blocked = gate.admit("train.launch", "expensive");
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.requiredReceiptFor, "train.launch");
    assert.match(blocked.reason, /no dry-run receipt/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a passing fresh receipt admits the expensive action; failed blocks it", () => {
  const dir = mkdtempSync(join(tmpdir(), "cost-gate-"));
  try {
    const gate = new CostGate(dir);
    gate.recordReceipt(receipt());
    const allowed = gate.admit("train.launch", "expensive");
    assert.equal(allowed.allowed, true);
    assert.match(allowed.reason, /prover checked/);
    // A failing receipt blocks with its evidence.
    gate.recordReceipt(receipt({ checkId: "train.fail", passed: false, evidence: "claim 17 unproved" }));
    const blocked = gate.admit("train.fail", "expensive");
    assert.equal(blocked.allowed, false);
    assert.match(blocked.reason, /claim 17 unproved/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stale receipts no longer admit; freshness window is enforced exactly", () => {
  const dir = mkdtempSync(join(tmpdir(), "cost-gate-"));
  try {
    const gate = new CostGate(dir, { receiptFreshMs: 1000 });
    const now = Date.now();
    gate.recordReceipt(receipt({ at: new Date(now - 2000).toISOString() }));
    const blocked = gate.admit("train.launch", "expensive", now);
    assert.equal(blocked.allowed, false);
    assert.match(blocked.reason, /stale/);
    gate.recordReceipt(receipt({ at: new Date(now - 500).toISOString() }));
    assert.equal(gate.admit("train.launch", "expensive", now).allowed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("receipts and gate decisions survive restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "cost-gate-"));
  try {
    const first = new CostGate(dir, { receiptFreshMs: 60_000 });
    first.recordReceipt(receipt());
    const second = new CostGate(dir, { receiptFreshMs: 60_000 });
    assert.equal(second.admit("train.launch", "expensive").allowed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("watchdog: no progress within the window reports stalled with silence age", () => {
  const dir = mkdtempSync(join(tmpdir(), "cost-gate-"));
  try {
    const gate = new CostGate(dir, { stallMs: 1000 });
    const now = Date.now();
    // Never started, unknown: not stalled.
    assert.equal(gate.stalled("job", null, now).stalled, false);
    // Started 2s ago, no progress: stalled.
    const s1 = gate.stalled("job", now - 2000, now);
    assert.equal(s1.stalled, true);
    assert.ok(s1.silenceMs! >= 2000);
    // Progress recorded now: not stalled.
    gate.recordProgress("job", 10, now);
    assert.equal(gate.stalled("job", now - 60_000, now).stalled, false);
    // Same marker, 2s later: silence grows but marker staleness is time-based.
    const s2 = gate.stalled("job", now - 60_000, now + 2000);
    assert.equal(s2.stalled, true, "no NEW progress within window means stalled");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("watchdog state survives restart: the successor sees the same last progress", () => {
  const dir = mkdtempSync(join(tmpdir(), "cost-gate-"));
  try {
    const first = new CostGate(dir, { stallMs: 1000 });
    const now = Date.now();
    first.recordProgress("job", "epoch-3", now);
    const second = new CostGate(dir, { stallMs: 1000 });
    const report = second.stalled("job", now - 5000, now + 1500);
    assert.equal(report.stalled, true, "restart does not reset the stall clock");
    assert.equal(report.lastProgressAt, new Date(now).toISOString());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inputs are validated", () => {
  const dir = mkdtempSync(join(tmpdir(), "cost-gate-"));
  try {
    const gate = new CostGate(dir);
    assert.throws(() => gate.admit("x", "pricey" as never), /invalid cost class/);
    assert.throws(() => gate.admit("", "cheap"), /invalid action id/);
    assert.throws(() => gate.recordReceipt(receipt({ checkId: "bad id" })), /invalid check id/);
    assert.throws(() => gate.recordReceipt(receipt({ evidence: "" })), /invalid receipt evidence/);
    assert.throws(() => gate.recordReceipt(receipt({ at: "not-a-date" })), /invalid receipt timestamp/);
    assert.throws(() => gate.recordProgress("bad job", 1), /invalid job id/);
    assert.throws(() => gate.recordProgress("ok", Number.NaN), /invalid progress marker/);
    assert.throws(() => new CostGate(dir, { stallMs: 0 }), /invalid stall window/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
