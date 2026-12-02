/**
 * fc-daemon JSON-RPC Lite lifecycle (spec §4.1)
 * packages/07-brain/daemon.ts
 *
 * Newline-delimited JSON over stdio (locally) or a mutually authenticated
 * WebSocket/SSH stream (remotely). Lifecycle:
 *
 *   thread.start(ThreadSpec) -> thread_started
 *   thread.abort()           -> thread_aborted
 *   turn.apply(turnIdx)      -> turn_applied
 *   thread.items()           -> item events (streaming TurnItem)
 *   thread.handoff()         -> thread_handed_off
 *
 * The daemon wires the immutable prefix blocks built by the SpeculativeBoot
 * and appends each realized TurnItem through the Zero-Mutation Prefix
 * Assembler, so every provider request in the thread reuses the identical
 * byte prefix (KV-cache hit), with dynamics only in the trailing
 * <runtime_delta> tag.
 */
import type { ThreadSpec, TurnItem, WorkspaceSnapshotManifest } from "@fc/protocol";
import type { HandsReadyLatch } from "@fc/sandbox";
import { invariant } from "@fc/ledger";
import {
  assembleRequest,
  serializeRuntimeDelta,
  type PrefixBlock,
  type RuntimeDelta,
} from "./prefix-assembler.ts";
import { FcDaemonSpeculativeBoot, HANDS_LATCH_TIMEOUT_MS } from "./speculative-boot.ts";
import { repairRawArgs, recoverFragmentedFrame } from "./response-repair.ts";

export type RpcRequest =
  | { method: "thread.start"; id: number; params: { spec: ThreadSpec } }
  | { method: "thread.abort"; id: number; params: { threadId: string } }
  | { method: "turn.apply"; id: number; params: { threadId: string; turn: number } }
  | { method: "thread.items"; id: number; params: { threadId: string } }
  | { method: "thread.handoff"; id: number; params: { threadId: string } };

export type RpcResponse =
  | { id: number; ok: true; result: { threadId: string; snapshotId: string } }
  | { id: number; ok: true; result: { item: TurnItem } }
  | { id: number; ok: true; result: Record<string, unknown> }
  | { id: number; ok: false; error: { code: number; message: string } };

/** Accumulates append-only trajectory items for one thread. */
export class ThreadTrajectory {
  private readonly items: TurnItem[] = [];
  private readonly deltas: RuntimeDelta[] = [];

  append(item: TurnItem): void {
    this.items.push(item);
  }

  recordDelta(delta: RuntimeDelta): void {
    this.deltas.push(delta);
  }

  /** Latest runtime delta for this thread (or the boot's turn-1 delta). */
  latestDelta(fallback: RuntimeDelta): RuntimeDelta {
    return this.deltas.length > 0 ? this.deltas[this.deltas.length - 1] : fallback;
  }

  get size(): number {
    return this.items.length;
  }

  itemsSnapshot(): readonly TurnItem[] {
    return this.items;
  }
}

/** Concrete fc-daemon thread handle: binds a spec, its speculative boot, and
 * an append-only trajectory into the JSON-RPC Lite lifecycle. */
export class FcDaemon implements ThreadHandleLike {
  readonly threadId: string;
  readonly spec: ThreadSpec;
  readonly manifest: WorkspaceSnapshotManifest;
  readonly latch: HandsReadyLatch;
  readonly boot: FcDaemonSpeculativeBoot;
  private readonly trajectory: ThreadTrajectory;
  private aborted = false;
  private handedOff = false;

  constructor(
    spec: ThreadSpec,
    systemText: string,
    tools: ConstructorParameters<typeof FcDaemonSpeculativeBoot>[2],
    repoIndex?: ConstructorParameters<typeof FcDaemonSpeculativeBoot>[3],
  ) {
    this.spec = spec;
    this.threadId = spec.threadId;
    this.boot = new FcDaemonSpeculativeBoot(spec, systemText, tools, repoIndex);
    this.manifest = this.boot.initialManifest;
    this.latch = this.boot.latch;
    this.trajectory = new ThreadTrajectory();
  }

  /** thread.start -> thread_started (speculative Turn-1 stream already open). */
  start(): { threadId: string; snapshotId: string } {
    invariant(!this.handedOff, "thread already handed off");
    invariant(specHasObjective(this.spec), "thread.start requires an objective");
    return { threadId: this.threadId, snapshotId: this.manifest.snapshotId };
  }

  /** thread.abort -> thread_aborted (ceases all streaming and tool waits). */
  abort(): { threadId: string } {
    this.aborted = true;
    return { threadId: this.threadId };
  }

  get isAborted(): boolean {
    return this.aborted;
  }

  /** Attach Hands with the actual sandbox manifest (Track B). */
  attachHands(actualManifest: WorkspaceSnapshotManifest): void {
    this.boot.attachHands(actualManifest);
  }

  /** FIX-4 gate for 05-tools: abort mutating calls on HEAD drift. */
  mismatchDelta(): RuntimeDelta | null {
    return this.boot.mismatchDelta();
  }

  /** Wait for Hands to be ready before executing a tool call. */
  waitHands(): Promise<WorkspaceSnapshotManifest | null> {
    return Promise.race([
      this.latch.wait(HANDS_LATCH_TIMEOUT_MS),
      new Promise<null>((resolve) => {
        if (this.aborted) resolve(null);
      }),
    ]);
  }

  /** Record one canonical TurnItem (post-ResponseRepair) into the WAL path. */
  record(item: TurnItem): void {
    invariant(!this.aborted, "cannot record into an aborted thread");
    this.trajectory.append(item);
  }

