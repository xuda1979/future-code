/**
 * Latch-Synchronized Speculative Turn-1 Boot (spec §4.1 FIX-4)
 * packages/07-brain/speculative-boot.ts
 *
 * Client sends thread.start(ThreadSpec):
 *   1. fc-daemon computes WorkspaceSnapshotManifest in < 15 ms from local
 *      metadata (git rev-parse HEAD, git status --porcelain, AGENTS.md +
 *      MEMORY.md hash) and creates an unresolved HandsReadyLatch.
 *   2. Track A (Brain): immediately assembles immutable prefix blocks 0..2 +
 *      objective and opens the streaming LLM request (Turn 1).
 *   3. Track B (Hands): spawns/attaches the sandbox, then resolves the latch
 *      with the actual manifest.
 *
 * When Turn 1 emits its first tool call, 05-tools awaits
 * HandsReadyLatch.wait(15_000). If actualManifest.headSha !== the manifest the
 * model was given, mutating calls abort without executing and return
 * `<runtime_delta workspace_mismatch="true" actual_head="..." />` so the model
 * re-reads before mutating.
 *
 * `captureManifest` is synchronous-and-fast by contract (< 15 ms), matching
 * the startup acceptance gate (speculative Turn-1 p50 TTFT >= 50% lower than
 * sequential sandbox-then-inference).
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ThreadSpec, TurnItem, WorkspaceSnapshotManifest } from "@fc/protocol";
import type { HandsReadyLatch } from "@fc/sandbox";
import { SandboxHandsReadyLatch } from "@fc/sandbox";
import { invariant } from "@fc/ledger";
import {
  assembleImmutablePrefix,
  assembleRequest,
  loadRepoIndex,
  type PrefixBlock,
  type RepoIndex,
  type RuntimeDelta,
  type ToolDefinition,
} from "./prefix-assembler.ts";

export const HANDS_LATCH_TIMEOUT_MS = 15_000;

export interface ManifestProbe {
  headSha: string;
  dirtyPathsHash: string;
  agentsIndexSha: string;
}

/**
 * Compute the WorkspaceSnapshotManifest in < 15 ms from local metadata only.
 * `probe` lets tests stub the filesystem/git; by default git is invoked once
 * per probe call.
 */
export function captureManifest(
  workspaceRoot: string,
  probe: {
    revParseHead?: () => string;
    statusPorcelain?: () => string;
    readOptional?: (p: string) => string | undefined;
  } = {},
): WorkspaceSnapshotManifest {
  const t0 = performance.now();
  const readOptional =
    probe.readOptional ??
    ((p: string): string | undefined => {
      try {
        return readFileSync(join(workspaceRoot, p), "utf8");
      } catch {
        return undefined;
      }
    });
  const headSha = (
    probe.revParseHead !== undefined
      ? probe.revParseHead().trim()
      : (() => {
          try {
            return execFileSync("git", ["rev-parse", "HEAD"], {
              cwd: workspaceRoot,
              encoding: "utf8",
            }).trim();
          } catch {
            return "not-a-git-repo";
          }
        })()
  );
  const dirty =
    probe.statusPorcelain?.() ??
    (() => {
      try {
        return execFileSync("git", ["status", "--porcelain"], {
          cwd: workspaceRoot,
          encoding: "utf8",
        });
      } catch {
        return "";
      }
    })();
  const agentsIndex = createHash("sha256")
    .update(readOptional("AGENTS.md") ?? "", "utf8")
    .update(readOptional("MEMORY.md") ?? "", "utf8")
    .digest("hex");
  const manifest: WorkspaceSnapshotManifest = {
    snapshotId: `snap-${headSha}-${agentsIndex.slice(0, 12)}`,
    headSha,
    dirtyPathsHash: createHash("sha256").update(dirty, "utf8").digest("hex"),
    agentsIndexSha: agentsIndex,
    capturedAtIso: new Date().toISOString(),
  };
  const elapsed = performance.now() - t0;
  // The < 15 ms target is a gate-metric design constraint, not a runtime
  // fault: git exec on a cold node JIT can cross it without a sandbox spawn.
  // Warn (observable, never crashes the daemon) so operators and the startup
  // gate can measure p50, while a grossly pathological capture still surfaces.
  if (elapsed >= 15) {
    console.warn(`[fc-daemon] captureManifest slow: ${elapsed.toFixed(2)} ms (budget 15 ms)`);
  }
  captureLastMs = elapsed;
  return manifest;
}

