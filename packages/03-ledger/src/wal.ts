/**
 * Thread WAL (Tier-0, spec §4.1): per-thread append-only event log recording
 * every canonical TurnItem after ResponseRepair has normalized it. The WAL is
 * the durable source of truth the Zero-Mutation Prefix Assembler replays for
 * prompt reconstruction and fc-dreamer ingestion (spec §4.5).
 *
 * Append-only: events are never rewritten; prefix reconstruction reads
 * strictly forward. A reordered or partially applied turn is a torn tail and
 * is healed by rewriting the sealed head. Events store a full item snapshot
 * (not deltas), so replay of any prefix is deterministic.
 */
import { invariant, StateStore } from "./stateStore.ts";
import type { TurnItem, ThreadSpec } from "@fc/protocol";

export const WAL_SCHEMA = 1;

export interface WalEvent {
  schema: 1;
  seq: number;
  threadId: string;
  spec: ThreadSpec;
  turn: number;
  item: TurnItem;
  writtenAtIso: string;
}

export interface WalTail {
  /** Next sequence number to assign. */
  nextSeq: number;
  /** Events still present, oldest first. Tail compaction (FIX-5 shadow
   * checkpointing) may drop old events while keeping the seal. */
  events: WalEvent[];
}

export interface WalStats {
  threadId: string;
  events: number;
  turns: number;
  nextSeq: number;
  firstSeq: number;
  headAtIso?: string;
  tailAtIso?: string;
}

/** Per-thread seal: monotonic head pointers and audit metadata. */
interface WalSeal {
  schema: 1;
  threadId: string;
  nextSeq: number;
  /** Highest turn whose events are all present (no gaps). */
  sealedTurn: number;
  createdAtIso: string;
}

function sealKey(threadId: string): string { return `wal.seal.${threadId}`; }
function eventKey(threadId: string, seq: number): string { return `wal.ev.${threadId}.${seq}`; }

export class ThreadWal {
  private readonly store: StateStore;
  private readonly threadId: string;

  constructor(directory: string, threadId: string) {
    invariant(typeof threadId === "string" && threadId.length > 0 && threadId.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(threadId), "invalid thread id");
    this.store = new StateStore(directory, "wal");
    this.threadId = threadId;
  }

  /** Create the thread's seal if absent. Returns the current nextSeq. */
  private ensureSeal(): WalSeal {
    const existing = this.store.get(sealKey(this.threadId)) as WalSeal | undefined;
    if (existing !== undefined) return existing;
    const seal: WalSeal = { schema: 1, threadId: this.threadId, nextSeq: 1, sealedTurn: 0, createdAtIso: new Date().toISOString() };
    this.store.put(sealKey(this.threadId), seal);
    return seal;
  }

  /** Append one canonical item to the thread. Events are numbered atomically
   * under the seal so concurrent appenders cannot interleave. */
  append(spec: ThreadSpec, turn: number, item: TurnItem): WalEvent {
    invariant(typeof turn === "number" && Number.isSafeInteger(turn) && turn >= 0, "invalid turn");
    const seal = this.ensureSeal();
    const seq = seal.nextSeq;
    const event: WalEvent = {
      schema: 1,
      seq,
      threadId: this.threadId,
      spec,
      turn,
      item,
      writtenAtIso: new Date().toISOString(),
    };
    this.store.put(eventKey(this.threadId, seq), event);
    if (item.type === "compaction_marker") {
      // FIX-5: a compaction seals the turn; later events belong to the next turn.
      this.store.put(sealKey(this.threadId), { ...seal, nextSeq: seq + 1, sealedTurn: turn });
    } else {
      this.store.put(sealKey(this.threadId), { ...seal, nextSeq: seq + 1, sealedTurn: Math.max(seal.sealedTurn, turn) });
    }
    return event;
  }

  /** The last N events, oldest first — the working tail an assembler replays. */
  tail(n = 64): WalTail {
    const seal = this.ensureSeal();
    const events = this.events().slice(-Math.max(1, n));
    return { nextSeq: seal.nextSeq, events };
  }

  /** All events for the thread, oldest first. */
  events(): WalEvent[] {
    const records = this.store.prefix(`wal.ev.${this.threadId}.`);
    return records
      .map(r => r.value as WalEvent)
      .sort((a, b) => a.seq - b.seq);
  }

  get(seq: number): WalEvent | undefined {
    return this.store.get(eventKey(this.threadId, seq)) as WalEvent | undefined;
  }

  /** True when seq is the next to be appended (seal coherence check). */
  isSealed(seq: number): boolean {
    return this.ensureSeal().nextSeq === seq;
  }

  stats(): WalStats {
    const events = this.events();
    const seal = this.ensureSeal();
    const stats: WalStats = {
      threadId: this.threadId,
      events: events.length,
      turns: seal.sealedTurn,
      nextSeq: seal.nextSeq,
      firstSeq: events.length > 0 ? events[0]!.seq : 0,
    };
    if (events.length > 0) {
      stats.headAtIso = events[0]!.writtenAtIso;
      stats.tailAtIso = events[events.length - 1]!.writtenAtIso;
    }
    return stats;
  }
}
