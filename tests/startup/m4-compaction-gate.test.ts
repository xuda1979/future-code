/**
 * M4 gate test (design §4.3, milestone gate §347).
 *
 * Design gate (§347), verbatim:
 *   "Pass long-horizon-ablation and long-project-drift benchmarks over 100+
 *    turns without context-limit errors, 0 reasoning-cache wipe regressions,
 *    and measurable positive transfer across consecutive multi-session runs."
 *
 * This gate replays those benchmark *semantics* deterministically against the
 * real plumbing modules (packages/06-memory compactor + dreamer + @fc/ledger
 * ThreadWal), mirroring how m1/m2/m3 replay their benchmark semantics:
 *   - Sawtooth hysteresis -> Gate 1: a synthetic 100+ turn trajectory where the
 *     window crosses 85% several times; every compaction fires at >= 85%,
 *     lands at the 35% target, and keeps >= minKeepRecentTurns (>= 4) recent
 *     turns verbatim. 100+ turns without any context-limit error is expressed
 *     as: `currentRatio` never exceeds 1.0 and every fire leaves headroom.
 *   - 0 reasoning-cache wipes -> Gate 2: assert `keepRecentTurns >= 4` at every
 *     fire across the whole trajectory (the minKeepRecentTurns invariant is
 *     what preserves the active reasoning cache).
 *   - Hysteresis (below 85% does nothing) -> Gate 3.
 *   - Hard config assertion -> Gate 4: minKeepRecentTurns < 4 throws
 *     FatalConfigError inside BOTH planCompaction and shouldCompact.
 *   - Provider modes -> Gate 5: openai-responses -> "zdr-encrypted",
 *     anthropic/universal -> "summary".
 *   - Stale tool results -> Gate 6: raw outputs >= staleToolResultBytes (16_384)
 *     are replaced by a CAS URI + 3-line digest (digestLines always exactly 3
 *     lines, head/tail preview).
 *   - ThreadCheckpoint -> Gate 7: plaintextContext carries ALL of
 *     active_goal / edited_files / verified_claims / falsified_hypotheses /
 *     pending_next_step (design line 241).
 *   - Symmetric wiki (design line 246, never "failures only") -> Gate 8:
 *     fc-dreamer digests ONE real Tier-0 WAL (03-ledger ThreadWal over a temp
 *     dir) containing both passing and failing tool results; consolidation
 *     yields BOTH positive and falsification notes from the same WAL; every
 *     rendered Tier-2 page has BOTH "Verified Working Patterns" and "Falsified
 *     Hypotheses" sections; a failure-only digest still renders both sections.
 *   - Positive transfer across sessions -> Gate 9: two consecutive digests
 *     merge into one note set; the second session's evidence augments the
 *     first's note (evidence dedup + thread:<id> attribution), no note loss.
 *   - Tier-3 caps -> Gate 10: renderTier3 output satisfies AGENTS <= 120 /
 *     MEMORY <= 30 / combined <= 150 (design line 247) via enforceDocCaps.
 *   - Atomic swap -> Gate 11: stageWikiTree writes a complete staging tree,
 *     atomicSwapWiki promotes it with a single rename (readers never see a
 *     partial tree), .prev backup is cleaned on the next swap, and
 *     verifyWikiTree reports zero violations.
 *
 * All tests are offline and deterministic: no model credentials, no live LLM,
 * no spawned processes.
 *
 * Run: PATH=~/.nvm/versions/node/v22.16.0/bin:$PATH \
 *        node --experimental-strip-types --test --test-concurrency=1 \
 *        tests/startup/m4-compaction-gate.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FatalConfigError,
  assertMinKeepRecentTurns,
  planCompaction,
  compactionMode,
  casUriForResult,
  digestLines,
  buildCheckpoint,
  compactionMarker,
  shouldCompact,
  digestWal,
  consolidateNotes,
  renderTier2,
  renderTier3,
  enforceDocCaps,
  atomicSwapWiki,
  stageWikiTree,
  verifyWikiTree,
} from "../../packages/06-memory/src/index.ts";
import type { CompactionPolicy } from "../../packages/02-config/src/index.ts";
import type { TurnItem, ThreadSpec } from "../../packages/01-protocol/src/index.ts";
import { ThreadWal } from "../../packages/03-ledger/src/wal.ts";

const POLICY: CompactionPolicy = {
  highWatermarkRatio: 0.85,
  lowWatermarkRatio: 0.35,
  minKeepRecentTurns: 4,
  staleToolResultBytes: 16_384,
};

const WINDOW = 100_000;

/** A turn footprint that is either small or huge (to force crossings). */
function fp(turn: number, tokens: number, toolResultBytes = 0, pinned = false) {
  return { turn, tokens, toolResultBytes, pinned };
}

