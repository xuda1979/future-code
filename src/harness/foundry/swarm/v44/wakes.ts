/**
 * v4.4 §5.1/§5.2 gap-safe event wakes (Erratum D).
 *
 * `SessionJournal` commit sequences can have GAPS. A wake must fire when
 * `committedSeq > afterSeq` and never on `committedSeq === afterSeq + 1`, so a
 * gapped cursor never wedges. Grant wakes use `currentRevision > afterRevision`.
 *
 * On restart we must not scan the whole journal to decide whether a parked task
 * is ready. `subject_high_water(subject_kind, subject_id, last_seq)` is updated
 * atomically in the SAME SQLite transaction as the journal/grant commit, so a
 * lookup is O(1). When a task parks, the same transaction checks the high water:
 * if the trigger already committed, the task transitions directly to ready
 * post-commit. For an `any` wake, the registration is consumed exactly once via
 * a fenced status compare-and-set, so simultaneous triggers produce one
 * transition.
 */
import { invariant } from "../../kernel.ts";
import { compareCounter, counterGt, decodeCounter, decodeWakeCondition, encodeCounter, type Counter, type WakeAtom, type WakeCondition } from "./wire.ts";
import type { WriterDb } from "./writer.ts";

export const SUBJECT_KINDS = ["job", "grant", "evidence", "capability"] as const;
export type SubjectKind = (typeof SUBJECT_KINDS)[number];

export interface ParkRegistration {
  /** Unique per parked logical task instance. */
  parkId: string;
  thread: string;
  blockerId: string;
  wake: WakeCondition;
}