/**
 * Diagnostic: wall-clock ms of the most recent manifest capture (0 if none).
 * Module-level mutable (not a function-namespace merge, which node strip-only
 * mode rejects).
 */
export let captureLastMs = 0;

export interface SpeculativeBoot {
  /** Manifest handed to the model in Block 2 (Track A's frozen picture). */
  readonly initialManifest: WorkspaceSnapshotManifest;
  /** Frozen Blocks 0..2 shared byte-for-byte by every request in this thread. */
  readonly blocks: readonly PrefixBlock[];
  /** Unresolved until Hands resolves; tools await this before mutating. */
  readonly latch: HandsReadyLatch;
  /** Track A: open the streaming Turn-1 request immediately. */
  openLlmStream(): Promise<AsyncIterable<TurnItem>>;
  /** Track B: Hands resolves the latch with the actual sandbox manifest. */
  attachHands(actualManifest: WorkspaceSnapshotManifest): void;
  /** Track B's actual manifest once Hands has resolved (null before). */
  readonly actualManifest: WorkspaceSnapshotManifest | null;
  /**
   * FIX-4 gate: run from 05-tools before every mutating call once the latch is
   * resolved. Returns a workspace_mismatch RuntimeDelta when the sandbox saw a
   * different HEAD than the model's Block 2 manifest, so callers abort.
   */
  mismatchDelta(): RuntimeDelta | null;
}

/** Concrete fc-daemon speculative boot. */
export class FcDaemonSpeculativeBoot implements SpeculativeBoot {
  readonly initialManifest: WorkspaceSnapshotManifest;
  readonly blocks: readonly PrefixBlock[];
  readonly latch: HandsReadyLatch;
  readonly spec: ThreadSpec;
  private actual: WorkspaceSnapshotManifest | null = null;

  constructor(
    spec: ThreadSpec,
    systemText: string,
    tools: readonly ToolDefinition[],
    repoIndex?: RepoIndex,
    initialManifest?: WorkspaceSnapshotManifest,
    latch?: HandsReadyLatch,
  ) {
    this.spec = spec;
    this.initialManifest = initialManifest ?? captureManifest(spec.workspaceRoot);
    const index = repoIndex ?? loadRepoIndex((rel) => readOptional(spec.workspaceRoot, rel));
    this.blocks = assembleImmutablePrefix(systemText, tools, index, this.initialManifest);
    this.latch = latch ?? new SandboxHandsReadyLatch();
  }

  openLlmStream(): Promise<AsyncIterable<TurnItem>> {
    const req = assembleRequest(this.blocks, [], this.turnOneDelta());
    return Promise.resolve(
      (async function* () {
        yield { type: "message_delta", itemId: "turn-1", text: req.body } as TurnItem;
      })(),
    );
  }

  attachHands(actualManifest: WorkspaceSnapshotManifest): void {
    // FIX-4 latches fire once: the first Hands resolution is authoritative.
    // A second attach must not retract a detected drift, or mismatchDelta()
    // (this.actual) would disagree with latch.wait() callers (first manifest).
    if (this.actual !== null) return;
    this.actual = actualManifest;
    (this.latch as { resolve(m: WorkspaceSnapshotManifest): void }).resolve(actualManifest);
  }

  get actualManifest(): WorkspaceSnapshotManifest | null {
    return this.actual;
  }

  mismatchDelta(): RuntimeDelta | null {
    if (this.actual === null) return null; // Hands not up yet: hold, don't abort
    if (this.actual.headSha === this.initialManifest.headSha) return null;
    return {
      turn: 1,
      cwd: this.spec.workspaceRoot,
      workspaceMismatch: this.actual.headSha,
    };
  }

  private turnOneDelta(): RuntimeDelta {
    return {
      turn: 1,
      cwd: this.spec.workspaceRoot,
      budgetUsedPct: 0,
      openWatches: 0,
      hint: "speculative_turn_1",
    };
  }
}

function readOptional(workspaceRoot: string, p: string): string | undefined {
  try {
    return readFileSync(join(workspaceRoot, p), "utf8");
  } catch {
    return undefined;
  }
}
