/**
 * backlog — the three strictly separated views over one event store.
 *
 * Gap: a single shared "notebook" either distracts workers (they read every
 * deferred idea and chase it) or hides genuinely useful prior diagnoses (each
 * worker re-debugs the same known warning). The fix is not one list; it is
 * three views with different read authority:
 *
 *   Tier-1  worker-private scratch — ephemeral, wiped on lease retirement.
 *   Tier-2  shared backlog         — deduplicated deferred issues & root causes,
 *                                    keyed by (symptomHash, pathPrefix). Workers
 *                                    cannot list/read it. The *kernel* injects a
 *                                    bounded KnownPitfallHint when a worker's
 *                                    error signature matches an entry.
 *   Tier-3  global board           — risk/resource telemetry + aggregated
 *                                    incidents (see telemetry.ts / this file).
 *
 * All pure: records in, projections out. No model, no clocks (callers pass ms).
 */
import { digest, invariant } from "../../foundry/kernel.ts";

export const BACKLOG_SCHEMA = 1;
/** Hints are deliberately tiny so injection never crowds the worker prompt. */
export const MAX_HINT_BYTES = 256;

/** Normalise an error signature to a stable symptom key. Volatile parts
 *  (paths, line:col, hex ids, long numbers) are stripped so an unrelated line
 *  shift does not create a "new" symptom. */
