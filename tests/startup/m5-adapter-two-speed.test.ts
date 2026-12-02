/**
 * M5 adapter two-speed gate — design lines 350-351, 303:
 * "Upgrade adapters/chip-verification, adapters/llm-post-training, and
 * adapters/surface to expose run_fast_inner_loop (1–10% subsample +
 * differential oracle) and run_clean_room_gate (nonce-salted)."
 *
 * Verifies the structural DomainAdapter contract (packages/01-protocol/src/
 * adapter.ts), the <= 10s fast-loop budget, the 1-10% subsample clip, and the
 * clean-room nonce echo + HMAC binding that defeats pre-baked fake result
 * files — the same three facades exercised by core-offline-ci.yml.
 *
 * Run: node --experimental-strip-types --test --test-concurrency=1
 *      tests/startup/m5-adapter-two-speed.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { isDomainAdapter } from "../../packages/01-protocol/src/adapter.ts";
import { adapter as chip } from "../../adapters/chip-verification/src/index.ts";
import { adapter as llm } from "../../adapters/llm-post-training/src/index.ts";
import { adapter as surface } from "../../adapters/surface/src/index.ts";

const EMPTY_WS = "/tmp/fc-m5-adapter-empty";
const NONCE = "a1b2c3d4e5f60718293a4b5c";

test("all three adapters satisfy the DomainAdapter structural contract", () => {
  for (const [name, a] of [["chip", chip], ["llm", llm], ["surface", surface]] as const) {
    assert.ok(isDomainAdapter(a), `${name} not a DomainAdapter`);
    assert.equal(typeof a.run_fast_inner_loop, "function");
    assert.equal(typeof a.run_clean_room_gate, "function");
  }
});

test("fast inner loop surfaces a FastVerdict within the 10s contract", () => {
  const v = chip.run_fast_inner_loop(EMPTY_WS, 0.05, 42);
  assert.ok(v.elapsedMs <= 10000, `chip elapsedMs ${v.elapsedMs} > 10000`);
  assert.ok(["PASS", "FAIL", "UNKNOWN"].includes(v.verdict));
  assert.equal(typeof v.casesRun, "number");
  assert.equal(typeof v.oracleMatched, "boolean");
  assert.equal(v.samplePct, 0.05);
  assert.equal(v.seed, 42);

  const v2 = llm.run_fast_inner_loop(EMPTY_WS, 0.05, 42);
  assert.ok(v2.elapsedMs <= 10000, `llm elapsedMs ${v2.elapsedMs} > 10000`);
  assert.ok(["PASS", "FAIL", "UNKNOWN"].includes(v2.verdict));

  const v3 = surface.run_fast_inner_loop(".", 0.05, 42);
  assert.ok(v3.elapsedMs <= 10000, `surface elapsedMs ${v3.elapsedMs} > 10000`);
  assert.ok(["PASS", "FAIL", "UNKNOWN"].includes(v3.verdict));
});

test("samplePct clips to the 1-10% subsample contract", () => {
  const clipped = chip.run_fast_inner_loop(EMPTY_WS, 0.5, 42); // 50% -> 10%
  assert.equal(clipped.samplePct, 0.1);
  const floored = chip.run_fast_inner_loop(EMPTY_WS, 0.001, 42); // 0.1% -> 1%
  assert.equal(floored.samplePct, 0.01);
});

test("clean room gate echoes salted nonce and binds HMAC over signed verdict", () => {
  for (const [name, a] of [["chip", chip], ["llm", llm], ["surface", surface]] as const) {
    const ws = name === "surface" ? "." : EMPTY_WS;
    const g = a.run_clean_room_gate(ws, NONCE);
    assert.equal(g.saltedNonce, NONCE, `${name} must echo the injected nonce`);
    assert.equal(g.hmacSha256.length, 64, `${name} HMAC must be sha256 hex`);
    assert.equal(g.issuedAtIso.length, 24, `${name} ISO timestamp`);
    assert.ok(g.metrics.elapsedMs >= 0, `${name} elapsedMs`);
    const content = JSON.stringify(
      {
        gateId: g.gateId,
        rootHash: g.rootHash,
        verdict: g.verdict,
        saltedNonce: g.saltedNonce,
        issuedAtIso: g.issuedAtIso,
        metrics: g.metrics,
      },
      null,
      2,
    );
    const rederived = createHmac("sha256", NONCE).update(content).digest("hex");
    assert.equal(
      rederived,
      g.hmacSha256,
      `${name} HMAC must re-derive from signed verdict JSON under the nonce`,
    );
  }
});