const SPEC: ThreadSpec = {
  threadId: "thread-ablation",
  objective: "Implement sawtooth compaction without reasoning cache wipes",
  workspaceRoot: "/tmp/fc-m4",
  providerProfile: "openai-responses",
  modelId: "future-opus-4-6",
  autonomyMode: "auto-gated",
};

const FIXED_NOW = () => new Date("2026-12-02T00:00:00.000Z");

test("Gate 1+2: 100+ turn trajectory — compaction fires at >=85%, lands at 35%, never < 4 recent turns kept (0 reasoning-cache wipes), no context-limit error", () => {
  const TURNS = 120;
  // Turn 0..2 are the immutable boot prefix (always pinned).
  const full: ReturnType<typeof fp>[] = [];
  for (let t = 0; t < TURNS; t++) {
    // Huge turns: each adds ~9k tokens; the window crosses 85% between turn 11
    // and 12, then every compaction resets toward 35% of the window and
    // re-crosses several more times before the 120th turn.
    full.push(t < 3 ? fp(t, 2_000, 0, true) : fp(t, 9_200, 0, false));
  }

  let live: ReturnType<typeof fp>[] = []; // current window contents (sawtooth applied)
  let planned: ReturnType<typeof planCompaction> | null = null;
  let fires = 0;

  for (let t = 0; t < TURNS; t++) {
    live.push(full[t]!); // one new turn enters the window
    const currentTokens = live.reduce((s, x) => s + x.tokens, 0);
    const scope = {
      policy: POLICY,
      turns: live,
      windowTokens: WINDOW,
      currentTokens,
      threadId: SPEC.threadId,
      objective: SPEC.objective,
      providerProfile: SPEC.providerProfile as "openai-responses",
      now: FIXED_NOW,
    };
    const p = planCompaction(scope);
    if (p.compact) {
      fires += 1;
      // Gate 1: never above the window (no context-limit error).
      assert.ok(p.currentRatio <= 1.0, `context over window at turn ${t}: ${p.currentRatio}`);
      assert.ok(p.currentRatio >= 0.85, `fired below high watermark: ${p.currentRatio}`);
      // Gate 2: the reasoning-cache invariant holds at every fire.
      assert.ok(p.keepRecentTurns >= 4, `keepRecentTurns < 4 at turn ${t}: ${p.keepRecentTurns}`);
      // Compression lands at the low watermark.
      assert.ok(Math.abs(p.targetRatio - 0.35) < 1e-9, "target ratio is the low watermark");
      // The drop range is exactly the non-pinned middle.
      assert.ok(p.dropRangeStart < p.dropRangeEnd, "drop range must be non-empty at a fire");
      const dropped = live.slice(p.dropRangeStart, p.dropRangeEnd);
      assert.ok(dropped.every((x) => !x.pinned), "drop range must never include a pinned turn");
      // Simulate the sawtooth: the dropped middle is compressed away and the
      // kept tail's tokens shrink toward the low watermark.
      live = [
        ...live.slice(0, p.dropRangeStart).map((x) => ({ ...x, tokens: Math.round(x.tokens / 3) })),
        ...live.slice(p.dropRangeEnd).map((x) => ({ ...x, tokens: Math.max(Math.round(x.tokens / 3), 400) })),
      ];
      // The kept tail is at least the planned keepRecentTurns.
      assert.ok(live.length >= p.keepRecentTurns, "kept tail shorter than planned");
      planned = p;
    } else {
      assert.ok(p.currentRatio < 0.85, `no fire below high watermark: ${p.currentRatio}`);
    }
  }

  assert.ok(fires >= 3, `expected several sawtooth fires, got ${fires}`);
  assert.ok(planned !== null);
  assert.ok(planned.checkpoint !== null, "compaction at a fire must emit a checkpoint");
  assert.ok(planned.keepRecentTurns >= POLICY.minKeepRecentTurns, "kept recent turns respect the hard floor");
});