export function symptomHash(errorSignature: string): string {
  invariant(typeof errorSignature === "string" && errorSignature.length > 0, "invalid error signature");
  const normalised = errorSignature
    .replace(/\b(?:[A-Za-z]:)?(?:[\w.@-]+\/)+[\w.@-]+\.[A-Za-z0-9]+/g, "<path>")
    .replace(/:\d+(?::\d+)?\b/g, ":<n>")
    .replace(/\b0x[0-9a-fA-F]+\b/g, "<hex>")
    .replace(/\b[a-f0-9]{8,}\b/g, "<id>")
    .replace(/\b\d{3,}\b/g, "<num>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 256);
  return digest({ symptom: normalised });
}

export type BacklogEntryKind = "deferred" | "root_cause" | "pitfall" | "incident";

export interface BacklogEntry {
  id: string;
  kind: BacklogEntryKind;
  /** (symptomHash, pathPrefix) dedup key. */
  symptom: string;
  pathPrefix: string;
  /** Bounded human hint (<= MAX_HINT_BYTES when rendered). */
  hint: string;
  /** Optional witness digest (a receipt or log artifact). */
  witnessHash?: string;
  firstSeenMs: number;
  lastSeenMs: number;
  occurrences: number;
  /** For incidents: how many raw failures collapsed into this entry. */
  members?: number;
}

export interface BacklogState {
  schema: 1;
  entries: BacklogEntry[];
}

export function emptyBacklog(): BacklogState {
  return { schema: BACKLOG_SCHEMA, entries: [] };
}

export function restoreBacklog(value: unknown): BacklogState {
  const s = value as BacklogState | undefined;
  if (!s || s.schema !== BACKLOG_SCHEMA || !Array.isArray(s.entries)) return emptyBacklog();
  return { schema: BACKLOG_SCHEMA, entries: s.entries.filter(e =>
    e && typeof e.symptom === "string" && typeof e.pathPrefix === "string" && typeof e.hint === "string") };
}

function dedupKey(symptom: string, pathPrefix: string): string {
  return `${symptom}:${pathPrefix}`;
}

/** Upsert a Tier-2 entry, deduplicated by (symptom, pathPrefix). Returns the new
 *  state and whether the entry was new. Identical entries accrue occurrences
 *  instead of duplicating. */
export function upsertBacklog(state: BacklogState, input: {
  kind: BacklogEntryKind;
  symptom: string;
  pathPrefix: string;
  hint: string;
  witnessHash?: string;
  nowMs: number;
}): { state: BacklogState; created: boolean; entry: BacklogEntry } {
  invariant(state.schema === BACKLOG_SCHEMA, "invalid backlog");
  invariant(typeof input.symptom === "string" && input.symptom.length > 0, "invalid symptom");
  const key = dedupKey(input.symptom, input.pathPrefix);
  const existing = state.entries.find(e => dedupKey(e.symptom, e.pathPrefix) === key);
  if (existing) {
    const entry: BacklogEntry = {
      ...existing,
      hint: input.hint.slice(0, MAX_HINT_BYTES),
      lastSeenMs: input.nowMs,
      occurrences: existing.occurrences + 1,
      ...(input.witnessHash ? { witnessHash: input.witnessHash } : {}),
    };
    return {
      state: { ...state, entries: state.entries.map(e => e === existing ? entry : e) },
      created: false,
      entry,
    };
  }
  const entry: BacklogEntry = {
    id: digest({ kind: input.kind, key, hint: input.hint.slice(0, 256) }),
    kind: input.kind,
    symptom: input.symptom,
    pathPrefix: input.pathPrefix,
    hint: input.hint.slice(0, MAX_HINT_BYTES),
    ...(input.witnessHash ? { witnessHash: input.witnessHash } : {}),
    firstSeenMs: input.nowMs,
    lastSeenMs: input.nowMs,
    occurrences: 1,
  };
  return { state: { ...state, entries: [...state.entries, entry] }, created: true, entry };
}

/**
 * Kernel-side hint injection. Workers never see the Tier-2 list; when their
 * failing command matches a recorded symptom under a compatible path prefix, the
 * kernel returns one bounded KnownPitfallHint. Returns "" when nothing matches.
 */
export function knownPitfallHint(state: BacklogState, input: {
  errorSignature: string;
  path: string | undefined;
}): string {
  const symptom = symptomHash(input.errorSignature);
  const prefix = (input.path ?? "").replace(/\\/g, "/");
  const candidates = state.entries.filter(e =>
    e.kind !== "incident" &&
    e.symptom === symptom &&
    (prefix === "" || prefix === e.pathPrefix || prefix.startsWith(`${e.pathPrefix}/`) ||
      e.pathPrefix === "" ));
  if (!candidates.length) return "";
  // Most-seen entry wins; bounded to a single hint.
  const best = [...candidates].sort((a, b) => b.occurrences - a.occurrences)[0];
  let text = `KNOWN PITFALL (${best.occurrences}x previously diagnosed): ${best.hint}`;
  if (Buffer.byteLength(text) > MAX_HINT_BYTES) text = text.slice(0, MAX_HINT_BYTES);
  return text;
}

/**
 * BatchAlertAggregator — collapse concurrent failures that share an identity
 * into ONE aggregated incident ticket, fencing duplicate repair proposals.
 *
 * Identity is (exitCode, topStackFrameHash, errorClass) per the design. Failures
 * within `windowMs` of the first collapse into the same incident.
 */
export const BATCH_WINDOW_MS = 5 * 60_000;

export interface FailureSignal {
  exitCode: number;
  topStackFrameHash: string;
  errorClass: string;
  atMs: number;
  /** The task/shard/seed the failure came from. */
  sourceId: string;
}

export interface Incident {
  id: string;
  identity: string;
  firstAtMs: number;
  lastAtMs: number;
  /** Distinct sources (e.g. shard ids) that reported this identity. */
  sources: string[];
  /** Total raw failures folded in (a source may fail repeatedly). */
  members: number;
}

export interface AggregatorState {
  schema: 1;
  incidents: Incident[];
}

export function emptyAggregator(): AggregatorState {
  return { schema: BACKLOG_SCHEMA, incidents: [] };
}

function identityOf(signal: FailureSignal): string {
  invariant(Number.isSafeInteger(signal.exitCode), "invalid exit code");
  invariant(typeof signal.topStackFrameHash === "string" && signal.topStackFrameHash.length > 0, "invalid frame hash");
  return digest({ exit: signal.exitCode, frame: signal.topStackFrameHash, errorClass: signal.errorClass ?? "" });
}

/**
 * Fold one failure signal in. Returns the (possibly new) incident id and whether
 * a *new* repair ticket was created (true only on the first member of a fresh
 * incident or after the window closed). Callers fence repair dispatch on
 * `newTicket`.
 */
export function aggregateFailure(state: AggregatorState, signal: FailureSignal, windowMs = BATCH_WINDOW_MS): {
  state: AggregatorState;
  incidentId: string;
  newTicket: boolean;
  members: number;
} {
  invariant(state.schema === BACKLOG_SCHEMA, "invalid aggregator");
  const identity = identityOf(signal);
  const open = state.incidents.find(i =>
    i.identity === identity && signal.atMs - i.firstAtMs <= windowMs);
  if (open) {
    const incident: Incident = {
      ...open,
      lastAtMs: Math.max(open.lastAtMs, signal.atMs),
      sources: open.sources.includes(signal.sourceId) ? open.sources : [...open.sources, signal.sourceId],
      members: open.members + 1,
    };
    return {
      state: { ...state, incidents: state.incidents.map(i => i === open ? incident : i) },
      incidentId: incident.id,
      newTicket: false,
      members: incident.members,
    };
  }
  const incident: Incident = {
    id: digest({ identity, firstAtMs: signal.atMs }),
    identity,
    firstAtMs: signal.atMs,
    lastAtMs: signal.atMs,
    sources: [signal.sourceId],
    members: 1,
  };
  return {
    state: { ...state, incidents: [...state.incidents, incident] },
    incidentId: incident.id,
    newTicket: true,
    members: 1,
  };
}

/** Active incidents (open within the window), newest first, for the Tier-3 board. */
export function activeIncidents(state: AggregatorState, nowMs: number, windowMs = BATCH_WINDOW_MS): Incident[] {
  return state.incidents
    .filter(i => nowMs - i.firstAtMs <= windowMs)
    .sort((a, b) => b.lastAtMs - a.lastAtMs);
}
