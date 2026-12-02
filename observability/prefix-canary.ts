/**
 * Prefix Canary (observability/prefix-canary.ts) — spec M1 mandatory CI
 * prefix-stability gate.
 *
 * Port of experiments/token-efficiency-20261120/e1_prefix_recorder.py into
 * the v4.1 monorepo. Layer A (client-side request-body prefix stability) is
 * kept verbatim: `ser`, `ser_sorted`, `strip_cache_annotations`,
 * `pair_stability`, `all_stable`. Layer B (the legacy huanxin proxy upstream
 * conversion) is out of scope: v4.1 replaces the proxy re-render path with the
 * Zero-Mutation Prefix Assembler (packages/07-brain), so the CI gate now
 * measures the *assembler's* byte-identical prefix reuse directly.
 *
 * Default run (no args) is offline and deterministic — no live LLM, no network:
 * it synthesizes a 30-turn benchmark trajectory through the REAL
 * assembleImmutablePrefix + assembleRequest machinery, marks two scheduled
 * Sawtooth compaction steps, and asserts
 *
 *   byte-identical prefix reuse >= 95.0%  (mean over consecutive bodies,
 *   excluding pairs adjacent to a scheduled compaction step)
 *
 * as the M1 acceptance gate (KV Prefix Reuse >= 95.0%, design §M1 Verification).
 */
import { pathToFileURL } from "node:url";
import type { ThreadSpec, TurnItem, WorkspaceSnapshotManifest } from "@fc/protocol";
import {
  assembleImmutablePrefix,
  assembleRequest,
  loadRepoIndex,
  serializeRuntimeDelta,
  type PrefixBlock,
  type RepoIndex,
  type RuntimeDelta,
} from "../packages/07-brain/src/prefix-assembler.ts";

// ---------------------------------------------------------------------------
// e1_prefix_recorder.py port — pure serialization / stability helpers
// ---------------------------------------------------------------------------

/** Serialization preserving parsed key order (compact, like JSON.stringify). */
export function ser(value: unknown): string {
  return JSON.stringify(value);
}

/**
 * Deep copy with `cache_control` removed. The client deliberately moves the
 * ephemeral cache breakpoint to the newest tail each turn; that is incremental
 * caching working as designed, not content mutation. Prefix-content stability
 * must be judged with the annotation stripped.
 */