  /** Assemble the current outbound body with the frozen prefix + tail delta. */
  assembleBody(delta: RuntimeDelta): { body: string; prefixSha256: string } {
    const { body, prefixSha256 } = assembleRequest(this.boot.blocks, this.trajectory.itemsSnapshot(), delta);
    return { body, prefixSha256 };
  }

  /** Normalize a raw model tool-call frame via ResponseRepair pre-WAL. */
  repairFrame(raw: string): ReturnType<typeof repairRawArgs> {
    return repairRawArgs(raw);
  }

  /** ProviderRecovery resync on fragmented frames. */
  recoverFrame(raw: string): ReturnType<typeof recoverFragmentedFrame> {
    return recoverFragmentedFrame(raw);
  }

  /** Track A: open the streaming Turn-1 request (empty trajectory prefix). */
  openLlmStream(): Promise<AsyncIterable<TurnItem>> {
    return this.boot.openLlmStream();
  }

  /** handoff: mark the thread as handed off to a downstream consumer. */
  handoff(): void {
    invariant(!this.aborted, "cannot hand off an aborted thread");
    this.handedOff = true;
  }

  /** Run an event; returns the response frame. */
  dispatch(req: RpcRequest): RpcResponse {
    if (req.method === "thread.start") {
      const started = this.start();
      return { id: req.id, ok: true, result: started };
    }
    if (req.method === "thread.abort") {
      return { id: req.id, ok: true, result: this.abort() };
    }
    if (req.method === "turn.apply") {
      if (req.params.threadId !== this.threadId) return rpcError(req.id, 404, "unknown thread");
      return { id: req.id, ok: true, result: { turn: req.params.turn, applied: true } };
    }
    if (req.method === "thread.items") {
      if (req.params.threadId !== this.threadId) return rpcError(req.id, 404, "unknown thread");
      const items = this.trajectory.itemsSnapshot();
      const latest = items[items.length - 1];
      if (latest === undefined) return rpcError(req.id, 404, "no items yet");
      return { id: req.id, ok: true, result: { item: latest } };
    }
    if (req.method === "thread.handoff") {
      if (req.params.threadId !== this.threadId) return rpcError(req.id, 404, "unknown thread");
      this.handedOff = true;
      invariant(!this.aborted, "cannot hand off an aborted thread");
      return { id: req.id, ok: true, result: { handedOff: true } };
    }
    return rpcError(req.id, -32601, "method not found");
  }

  get isHandedOff(): boolean {
    return this.handedOff;
  }
}

export interface ThreadHandleLike {
  threadId: string;
  spec: ThreadSpec;
  manifest: WorkspaceSnapshotManifest;
  latch: HandsReadyLatch;
  openLlmStream(): Promise<AsyncIterable<TurnItem>>;
  handoff(): void;
}

/** Parse one newline-delimited JSON-RPC request frame. */
export function parseRequest(line: string): RpcRequest | null {
  if (typeof line !== "string" || line.trim() === "") return null;
  try {
    const parsed = JSON.parse(line) as { method?: unknown; id?: unknown; params?: unknown };
    if (typeof parsed.method !== "string" || typeof parsed.id !== "number") return null;
    return parsed as RpcRequest;
  } catch {
    return null;
  }
}

export function serializeResponse(res: RpcResponse): string {
  return JSON.stringify(res) + "\n";
}

function specHasObjective(spec: ThreadSpec): boolean {
  return typeof spec.objective === "string" && spec.objective.trim().length > 0;
}

function rpcError(id: number, code: number, message: string): RpcResponse {
  return { id, ok: false, error: { code, message } };
}

/** Full daemon: owns a map of threads keyed by threadId. */
export class FcDaemonServer {
  private readonly threads = new Map<string, FcDaemon>();
  private readonly makeThread: (spec: ThreadSpec) => FcDaemon;

  constructor(
    makeThread: (spec: ThreadSpec) => FcDaemon,
  ) {
    this.makeThread = makeThread;
  }

  /** thread.start for a new spec. */
  createThread(spec: ThreadSpec): FcDaemon {
    const daemon = this.makeThread(spec);
    this.threads.set(spec.threadId, daemon);
    return daemon;
  }

  get(threadId: string): FcDaemon | undefined {
    return this.threads.get(threadId);
  }

  /** Consume one line of JSON-RPC Lite input. */
  handle(line: string): string[] {
    const req = parseRequest(line);
    if (req === null) return [serializeResponse({ id: 0, ok: false, error: { code: -32700, message: "parse error" } })];
    const responses: string[] = [];
    if (req.method === "thread.start") {
      const daemon = this.threads.get(req.params.spec.threadId);
      if (daemon !== undefined) {
        responses.push(serializeResponse(daemon.dispatch(req)));
        return responses;
      }
      const created = this.createThread(req.params.spec);
      responses.push(serializeResponse(created.dispatch(req)));
      return responses;
    }
    if (req.method === "thread.abort" || req.method === "turn.apply" || req.method === "thread.items" || req.method === "thread.handoff") {
      const daemon = this.threads.get(req.params.threadId);
      if (daemon === undefined) {
        responses.push(serializeResponse(rpcError(req.id, 404, "unknown thread")));
        return responses;
      }
      responses.push(serializeResponse(daemon.dispatch(req)));
      return responses;
    }
    responses.push(serializeResponse(rpcError(req.id, -32601, "method not found")));
    return responses;
  }

  /** Serialize a zero-mutation prefix tag for the test gate. */
  static runtimeDeltaTag(d: RuntimeDelta): string {
    return serializeRuntimeDelta(d);
  }
}