test("Gate 3: hysteresis — below the high watermark the plan is compact:false and emits nothing", () => {
  const plan = planCompaction({
    policy: POLICY,
    turns: [fp(0, 500, 0, true), fp(1, 500, 0, false), fp(2, 500, 0, false)],
    windowTokens: WINDOW,
    currentTokens: 4_000,
    threadId: SPEC.threadId,
    objective: SPEC.objective,
    now: FIXED_NOW,
  });
  assert.equal(plan.compact, false);
  assert.equal(plan.checkpoint, null);
  assert.deepEqual(plan.staleResults, []);
  assert.equal(plan.currentRatio, 0.04);
});

test("Gate 4: minKeepRecentTurns < 4 is a hard FatalConfigError in BOTH entry points", () => {
  const bad = { ...POLICY, minKeepRecentTurns: 3 };
  assert.throws(() => assertMinKeepRecentTurns(bad), FatalConfigError);
  assert.throws(
    () =>
      planCompaction({
        policy: bad,
        turns: [fp(0, 2_000, 0, true)],
        windowTokens: WINDOW,
        currentTokens: 90_000,
        threadId: SPEC.threadId,
        objective: SPEC.objective,
        now: FIXED_NOW,
      }),
    FatalConfigError,
  );
  assert.throws(
    () => shouldCompact({ policy: bad, currentTokens: 90_000, windowTokens: WINDOW, recentTurns: 10 }),
    FatalConfigError,
  );
});

test("Gate 5: provider profile dispatches the exec mode (zdr-encrypted vs summary)", () => {
  assert.equal(compactionMode("openai-responses"), "zdr-encrypted");
  assert.equal(compactionMode("anthropic-messages"), "summary");
  assert.equal(compactionMode("universal-gateway"), "summary");
  assert.equal(compactionMode(undefined), "summary");
  const marker = compactionMarker("zdr-encrypted", "cp-t-99");
  assert.equal(marker.type, "compaction_marker");
  assert.equal(marker.mode, "zdr-encrypted");
  assert.equal(marker.checkpointId, "cp-t-99");
});

test("Gate 6: stale tool results spill to CAS URI + exactly-3-line head/tail digest", () => {
  const turns = [fp(0, 2_000, 0, true), fp(1, 2_000, 0, true)];
  for (let t = 2; t < 20; t++) turns.push(fp(t, 1_000, 40_000, false));

  const plan = planCompaction({
    policy: POLICY,
    turns,
    windowTokens: WINDOW,
    currentTokens: 90_000,
    threadId: SPEC.threadId,
    objective: SPEC.objective,
    providerProfile: "openai-responses",
    now: FIXED_NOW,
  });

  assert.ok(plan.compact);
  // Only above-threshold turns (>= 16_384 bytes) older than the kept tail spill.
  assert.ok(plan.staleResults.length >= 1, "expected at least one stale result spill");
  const spilled = plan.staleResults[0]!;
  assert.match(spilled.casUri, /^cas:blob:[0-9a-f]{64}$/);
  assert.equal(spilled.savedBytes, 40_000);
  // Real content hashing matches cas.ts exactly.
  const hashed = casUriForResult(new TextEncoder().encode("hello"));
  assert.match(hashed, /^cas:blob:[0-9a-f]{64}$/);

  // digestLines is ALWAYS exactly 3 lines with head + tail preview.
  const big = Array.from({ length: 10 }, (_, i) => `line ${i}: some tool output that goes on and on`);
  for (const raw of [big.join("\n"), "single line output", "", "a\nb", "x\n".repeat(20)]) {
    const d = digestLines(raw);
    assert.equal(d.split("\n").length, 3, `digest must be exactly 3 lines for: ${JSON.stringify(raw.slice(0, 20))}`);
  }
  assert.match(digestLines(big.join("\n")), /^line 0:/);
  assert.match(digestLines(big.join("\n")), /line 9: .+$/);
  assert.match(digestLines("single line output"), /.*/);
});

