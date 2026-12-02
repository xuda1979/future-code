/**
 * Queryable, durable state store (migrated from experiments/durable-substrate
 * e1..e7, spec §3.3): the structured replacement for append-only markdown
 * used as a database.
 *
 * Keeps file durability but adds structure: an append log for writers
 * (crash-safe, never a torn line) plus a key index and compaction so reads
 * are O(matched key), not O(file). Torn-write tolerance: a trailing partial
 * line (crash during append) is detected and discarded on load.
 *
 * Domain-free: no ledger semantics live here — callers layer WAL/CAS/lease
 * prefixes on top. No scheduler, no background LLM, no network.
 */
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, openSync, writeSync, closeSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

export function invariant(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

export const STATE_SCHEMA = 1;
const MAX_LOG_BYTES = 8 * 1024 * 1024;
const MAX_RECORDS = 100_000;
/** Compaction rewrites the log to latest-per-key when it exceeds this
 * multiple of its compacted size. */
const COMPACTION_SLACK = 4;

export interface StateRecord {
  key: string;
  value: unknown;
  /** Monotonic logical timestamp; later writes to a key win. */
  seq: number;
  at: string;
}

/** Append-only log line: JSON + newline. A line without a trailing newline
 * is a torn write and is discarded on load. */
function encodeRecord(record: StateRecord): string {
  return JSON.stringify(record) + "\n";
}

function decodeLine(line: string): StateRecord | null {
  if (line.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(line) as StateRecord;
    if (typeof parsed.key !== "string" || typeof parsed.seq !== "number" || !Number.isFinite(parsed.seq)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export class StateStore {
  private readonly logPath: string;
  private latest = new Map<string, StateRecord>();
  private seq = 0;
  /** Signature of the log as last read or written by this instance; used to
   * skip reloads when no other writer touched it. */
  private loaded: string | null = null;

  constructor(directory: string, name: string) {
    invariant(typeof directory === "string" && directory.length > 0, "invalid store directory");
    invariant(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name), "invalid store name");
    this.logPath = join(directory, `${name}.log`);
    this.loadLog();
  }

  /** Re-read the log when another writer (process or instance) changed it.
   * The log is the authority: a controller that was superseded must see the
   * newer owner's record rather than its own stale copy. Stat-guarded, so a
   * no-change refresh is one syscall. */
  refresh(): void {
    const signature = this.signature();
    if (this.loaded !== null && signature === this.loaded) return;
    this.loadLog();
  }

  private loadLog(): void {
    this.latest.clear();
    this.seq = 0;
    if (existsSync(this.logPath)) {
      const raw = readFileSync(this.logPath, "utf8");
      invariant(Buffer.byteLength(raw) <= MAX_LOG_BYTES, "state log exceeds byte bound");
      let torn = false;
      if (!raw.endsWith("\n")) torn = true; // crash during append: drop the partial tail
      const lines = (torn ? raw.slice(0, raw.lastIndexOf("\n") + 1) : raw).split("\n");
      for (const line of lines) {
        const record = decodeLine(line);
        if (record === null) continue;
        const existing = this.latest.get(record.key);
        if (existing === undefined || record.seq > existing.seq) this.latest.set(record.key, record);
        if (record.seq > this.seq) this.seq = record.seq;
      }
      if (torn) this.persist(); // heal the log so the next writer starts clean
    }
    this.loaded = this.signature();
  }

  private signature(): string {
    try {
      if (!existsSync(this.logPath)) return "";
      const s = statSync(this.logPath);
      return `${s.size}:${s.mtimeMs}`;
    } catch {
      return "";
    }
  }

  /** Write a key. O(1) index update + one append; later writes win. */
  put(key: string, value: unknown): StateRecord {
    invariant(typeof key === "string" && key.length > 0 && key.length <= 256 && !key.includes("\n"), "invalid state key");
    const record: StateRecord = { key, value, seq: ++this.seq, at: new Date().toISOString() };
    const line = encodeRecord(record);
    invariant(Buffer.byteLength(line) <= 64 * 1024, "state record exceeds per-record bound");
    mkdirSync(dirname(this.logPath), { recursive: true });
    appendSync(this.logPath, line);
    this.latest.set(key, record);
    this.loaded = this.signature();
    if (this.logBytes() > COMPACTION_SLACK * this.compactedBytes()) this.compact();
    return record;
  }

  /** Latest record for a key, or undefined. O(1). */
  get(key: string): unknown {
    return this.latest.get(key)?.value;
  }

  has(key: string): boolean { return this.latest.has(key); }

  /** Latest records for all keys matching a prefix. O(keys) in the index,
   * not O(file) — a frontier-gate hoist keeps the trailing bound constant. */
  prefix(prefix: string): StateRecord[] {
    invariant(prefix.length >= 0, "invalid prefix");
    const matches: StateRecord[] = [];
    for (const [key, record] of this.latest) if (key.startsWith(prefix)) matches.push(record);
    return matches.sort((a, b) => a.seq - b.seq);
  }

  /** All latest records. */
  all(): StateRecord[] {
    return [...this.latest.values()].sort((a, b) => a.seq - b.seq);
  }

  size(): number { return this.latest.size; }

  /** Rewrite the log to latest-per-key. Crash-safe via temp + rename. */
  compact(): void {
    const body = this.all().map(encodeRecord).join("");
    invariant(Buffer.byteLength(body) <= MAX_LOG_BYTES, "compacted log exceeds byte bound");
    this.persist();
  }

  private persist(): void {
    invariant(this.latest.size <= MAX_RECORDS, "state store exceeds record bound");
    const body = this.all().map(encodeRecord).join("");
    mkdirSync(dirname(this.logPath), { recursive: true });
    const temp = `${this.logPath}.${process.pid}.tmp`;
    writeFileSync(temp, body, "utf8");
    renameSync(temp, this.logPath);
  }

  private logBytes(): number {
    try { return existsSync(this.logPath) ? readFileSync(this.logPath).byteLength : 0; }
    catch { return 0; }
  }

  private compactedBytes(): number {
    return Buffer.byteLength(this.all().map(encodeRecord).join(""));
  }
}

function appendSync(path: string, text: string): void {
  const fd = openSync(path, existsSync(path) ? "a" : "w");
  try { writeSync(fd, text); } finally { closeSync(fd); }
}