export function stripCacheAnnotations(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripCacheAnnotations);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k !== "cache_control") out[k] = stripCacheAnnotations(v);
    }
    return out;
  }
  return value;
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = sortKeysDeep((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

/** Deterministic key-sorted serialization (mirrors python sort_keys=True). */
export function serSorted(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

/** Stability comparison of two consecutive request bodies (e1 Layer A). */
export function pairStability(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): Record<string, unknown> {
  const sa = a.system as unknown;
  const sb = b.system as unknown;
  const ta = (a.tools as unknown[] | undefined) ?? [];
  const tb = (b.tools as unknown[] | undefined) ?? [];
  const ma = ((a.messages as unknown[] | undefined) ?? []) as Record<string, unknown>[];
  const mb = ((b.messages as unknown[] | undefined) ?? []) as Record<string, unknown>[];
  const k = ma.length;
  const names = (tools: unknown[]): string[] =>
    tools
      .filter((t): t is Record<string, unknown> => typeof t === "object" && t !== null)
      .map((t) => String(t.name));
  const saS = stripCacheAnnotations(sa);
  const sbS = stripCacheAnnotations(sb);
  const maS = ma.map(stripCacheAnnotations) as Record<string, unknown>[];
  const mbS = mb.map(stripCacheAnnotations) as Record<string, unknown>[];
  const prefixMatch = (oldArr: unknown[], newArr: unknown[]): boolean =>
    newArr.length >= oldArr.length && newArr.slice(0, oldArr.length).every((v, i) => v === oldArr[i]);
  return {
    system_order_stable: ser(saS) === ser(sbS),
    system_content_stable: serSorted(saS) === serSorted(sbS),
    tools_order_stable: ser(ta) === ser(tb),
    tools_content_stable: serSorted(ta) === serSorted(tb),
    tools_names_equal: names(ta).join("\u0000") === names(tb).join("\u0000"),
    messages_prefix_parsed_stable: mb.length >= k && prefixMatch(maS, mbS),
    messages_prefix_bytes_stable: mb.length >= k && ser(mbS.slice(0, k)) === ser(maS),
    messages_prefix_raw_stable: mb.length >= k && ser(mb.slice(0, k)) === ser(ma),
    messages_counts: [k, mb.length],
    system_chars: [sa === undefined ? null : ser(sa).length, sb === undefined ? null : ser(sb).length],
    tools_chars: [ser(ta).length, ser(tb).length],
  };
}

export function allStable(pairs: Record<string, unknown>[], ...keys: string[]): boolean {
  return pairs.every((pair) => keys.every((key) => Boolean(pair[key])));
}

// ---------------------------------------------------------------------------
// Byte-identical KV prefix reuse metric (the M1 gate itself)
// ---------------------------------------------------------------------------

/**
 * Longest common prefix of two bodies, in bytes (UTF-8). "Byte-identical
 * prefix reuse" is judged on the exact request bytes the client emits.
 */
export function lcpBytes(a: string, b: string): number {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  const n = Math.min(ab.length, bb.length);
  let i = 0;
  while (i < n && ab[i] === bb[i]) i++;
  return i;
}

export interface ReusePoint {
  turn: number;
  pair: [number, number];
  olderBodyChars: number;
  newerBodyChars: number;
  lcpBytes: number;
  /** Fraction of the OLDER body's bytes reused verbatim at the newer body's head. */
  reuseRatio: number;
  /** True when either adjacent body is a scheduled Sawtooth compaction step. */
  excluded: boolean;
}

/**
 * Per-pair reuse accounting across a trajectory of raw request bodies.
 * `isCompaction[i]` marks body i as a scheduled Sawtooth compaction step;
 * pairs adjacent to such a step are excluded by the gate (they legitimately
 * rewrite the prefix) but still reported.
 */
export function kvPrefixReuse(
  bodies: string[],
  isCompaction: boolean[],
): { points: ReusePoint[]; meanReuse: number } {
  const points: ReusePoint[] = [];
  const included: number[] = [];
  for (let i = 1; i < bodies.length; i++) {
    const excluded = isCompaction[i] || isCompaction[i - 1];
    const lcp = lcpBytes(bodies[i - 1], bodies[i]);
    const ratio = bodies[i - 1].length > 0 ? lcp / Buffer.byteLength(bodies[i - 1], "utf8") : 0;
    points.push({
      turn: i + 1,
      pair: [i - 1, i],
      olderBodyChars: bodies[i - 1].length,
      newerBodyChars: bodies[i].length,
      lcpBytes: lcp,
      reuseRatio: ratio,
      excluded,
    });
    if (!excluded) included.push(ratio);
  }
  const meanReuse =
    included.length > 0
      ? included.reduce((sum, r) => sum + r, 0) / included.length
      : 0;
  return { points, meanReuse };
}

// ---------------------------------------------------------------------------
// Offline 30-turn benchmark trajectory through the real assembler
// ---------------------------------------------------------------------------

export interface CanaryOutcome {
  main_turns: number;
  compaction_turns: number[];
  mean_byte_prefix_reuse: number;
  min_reuse_included: number;
  gate_passed: boolean;
  per_turn: Record<string, number>[];
  prefix_sha256_set: string[];
}

function makeIndex(): RepoIndex {
  return loadRepoIndex((rel: string): string | undefined => {
    if (rel === "AGENTS.md") {
      return [
        "# AGENTS.md (canary fixture)",
        "",
        "future-code v4.1: prefix-locked autonomous development. Keep changes",
        "minimal, verified and deterministic. Never mutate Blocks 0..2.",
      ].join("\n") + "\n";
    }
    if (rel === "MEMORY.md") {
      return "# Canary memory\n- prefix lock is the thread invariant\n";
    }
    return undefined;
  });
}

function makeManifest(): WorkspaceSnapshotManifest {
  // Deterministic literal — no git subprocess in the CI gate.
  return {
    snapshotId: "snap-canary-000000000000",
    headSha: "canary-head-0000000000000000000000000000000000000000",
    dirtyPathsHash: "canary-clean",
    agentsIndexSha: "canary-agents-index",
    capturedAtIso: "2026-01-01T00:00:00.000Z",
  };
}

function makeSpec(): ThreadSpec {
  return {
    threadId: "canary-thread",
    objective: "run the 30-turn prefix-reuse gate",
    workspaceRoot: "/tmp/fc-canary-workspace",
    providerProfile: "universal-gateway",
    modelId: "future-opus-4-6",
    autonomyMode: "unattended-ci",
    budgetLimitUsd: 0.5,
  };
}

const SYSTEM_TEXT = [
  "You are fc-daemon, the v4.1 sovereign brain. You hold a zero-mutation",
  "prefix: Blocks 0..2 are frozen for the life of the thread. Append trajectory",
  "items and a trailing <runtime_delta> tag only. Never rewrite earlier bytes.",
  "Use the primitives below; defer domain schemas to tool_search. Drive edits",
  "through the sandbox with typed scripts via code_orchestrate.",
].join("\n");

/** Six turn-0 primitives (design: <= 6 primitives, rest deferred to tool_search). */
const TOOLS = [
  { name: "read", description: "Read a file from the workspace." },
  { name: "edit", description: "Exact-match string edit of one file." },
  { name: "write", description: "Create or overwrite one file." },
  { name: "bash", description: "Run a short command in the workspace shell." },
  { name: "grep", description: "Search file contents by pattern." },
  { name: "glob", description: "List workspace files matching a pattern." },
];

/**
 * Grow a deterministic 30-turn trajectory; two turns are Sawtooth compactions.
 * Every turn emits a request body — including compaction turns, which collapse
 * history to a checkpoint marker and are excluded (as scheduled) from the gate.
 * Non-compaction turns append message + tool_call + tool_result, mirroring a
 * real agent loop where tool outputs dominate body bytes (so the ~120-byte
 * runtime_delta tail is a negligible share of each body).
 */
function buildTrajectoryBodies(
  blocks: readonly PrefixBlock[],
  trajectory: TurnItem[],
): { bodies: string[]; compaction: boolean[]; perTurn: Record<string, number>[] } {
  const bodies: string[] = [];
  const compaction: boolean[] = [];
  const perTurn: Record<string, number>[] = [];
  const sawtoothTurns = new Set([10, 20]);
  for (let turn = 1; turn <= 30; turn++) {
    if (sawtoothTurns.has(turn)) {
      // Scheduled Sawtooth compaction: history collapses into a checkpoint
      // marker; the immutable blocks + marker + delta still form a valid body.
      // Adjacent pairs are excluded: a compaction legitimately rewrites bytes.
      trajectory.length = 0;
      trajectory.push({
        type: "compaction_marker",
        mode: "sawtooth",
        checkpointId: `chk-${turn}`,
      });
      const delta: RuntimeDelta = {
        turn,
        cwd: "/tmp/fc-canary-workspace",
        budgetUsedPct: Number((turn * 2.5).toFixed(1)),
        openWatches: 0,
        hint: "sawtooth_compaction",
      };
      const body = assembleRequest(blocks, [...trajectory], delta);
      bodies.push(body.body);
      compaction.push(true);
      perTurn.push({
        turn,
        n_messages: 0,
        tools_count: TOOLS.length,
        body_chars: body.body.length,
        sawtooth: 1,
      });
      continue;
    }
    const file = turn % 3 === 0 ? "src/lib.ts" : `src/mod${turn % 4}.ts`;
    trajectory.push({
      type: "message_delta",
      itemId: `u${turn}`,
      text: `Canary instruction turn ${turn}: keep the prefix immutable.`,
    });
    const callId = `c${turn}`;
    const isEdit = turn % 2 === 0;
    trajectory.push({
      type: "tool_call",
      callId,
      tool: isEdit ? "edit" : "read",
      rawArgs: isEdit
        ? { filePath: file, oldString: `v${turn - 1}`, newString: `v${turn}` }
        : { filePath: file, pattern: `canary-${turn}` },
    } satisfies TurnItem);
    trajectory.push({
      type: "tool_result",
      callId,
      exitCode: 0,
      conciseText: [
        `turn ${turn}: ${isEdit ? `patched ${file} to v${turn}` : `read ${file}`}`,
        `  ${file} digest: sha256-canary-body-${String(turn).padStart(3, "0")}-${"x".repeat(80)}`,
        `  matched lines: ${turn} (line ${turn * 3 + 1}, offset ${turn * 7})`,
        "",
        `Edit extends prefix-lock coverage scribe; see spec §4.1 block ${(turn % 3) + 1}.`,
      ].join("\n"),
    } satisfies TurnItem);
    const delta: RuntimeDelta = {
      turn,
      cwd: "/tmp/fc-canary-workspace",
      budgetUsedPct: Number((turn * 2.5).toFixed(1)),
      openWatches: turn % 5,
      hint: turn % 7 === 0 ? "fast_oracle_available" : "steady",
    };
    const body = assembleRequest(blocks, [...trajectory], delta);
    bodies.push(body.body);
    compaction.push(false);
    perTurn.push({
      turn,
      n_messages: trajectory.filter((t) => t.type === "message_delta").length,
      tools_count: TOOLS.length,
      body_chars: body.body.length,
    });
  }
  return { bodies, compaction, perTurn };
}

/** Run the full canary: synthesize, measure, gate. Returns the report. */
export function runCanary(minReuse: number = 0.95): CanaryOutcome {
  const spec = makeSpec();
  const blocks = assembleImmutablePrefix(SYSTEM_TEXT, TOOLS, makeIndex(), makeManifest());
  const trajectory: TurnItem[] = [];
  const { bodies, compaction, perTurn } = buildTrajectoryBodies(blocks, trajectory);
  const { points, meanReuse } = kvPrefixReuse(bodies, compaction);
  const included = points.filter((p) => !p.excluded);
  const minReuseIncluded = included.length > 0 ? Math.min(...included.map((p) => p.reuseRatio)) : 0;
  const gatePassed = meanReuse >= minReuse;
  return {
    main_turns: bodies.length,
    compaction_turns: compaction.map((c, i) => (c ? i + 1 : 0)).filter((t) => t > 0),
    mean_byte_prefix_reuse: Number(meanReuse.toFixed(6)),
    min_reuse_included: Number(minReuseIncluded.toFixed(6)),
    gate_passed: gatePassed,
    per_turn: perTurn,
    prefix_sha256_set: [blocks.map((b) => `${b.label}:${b.sha256}`).join("|")],
  };
}

// ---------------------------------------------------------------------------
// Standalone CI entry point. Node-ESM-safe main detection: `import.meta.main`
// is bun-only, so compare the resolved argv[1] against this module's URL.
// ---------------------------------------------------------------------------

const isMain =
  typeof process !== "undefined" &&
  typeof process.argv[1] === "string" &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMain) {
  const report = runCanary();
  console.log(JSON.stringify(report, null, 2));
  const problems: string[] = [];
  if (report.main_turns < 30) {
    problems.push(`expected >= 30 main turns, got ${report.main_turns}`);
  }
  if (!report.gate_passed) {
    problems.push(
      `byte-identical prefix reuse ${report.mean_byte_prefix_reuse} < 0.95 threshold`,
    );
  }
  if (problems.length > 0) {
    console.error("HARNESS PROBLEMS: " + problems.join("; "));
    process.exit(1);
  }
  process.exit(0);
}