export function installWakeTables(db: WriterDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS subject_high_water(
      subject_kind TEXT NOT NULL, subject_id TEXT NOT NULL, last_seq INTEGER NOT NULL,
      PRIMARY KEY(subject_kind, subject_id));
    CREATE TABLE IF NOT EXISTS parked_tasks(
      park_id TEXT PRIMARY KEY, thread TEXT NOT NULL, blocker_id TEXT NOT NULL,
      wake TEXT NOT NULL, status TEXT NOT NULL,      -- parked | ready | consumed
      created REAL NOT NULL, ready_at REAL);
    CREATE INDEX IF NOT EXISTS parked_tasks_status ON parked_tasks(status);
    -- The registration's per-atom baselines: the cursor a wake compares against.
    CREATE TABLE IF NOT EXISTS parked_baselines(
      park_id TEXT NOT NULL, atom TEXT NOT NULL, subject_kind TEXT NOT NULL,
      subject_id TEXT NOT NULL, baseline INTEGER NOT NULL, PRIMARY KEY(park_id, atom));`);
}

/** Raise a subject's high water inside the caller's transaction. Idempotent;
 * a lower seq never lowers the mark. */
export function raiseHighWater(db: WriterDb, kind: SubjectKind, subjectId: string, seq: Counter): void {
  invariant(typeof subjectId === "string" && subjectId.length > 0, "subject id required");
  const row = db.prepare("SELECT last_seq FROM subject_high_water WHERE subject_kind=? AND subject_id=?")
    .get(kind, subjectId);
  const prior = row ? decodeCounter(String(row.last_seq)) : (0n as Counter);
  if (compareCounter(seq, prior) <= 0) return;
  db.prepare(`INSERT INTO subject_high_water(subject_kind,subject_id,last_seq) VALUES(?,?,?)
    ON CONFLICT(subject_kind,subject_id) DO UPDATE SET last_seq=excluded.last_seq`)
    .run(kind, subjectId, Number(seq));
}

export function highWater(db: WriterDb, kind: SubjectKind, subjectId: string): Counter {
  const row = db.prepare("SELECT last_seq FROM subject_high_water WHERE subject_kind=? AND subject_id=?")
    .get(kind, subjectId);
  return row ? decodeCounter(String(row.last_seq)) : (0n as Counter);
}

function atomSubject(atom: WakeAtom): { kind: SubjectKind; id: string } | null {
  if (atom.kind === "job") return { kind: "job", id: atom.jobKey };
  if (atom.kind === "grant") return { kind: "grant", id: atom.scopeId };
  if (atom.kind === "evidence" || atom.kind === "capability") return { kind: atom.kind, id: atom.subjectId };
  return null;
}
function atomBaseline(atom: WakeAtom): Counter {
  if (atom.kind === "timer") return 0n as Counter;
  if (atom.kind === "grant") return atom.afterRevision;
  return atom.afterSeq;
}

/** True when a single atom's trigger has already committed at/after its
 * baseline. Timer atoms never self-trigger (they are scheduled, not eventful). */
export function atomSatisfied(db: WriterDb, atom: WakeAtom): boolean {
  const subject = atomSubject(atom);
  if (subject === null) return false;
  // Gap-safe: fire on > baseline, never on baseline + 1.
  return counterGt(highWater(db, subject.kind, subject.id), atomBaseline(atom));
}

/** True when the whole condition has already committed (an `any` fires on the
 * first satisfied atom). */
export function wakeSatisfied(db: WriterDb, wake: WakeCondition): boolean {
  if (wake.kind === "any") return wake.of.some(atom => atomSatisfied(db, atom));
  return atomSatisfied(db, wake);
}

/**
 * Register a park. When the trigger already committed, the task transitions
 * directly to ready after commit; otherwise it remains parked. Uses a fenced
 * status compare-and-set so exactly one consumer wins simultaneous triggers.
 * Returns whether the task became ready immediately.
 */
export function parkTask(db: WriterDb, reg: ParkRegistration, nowMs: number, wakeJson: string): boolean {
  invariant(typeof reg.parkId === "string" && reg.parkId.length > 0, "park needs a parkId");
  const already = wakeSatisfied(db, reg.wake);
  const atoms = reg.wake.kind === "any" ? reg.wake.of : [reg.wake];
  const insertAtom = db.prepare("INSERT INTO parked_baselines(park_id,atom,subject_kind,subject_id,baseline) VALUES(?,?,?,?,?)");
  atoms.forEach((atom, i) => {
    const subject = atomSubject(atom);
    if (subject === null) return;
    insertAtom.run(reg.parkId, String(i), subject.kind, subject.id, Number(atomBaseline(atom)));
  });
  db.prepare(`INSERT INTO parked_tasks(park_id,thread,blocker_id,wake,status,created,ready_at)
    VALUES(?,?,?,?,?,?,?)`)
    .run(reg.parkId, reg.thread, reg.blockerId, wakeJson, already ? "ready" : "parked", nowMs,
      already ? nowMs : null);
  return already;
}

/**
 * Fenced wake consumption: mark a parked task ready/consumed exactly once.
 * Returns true only for the single caller that wins the compare-and-set, so
 * simultaneous triggers (or repeated high-water ticks) produce one transition.
 */
export function consumeWake(db: WriterDb, parkId: string, nowMs: number): boolean {
  // status='parked' -> 'ready' is the guarded transition; a row already in
  // ready/consumed is a no-op for every later caller.
  const changes = db.prepare("UPDATE parked_tasks SET status='ready',ready_at=? WHERE park_id=? AND status='parked'")
    .run(nowMs, parkId) as { changes?: number };
  return Number(changes?.changes ?? 0) === 1;
}

/** Mark a consumed registration terminal (after the task actually resumes). */
export function finishPark(db: WriterDb, parkId: string): void {
  db.prepare("UPDATE parked_tasks SET status='consumed' WHERE park_id=?").run(parkId);
}

/** Scan parked tasks whose high water now satisfies them. Bounded and
 * index-backed; returns the park ids that were flipped to ready this call. */
export function readyParks(db: WriterDb, nowMs: number, limit = 1000): string[] {
  invariant(Number.isSafeInteger(limit) && limit > 0 && limit <= 10_000, "invalid ready-park limit");
  const rows = db.prepare("SELECT park_id,blocker_id,wake FROM parked_tasks WHERE status='parked' ORDER BY created LIMIT ?")
    .all(limit) as { park_id: string; blocker_id: string; wake: string }[];
  const flipped: string[] = [];
  for (const row of rows) {
    // Re-validate at the persistence boundary: counters come back as strings
    // and must be re-decoded to bigint before comparison.
    const wake = decodeWakeCondition(JSON.parse(row.wake));
    if (!wakeSatisfied(db, wake)) continue;
    if (consumeWake(db, row.park_id, nowMs)) flipped.push(row.park_id);
  }
  return flipped;
}

/** Internal consistency: encode/decode a counter for JSON persistence. */
export function persistCounter(c: Counter): string { return encodeCounter(c); }
