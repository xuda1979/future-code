/**
 * drift_guard — four zero-LLM deterministic drift triggers.
 *
 * Gap: "unproductive tool group" and "actionable drift" have no predicate, so
 * the host either calls a judge model on every group (latency, cost) or leaves
 * the guard in observation mode and records the drift without stopping it.
 * This module replaces the fuzzy oracle with four predicates over persisted
 * tool outcomes. Every decision is a pure function of counters, digests and
 * an explicit time delta — no clocks read inside, no model consulted.
 *
 * Modes: off / shadow (journal only) / hard (typed abort). Shadow is the
 * default first A/B arm; promotion to hard is an experiment outcome.
 *
 * Counters are serialisable so a restart resumes them instead of resetting
 * (a context-window reset must never erase the drift clock).
 */
import { invariant } from "../foundry/kernel.ts";
import type { DriftMode } from "./types.ts";

export const DRIFT_SCHEMA = 1;

/** Allowed mutating groups between two verified checks (4th is blocked). */
export const MAX_UNVERIFIED_MUTATIONS = 3;
/** Active-time budget without an evidence-relevant action. */
export const DEFAULT_EVIDENCE_DEADLINE_MS = 10 * 60_000;
/** Same read span observed this many times without state change. */
export const READ_LOOP_LIMIT = 2;

export type ToolKind = "mutate" | "verify" | "read" | "job_submit" | "job_poll" | "other";

export interface ToolObservation {
  kind: ToolKind;
  /** Monotonic active milliseconds attributable to this group. */
  activeMs: number;
  /** Workspace patch digest after the group, when the tool changed files. */
  patchHash?: string;
  /** For reads: stable identity of the span/log slice (path + range digest). */
  spanKey?: string;
  /** For verifies: did the check pass? */
  checkPassed?: boolean;
  /** For verifies: normalised failure signature when the check failed. */
  failureSignature?: string;
  /** For verifies: digests of the files named in the failure's stack cone. */
  coneDigests?: Record<string, string>;
  /** True when the group is evidence-relevant (declared check/probe, job
   * submit, or a read inside the mission's declared read cone). */
  evidenceRelevant?: boolean;
}

export type DriftTrigger =
  | "unverified_mutation_run"
  | "read_loop_stagnation"
  | "identical_failure_hash"
  | "evidence_deadline";

export interface DriftSignal {
  trigger: DriftTrigger;
  mode: DriftMode;
  /** Compact, bounded evidence line for the journal. */
  detail: string;
  /** Persisted counter value that produced the signal. */
  counter: number;
}

export interface DriftObservationResult {
  /** Every trigger true for this group, in a fixed order; empty = no drift. */
  signals: DriftSignal[];
}

export interface DriftGuardConfig {
  maxUnverifiedMutations: number;
  readLoopLimit: number;
  evidenceDeadlineMs: number;
}

export const DEFAULT_DRIFT_CONFIG: DriftGuardConfig = {
  maxUnverifiedMutations: MAX_UNVERIFIED_MUTATIONS,
  readLoopLimit: READ_LOOP_LIMIT,
  evidenceDeadlineMs: DEFAULT_EVIDENCE_DEADLINE_MS,
};

export interface DriftState {
  schema: 1;
  mutationsSinceVerify: number;
  activeMsSinceEvidence: number;
  /** spanKey -> observation count since the last state change. */
  reads: Record<string, number>;
  lastFailureSignature: string | null;
  lastConeDigests: Record<string, string> | null;
  /** Last workspace digest at the time of the previous observation. */
  lastPatchHash: string | null;
  /** Latest deadline already signalled, so one crossing fires once. */
  deadlineSignalled: number;
}

/** Validate a persisted drift state; anything unrecognised starts fresh so a
 * corrupt checkpoint degrades to "no history", never to a silent reset of a
 * valid counter (which would hide real drift). */
export function restoreDriftState(value: unknown): DriftState {
  const s = value as DriftState | undefined;
  if (!s || s.schema !== DRIFT_SCHEMA || typeof s !== "object") return emptyDriftState();
  return {
    schema: DRIFT_SCHEMA,
    mutationsSinceVerify: Number.isSafeInteger(s.mutationsSinceVerify) ? s.mutationsSinceVerify : 0,
    activeMsSinceEvidence: Number.isFinite(s.activeMsSinceEvidence) ? s.activeMsSinceEvidence : 0,
    reads: s.reads && typeof s.reads === "object" ? { ...s.reads } : {},
    lastFailureSignature: typeof s.lastFailureSignature === "string" ? s.lastFailureSignature : null,
    lastConeDigests: s.lastConeDigests && typeof s.lastConeDigests === "object" ? { ...s.lastConeDigests } : null,
    lastPatchHash: typeof s.lastPatchHash === "string" ? s.lastPatchHash : null,
    deadlineSignalled: Number.isSafeInteger(s.deadlineSignalled) ? s.deadlineSignalled : 0,
  };
}

export function emptyDriftState(): DriftState {
  return {
    schema: DRIFT_SCHEMA,
    mutationsSinceVerify: 0,
    activeMsSinceEvidence: 0,
    reads: {},
    lastFailureSignature: null,
    lastConeDigests: null,
    lastPatchHash: null,
    deadlineSignalled: 0,
  };
}

