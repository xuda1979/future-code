/**
 * M1 gate test (spec §4.1 FIX-4): Latch-Synchronized Speculative Turn-1 Boot.
 *
 * Design gate (design.txt M1 Startup Latency):
 *   "Speculative Turn-1 p50 TTFT drops >= 50% vs. sequential
 *    sandbox-then-inference startup; 100% detection of simulated remote
 *    HEAD SHA mismatches."
 *
 * All tests are harness-simulated and offline: no model credentials, no paid
 * calls, no live LLM. They bind the *real* `FcDaemonSpeculativeBoot`,
 * `captureManifest` and `serializeRuntimeDelta` implementations.
 *
 * Run: node --experimental-strip-types --test tests/startup/m1-speculative-boot.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FcDaemonSpeculativeBoot,
  captureManifest,
  HANDS_LATCH_TIMEOUT_MS,
} from "../../packages/07-brain/src/speculative-boot.ts";
import { serializeRuntimeDelta } from "../../packages/07-brain/src/prefix-assembler.ts";
import type { RuntimeDelta, ToolDefinition } from "../../packages/07-brain/src/prefix-assembler.ts";
import { SandboxHandsReadyLatch } from "../../packages/04-sandbox/src/index.ts";
import type { HandsReadyLatch } from "../../packages/04-sandbox/src/index.ts";
import type { ThreadSpec, WorkspaceSnapshotManifest } from "../../packages/01-protocol/src/index.ts";

const SPEC: ThreadSpec = {
  threadId: "t-m1-spec",
  objective: "implement the v4.1 prefix lock",
  workspaceRoot: "/tmp",
  providerProfile: "universal-gateway",
  modelId: "future-opus-4-6",
  autonomyMode: "auto-gated",
  budgetLimitUsd: 0.5,
};

const SYSTEM_TEXT = "You are fc-daemon. Mutations require the latch manifest.";

const TOOLS: readonly ToolDefinition[] = [
  { name: "bash", description: "stateful shell" },
  { name: "edit", description: "exact-match edit" },
  { name: "read", description: "read a file" },
];

const REPO_INDEX = {
  agentsText: "agents v1\n",
  memoryText: "mem v1\n",
  lines: 4,
  bytes: 22,
};

/** Deterministic < 15 ms metadata probe (no real git exec). */
function makeProbe(headSha: string) {
  return {
    revParseHead: () => `${headSha}\n`,
    statusPorcelain: () => "",
    readOptional: (p: string) => (p === "AGENTS.md" ? "agents v1\n" : p === "MEMORY.md" ? "mem v1\n" : undefined),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Median of an odd-length sample. */
function p50(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

async function drainFirst(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of stream) {
    return; // first emitted TurnItem (Turn-1 message_delta) is the TTFT moment
  }
}

// ---------------------------------------------------------------------------
// Gate 1: Speculative Turn-1 p50 TTFT >= 50% lower than sequential
// sandbox-then-inference startup.
// ---------------------------------------------------------------------------

const PROVISION_MS = 80; // simulated bwrap/seatbelt Hands provisioning cost
const N = 9; // odd sample for a stable median

/**
 * Sequential design: sandbox provisioning completes *before* the manifest is
 * captured, blocks are assembled, and the Turn-1 request opens. TTFT includes
 * the full provisioning cost.
 */
async function ttftSequential(): Promise<number> {
  const t0 = performance.now();
  await sleep(PROVISION_MS); // "sandbox-then": nothing can start until this done
  const manifest = captureManifest(SPEC.workspaceRoot, makeProbe("head-seq-" + t0));
  const boot = new FcDaemonSpeculativeBoot(
    SPEC, SYSTEM_TEXT, TOOLS, REPO_INDEX, manifest, new SandboxHandsReadyLatch(),
  );
  await drainFirst(await boot.openLlmStream());
  return performance.now() - t0;
}

/**
 * Speculative design (FIX-4): Track A assembles the immutable prefix from
 * < 15 ms metadata and opens the Turn-1 request immediately; Track B's sandbox
 * provisioning overlaps with inference and only resolves the latch.
 */
async function ttftSpeculative(): Promise<number> {
  const manifest = captureManifest(SPEC.workspaceRoot, makeProbe("head-spec"));
  const boot = new FcDaemonSpeculativeBoot(
    SPEC, SYSTEM_TEXT, TOOLS, REPO_INDEX, manifest, new SandboxHandsReadyLatch(),
  );
  const t0 = performance.now();
  // Hands provisions in parallel; first token must not wait for it.
  void sleep(PROVISION_MS).then(() =>
    boot.attachHands(captureManifest(SPEC.workspaceRoot, makeProbe("head-spec"))),
  );
  await drainFirst(await boot.openLlmStream());
  return performance.now() - t0;
}

test("Turn-1 p50 TTFT: speculative >= 50% faster than sequential startup", { timeout: 30_000 }, async () => {
  const seq: number[] = [];
  const spec: number[] = [];
  for (let i = 0; i < N; i++) {
    seq.push(await ttftSequential());
    spec.push(await ttftSpeculative());
  }
  const seqP50 = p50(seq);
  const specP50 = p50(spec);
  // The design gate: speculative median must be at most half the sequential one.
  assert.ok(
    specP50 <= seqP50 / 2,
    `expected speculative p50 (${specP50.toFixed(2)} ms) <= seq p50 / 2 (${(seqP50 / 2).toFixed(2)} ms)`,
  );
  // Sanity: the speculative path genuinely overlaps provisioning (not just a
  // fast machine) — it must land well under the fixed provisioning slice.
  assert.ok(specP50 < PROVISION_MS / 2, `speculative TTFT ${specP50.toFixed(2)} ms should not include the sandbox provision`);
});

test("Track A first token arrives while Hands is still provisioning", { timeout: 10_000 }, async () => {
  const boot = new FcDaemonSpeculativeBoot(
    SPEC, SYSTEM_TEXT, TOOLS, REPO_INDEX,
    captureManifest(SPEC.workspaceRoot, makeProbe("head-overlap")),
    new SandboxHandsReadyLatch(),
  );
  const t0 = performance.now();
  void sleep(PROVISION_MS * 2).then(() =>
    boot.attachHands(captureManifest(SPEC.workspaceRoot, makeProbe("head-overlap"))),
  );
  await drainFirst(await boot.openLlmStream());
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < PROVISION_MS * 2, `first token arrived at ${elapsed.toFixed(2)} ms — before Hands resolved`);
  assert.equal((boot.latch as HandsReadyLatch & { isResolved?: boolean }).isResolved, false,
    "latch must still be unresolved before provisioning completes");
});

// ---------------------------------------------------------------------------
// Gate 2: 100% detection of simulated remote HEAD SHA mismatches.
// ---------------------------------------------------------------------------

test("captureManifest records the probe's remote HEAD SHA deterministically", () => {
  const a = captureManifest(SPEC.workspaceRoot, makeProbe("remote-head-a"));
  const b = captureManifest(SPEC.workspaceRoot, makeProbe("remote-head-a"));
  const c = captureManifest(SPEC.workspaceRoot, makeProbe("remote-head-c"));
  assert.equal(a.headSha, "remote-head-a");
  assert.equal(a.snapshotId, b.snapshotId); // identical metadata -> identical snapshot
  assert.notEqual(c.snapshotId, a.snapshotId); // drifted HEAD -> drifted snapshot
});

test("100% of simulated remote HEAD SHA drifts yield workspace_mismatch deltas", () => {
  const drifts = Array.from({ length: 10 }, (_, i) => `remote-drift-${String(i).padStart(2, "0")}-${i * 7}`);
  for (const remoteHead of drifts) {
    const boot = new FcDaemonSpeculativeBoot(
      SPEC, SYSTEM_TEXT, TOOLS, REPO_INDEX,
      captureManifest(SPEC.workspaceRoot, makeProbe("track-a-head")),
      new SandboxHandsReadyLatch(),
    );
    boot.attachHands(captureManifest(SPEC.workspaceRoot, makeProbe(remoteHead)));
    const delta = boot.mismatchDelta();
    assert.ok(delta !== null, `drift ${remoteHead} must be detected`);
    assert.equal(delta.workspaceMismatch, remoteHead, `actual HEAD ${remoteHead} must be surfaced`);
    const tag = serializeRuntimeDelta(delta as RuntimeDelta);
    assert.match(tag, /workspace_mismatch="true"/);
    assert.ok(tag.includes(`actual_head="${remoteHead}"`), `tag must carry actual_head="${remoteHead}": ${tag.trim()}`);
  }
});

test("matching remote HEAD yields null (no abort) even after Hands resolves", () => {
  const boot = new FcDaemonSpeculativeBoot(
    SPEC, SYSTEM_TEXT, TOOLS, REPO_INDEX,
    captureManifest(SPEC.workspaceRoot, makeProbe("same-head")),
    new SandboxHandsReadyLatch(),
  );
  assert.equal(boot.mismatchDelta(), null, "before Hands resolves: hold, don't abort");
  boot.attachHands(captureManifest(SPEC.workspaceRoot, makeProbe("same-head")));
  assert.equal(boot.mismatchDelta(), null);
  assert.equal(boot.actualManifest?.headSha, "same-head");
});

test("latch fires once: a later resolved manifest cannot retract a detected drift", () => {
  const boot = new FcDaemonSpeculativeBoot(
    SPEC, SYSTEM_TEXT, TOOLS, REPO_INDEX,
    captureManifest(SPEC.workspaceRoot, makeProbe("track-a-head")),
    new SandboxHandsReadyLatch(),
  );
  boot.attachHands(captureManifest(SPEC.workspaceRoot, makeProbe("remote-drift-01")));
  const first = boot.mismatchDelta();
  assert.ok(first !== null && first.workspaceMismatch === "remote-drift-01");
  // A second (impossible in practice) resolve is ignored: latches fire once.
  boot.attachHands(captureManifest(SPEC.workspaceRoot, makeProbe("same-head")));
  const second = boot.mismatchDelta();
  assert.ok(second !== null && second.workspaceMismatch === "remote-drift-01",
    "drift must persist after the first resolution");
});

test("HANDS_LATCH_TIMEOUT_MS is the FIX-4 15s tool wait bound", () => {
  assert.equal(HANDS_LATCH_TIMEOUT_MS, 15_000);
});