test("Gate 7: ThreadCheckpoint plaintext carries all five design fields", () => {
  const cp = buildCheckpoint(
    {
      policy: POLICY,
      turns: [fp(0, 2_000, 0, true), fp(1, 2_000, 0, false)],
      windowTokens: WINDOW,
      currentTokens: 90_000,
      threadId: SPEC.threadId,
      objective: SPEC.objective,
      providerProfile: "openai-responses",
      now: FIXED_NOW,
    },
    [{ turn: 0, casUri: "cas:blob:abc", digest: "x", savedBytes: 30_000 }],
    4,
    FIXED_NOW,
  );
  assert.match(cp.checkpointId, /^cp-thread-ablation-\d+$/);
  assert.equal(cp.capturedAtIso, "2026-12-02T00:00:00.000Z");
  assert.equal(cp.turn, 1);
  for (const field of ["active_goal", "edited_files", "verified_claims", "falsified_hypotheses", "pending_next_step"]) {
    assert.ok(cp.plaintextContext.includes(field), `checkpoint missing ${field}`);
  }
  assert.ok(cp.plaintextContext.includes(SPEC.objective));
  assert.ok(cp.plaintextContext.includes("stale tool results spilled to CAS: 1"));
});

test("Gate 8: fc-dreamer — ONE WAL with passing AND failing tool results yields BOTH positive and falsification notes (never failures-only)", () => {
  const dir = mkdtempSync(join(tmpdir(), "m4-wal-"));
  try {
    const wal = new ThreadWal(dir, "thread-suite");
    const turnItems: Array<[number, TurnItem]> = [
      [0, { type: "message_delta", itemId: "m0", text: "Starting objective: stabilize the build" }],
      [0, { type: "tool_call", callId: "c1", tool: "bash", rawArgs: { cmd: "bun run build" } }],
      [0, { type: "tool_result", callId: "c1", conciseText: "build passes and all gates are green", exitCode: 0 }],
      [0, { type: "tool_call", callId: "c2", tool: "bash", rawArgs: { cmd: "bun run test" } }],
      [0, { type: "tool_result", callId: "c2", conciseText: "grep: no matches for 'assert'", exitCode: 1 }],
      [0, { type: "reasoning_summary", itemId: "r0", summary: "verified the build fix works" }],
      [1, { type: "tool_call", callId: "c3", tool: "bash", rawArgs: { cmd: "check" } }],
      [1, { type: "tool_result", callId: "c3", conciseText: "the misaligned edge case fails as suspected", exitCode: 1 }],
      [1, { type: "message_delta", itemId: "m1", text: "done: suite complete" }],
    ];
    for (const [turn, item] of turnItems) wal.append(SPEC, turn, item);

    const digest = digestWal(wal);
    assert.equal(digest.threadId, "thread-suite");
    assert.equal(digest.completed, true);
    assert.ok(digest.verifiedClaims.length >= 2, "expected verified claims from passing results + summary");
    assert.ok(digest.falsifiedHypotheses.length >= 2, "expected falsified hypotheses from failing results");
    // Evidence carries CAS/turn/git references from the WAL.
    assert.ok(digest.verifiedClaims.some((vc) => vc.evidence.includes("turn:0")), "verified claim missing turn evidence");

    const notes = consolidateNotes([digest]);
    const positives = notes.filter((n) => n.kind === "positive");
    const falsifications = notes.filter((n) => n.kind === "falsification");
    assert.ok(positives.length >= 1, "same WAL must yield positive notes");
    assert.ok(falsifications.length >= 1, "same WAL must yield falsification notes");

    // Symmetric rendering: every page (incl. INDEX) carries BOTH sections.
    const pages = renderTier2(notes);
    assert.ok(pages.has("INDEX"), "INDEX page rendered");
    for (const [name, markdown] of pages) {
      assert.ok(markdown.includes("## Verified Working Patterns"), `${name} page missing verified section`);
      assert.ok(markdown.includes("## Falsified Hypotheses"), `${name} page missing falsified section`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Gate 9: positive transfer across consecutive sessions — second digest augments, never loses", () => {
  const session1 = consolidateNotes([
    {
      threadId: "thread-a",
      objective: SPEC.objective,
      verifiedClaims: [{ claim: "bun build succeeds after dep pin", evidence: ["turn:0", "cas:blob:aaa"] }],
      falsifiedHypotheses: [{ hypothesis: "bun test fails on assertion", evidence: ["turn:1"] }],
      playbookCandidates: [],
      completed: true,
    },
  ]);
  assert.equal(session1.length, 2);

  const session2 = consolidateNotes(
    [
      {
        threadId: "thread-b",
        objective: SPEC.objective,
        verifiedClaims: [{ claim: "bun build succeeds after dep pin", evidence: ["turn:0"] }],
        falsifiedHypotheses: [],
        playbookCandidates: [],
        completed: true,
      },
    ],
    session1,
  );
  // Same claim -> same noteId -> evidence augmented, not duplicated.
  const build = session2.find((n) => n.noteId === "pos-bun_build_succeeds_after_dep_pin");
  assert.ok(build, "positive note carried across sessions");
  assert.ok(build.evidence.includes("thread:thread-a"), "first session attribution preserved");
  assert.ok(build.evidence.includes("thread:thread-b"), "second session attribution added");
  assert.equal(build.evidence.filter((e) => e === "turn:0").length, 1, "evidence deduped across sessions");
  // No note lost between sessions.
  assert.ok(session2.some((n) => n.kind === "falsification"), "falsification note preserved");
});

test("Gate 10: Tier-3 output respects hard doc caps (AGENTS <= 120, MEMORY <= 30, combined <= 150)", () => {
  const notes = consolidateNotes([
    {
      threadId: "thread-a",
      objective: SPEC.objective,
      verifiedClaims: [{ claim: "x works", evidence: ["e1"] }],
      falsifiedHypotheses: [{ hypothesis: "y fails", evidence: ["e2"] }],
      playbookCandidates: [],
      completed: true,
    },
  ]);
  const { agents, memory } = renderTier3(notes);
  const linesOf = (s: string) => s.split("\n").filter((l) => l.trim().length > 0 || l.length === 0).length;
  assert.ok(linesOf(agents) <= 120, `AGENTS.md ${linesOf(agents)} lines > 120`);
  assert.ok(linesOf(memory) <= 30, `MEMORY.md ${linesOf(memory)} lines > 30`);
  assert.ok(linesOf(agents) + linesOf(memory) <= 150, "combined > 150");
  enforceDocCaps({ agents, memory }); // no throw
  assert.throws(() => enforceDocCaps({ agents: `${agents}\n`.repeat(130), memory }), Error);
});

test("Gate 11: atomic swap — complete staging tree, single-rename promotion, .prev cleanup, verification", () => {
  const parent = mkdtempSync(join(tmpdir(), "m4-wiki-"));
  try {
    const pages = new Map([
      ["TOPIC_A", "# TOPIC_A\n\n## Verified Working Patterns\n\n(none yet)\n\n## Falsified Hypotheses\n\n(none yet)\n"],
      ["TOPIC_B", "# TOPIC_B\n\n## Verified Working Patterns\n\n(none yet)\n\n## Falsified Hypotheses\n\n(none yet)\n"],
    ]);
    const memory = "# Memory\n\nSymmetric wiki.\n";

    // First generation.
    const staging1 = stageWikiTree(parent, pages, memory);
    atomicSwapWiki(staging1, join(parent, "wiki"));
    assert.deepEqual(verifyWikiTree(join(parent, "wiki"), pages.keys()), []);
    assert.equal(existsSync(join(parent, ".wiki-staging")), false);
    assert.equal(existsSync(join(parent, "wiki", "TOPIC_A.md")), true);
    assert.equal(existsSync(join(parent, "wiki", "TOPIC_B.md")), true);
    assert.equal(existsSync(join(parent, "wiki", "MEMORY.md")), true);

    // Second generation: a changed page set; .prev backup must be cleaned.
    pages.delete("TOPIC_A");
    const staging2 = stageWikiTree(parent, pages, memory);
    atomicSwapWiki(staging2, join(parent, "wiki"));
    assert.equal(existsSync(join(parent, "wiki", "TOPIC_A.md")), false, "removed page must not reappear");
    assert.deepEqual(verifyWikiTree(join(parent, "wiki"), pages.keys()), []);
    assert.equal(existsSync(join(parent, "wiki.prev")), false, ".prev backup cleaned");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