/**
 * Normalise a failure so unrelated line shifts do not mask a real repeat.
 * Strips absolute/relative paths, line:col references, hex ids and long
 * numbers. Error class + stabilised message + exit code survive.
 */
export function normaliseFailure(raw: string): string {
  invariant(typeof raw === "string" && raw.length > 0, "invalid failure text");
  return raw
    .replace(/\b(?:[A-Za-z]:)?(?:[\w.@-]+\/)+[\w.@-]+\.[A-Za-z0-9]+/g, "<path>")
    .replace(/:\d+(?::\d+)?\b/g, ":<n>")
    .replace(/\b0x[0-9a-fA-F]+\b/g, "<hex>")
    .replace(/\b[a-f0-9]{8,}\b/g, "<id>")
    .replace(/\b\d{3,}\b/g, "<num>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 512);
}

function coneChanged(previous: Record<string, string> | null, current: Record<string, string> | undefined): boolean {
  if (!previous || !current) return true;
  const keys = new Set([...Object.keys(previous), ...Object.keys(current)]);
  for (const key of keys) if (previous[key] !== current[key]) return true;
  return false;
}

/**
 * Pure drift state machine. Callers feed one observation per admitted tool
 * group and act on the returned signal. The guard never acts itself.
 */
export class DriftGuard {
  readonly config: DriftGuardConfig;
  private state: DriftState;

  constructor(config: Partial<DriftGuardConfig> = {}, state: DriftState = emptyDriftState()) {
    this.config = { ...DEFAULT_DRIFT_CONFIG, ...config };
    invariant(this.config.maxUnverifiedMutations >= 1, "invalid mutation bound");
    invariant(this.config.readLoopLimit >= 2, "read loop limit must be at least 2");
    invariant(this.config.evidenceDeadlineMs >= 1, "invalid evidence deadline");
    invariant(state.schema === DRIFT_SCHEMA, "invalid drift state schema");
    this.state = state;
  }

  snapshot(): DriftState {
    return JSON.parse(JSON.stringify(this.state)) as DriftState;
  }

  /** Consider one tool group. Returns every trigger true for the group; the
   * observation is still applied so counters remain monotonic. */
  observe(observation: ToolObservation, mode: DriftMode): DriftSignal[] {
    invariant(Number.isFinite(observation.activeMs) && observation.activeMs >= 0, "invalid active time");
    this.resetReadLoopOnStateChange(observation);

    const signals: DriftSignal[] = [];
    const emit = (trigger: DriftTrigger, detail: string, counter: number): void => {
      signals.push({ trigger, mode, detail, counter });
    };

    if (observation.kind === "mutate") {
      this.state.mutationsSinceVerify++;
      if (this.state.mutationsSinceVerify > this.config.maxUnverifiedMutations) {
        emit("unverified_mutation_run",
          `${this.state.mutationsSinceVerify} mutating groups since the last check, probe or canary`,
          this.state.mutationsSinceVerify);
      }
    } else if (observation.kind === "verify" || observation.kind === "job_submit") {
      this.state.mutationsSinceVerify = 0;
    }

    if (observation.kind === "read" && observation.spanKey) {
      const count = (this.state.reads[observation.spanKey] ?? 0) + 1;
      this.state.reads[observation.spanKey] = count;
      if (count >= this.config.readLoopLimit) {
        emit("read_loop_stagnation",
          `span ${observation.spanKey.slice(0, 64)} read ${count}x with no intervening state change`, count);
      }
    }

    if (observation.kind === "verify" && observation.failureSignature) {
      const signature = normaliseFailure(observation.failureSignature);
      const repeated = this.state.lastFailureSignature === signature &&
        !coneChanged(this.state.lastConeDigests, observation.coneDigests);
      if (repeated) emit("identical_failure_hash",
        `identical failure ${signature.slice(0, 96)} with unchanged stack cone`, 2);
      this.state.lastFailureSignature = signature;
      this.state.lastConeDigests = observation.coneDigests ? { ...observation.coneDigests } : null;
    } else if (observation.kind === "verify" && observation.checkPassed === true) {
      this.state.lastFailureSignature = null;
      this.state.lastConeDigests = null;
    }

    if (observation.evidenceRelevant) {
      this.state.activeMsSinceEvidence = 0;
      this.state.deadlineSignalled = 0;
    } else {
      this.state.activeMsSinceEvidence += observation.activeMs;
      if (this.state.activeMsSinceEvidence >= this.config.evidenceDeadlineMs &&
          this.state.deadlineSignalled === 0) {
        this.state.deadlineSignalled = 1;
        emit("evidence_deadline",
          `${Math.round(this.state.activeMsSinceEvidence / 60_000)} active minutes without a check, probe, job submit or declared read`,
          this.state.activeMsSinceEvidence);
      }
    }

    if (observation.patchHash !== undefined) this.state.lastPatchHash = observation.patchHash;
    return signals;
  }

  /** A state change clears the read-loop counters: re-reading a span after an
   * edit or a new check verdict is not stagnation. */
  private resetReadLoopOnStateChange(observation: ToolObservation): void {
    const patchChanged = observation.patchHash !== undefined &&
      observation.patchHash !== this.state.lastPatchHash;
    const verdictChanged = observation.kind === "verify";
    if (patchChanged || verdictChanged) this.state.reads = {};
  }
}
