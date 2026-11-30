/**
 * objective_handoff — route a long /goal into one durable Foundry objective.
 *
 * Gap: "qualifying long goals" is undefined, so either every /goal pays the
 * Foundry attach cost or none does. This module makes qualification a
 * deterministic, zero-LLM decision:
 *
 *   - explicit `--foundry` always routes;
 *   - an existing objective frame for this cwd always routes (continuation,
 *     restart, child return);
 *   - auto-promotion once the host has counted >= 2 automatic continuations
 *     (the goal has outlived a single turn).
 *
 * A short /goal keeps the current path and its latency budget.
 *
 * The frame stored here extends the existing objective record; it does not
 * introduce a parallel store. It carries the current branch identity so flat
 * caps and the falsified ledger can key off it.
 */
import { digest, invariant } from "../foundry/kernel.ts";

export const FRAME_SCHEMA = 1;
export const AUTO_PROMOTE_CYCLE = 2;

export interface ObjectiveFrameFields {
  schema: 1;
  rootId: string;
  rootRevision: number;
  originalInstructionHash: string;
  acceptanceContractHash: string;
  subgoalId: string;
  parentSubgoalId: string | null;
  planEpoch: number;
  requiredAssertionId: string;
  lastVerifiedReceipt: string | null;
  nextEvidenceKind: string;
  nextEvidenceDue: string | null;
  nextActionId: string;
  /** Branch identity used by flat caps and the falsified ledger. */
  hypothesisId: string;
  changeDigest: string;
  /** Persisted so a restart never resets the drift clock. */
  driftClockStartedAt: string;
}

export interface RouteInput {
  /** Explicit `--foundry` flag from the command line. */
  foundryFlag?: boolean;
  /** True when a frame for this cwd already exists. */
  hasActiveFrame?: boolean;
  /** Automatic continuations already counted by the host. */
  continuationCycle?: number;
}

export interface RouteDecision {
  route: "foundry" | "direct";
  reason: string;
}

/** Deterministic, zero-LLM qualification. Pure function of host facts. */
export function shouldRouteToFoundry(input: RouteInput): RouteDecision {
  if (input.foundryFlag) return { route: "foundry", reason: "explicit --foundry" };
  if (input.hasActiveFrame) return { route: "foundry", reason: "active objective frame" };
  const cycle = input.continuationCycle ?? 0;
  invariant(Number.isSafeInteger(cycle) && cycle >= 0, "invalid continuation cycle");
  if (cycle >= AUTO_PROMOTE_CYCLE) return { route: "foundry", reason: `auto-promoted at continuation ${cycle}` };
  return { route: "direct", reason: "short goal below promotion threshold" };
}

/** Build a fresh frame at goal attach. The instruction is hashed, not stored
 *  here; the host keeps the lossless text in its own store. */
export function mintFrame(input: {
  rootId: string;
  instruction: string;
  acceptanceContract: unknown;
  subgoalId: string;
  subgoalText: string;
  nowIso: string;
}): ObjectiveFrameFields {
  invariant(input.rootId.length > 0, "invalid root id");
  invariant(input.subgoalId.length > 0, "invalid subgoal id");
  invariant(input.instruction.length > 0, "invalid instruction");
  invariant(!Number.isNaN(Date.parse(input.nowIso)), "invalid frame time");
  return {
    schema: FRAME_SCHEMA,
    rootId: input.rootId,
    rootRevision: 1,
    originalInstructionHash: digest({ instruction: input.instruction }),
    acceptanceContractHash: digest(input.acceptanceContract),
    subgoalId: input.subgoalId,
    parentSubgoalId: null,
    planEpoch: 1,
    requiredAssertionId: `${input.subgoalId}#assertion`,
    lastVerifiedReceipt: null,
    nextEvidenceKind: "objective_attach",
    nextEvidenceDue: null,
    nextActionId: input.subgoalId,
    hypothesisId: `${input.subgoalId}#h1`,
    changeDigest: digest({ instruction: input.instruction, cycle: 0 }),
    driftClockStartedAt: input.nowIso,
  };
}

/** Advance the frame on a new subgoal or hypothesis without losing the root. */
export function advanceFrame(
  frame: ObjectiveFrameFields,
  input: { subgoalId?: string; hypothesisId?: string; changeDigest?: string; nextActionId?: string; planEpoch?: number },
): ObjectiveFrameFields {
  invariant(frame.schema === FRAME_SCHEMA, "invalid frame schema");
  if (input.changeDigest !== undefined) invariant(/^[a-f0-9]{64}$/.test(input.changeDigest), "invalid change digest");
  return {
    ...frame,
    subgoalId: input.subgoalId ?? frame.subgoalId,
    hypothesisId: input.hypothesisId ?? frame.hypothesisId,
    changeDigest: input.changeDigest ?? frame.changeDigest,
    nextActionId: input.nextActionId ?? frame.nextActionId,
    planEpoch: input.planEpoch ?? frame.planEpoch,
    nextEvidenceKind: input.subgoalId ? "new_subgoal" : frame.nextEvidenceKind,
  };
}

/** User steering fences late writers: the revision moves and old frames lose. */
export function steerFrame(frame: ObjectiveFrameFields, revision: number): ObjectiveFrameFields {
  invariant(Number.isSafeInteger(revision) && revision > frame.rootRevision, "steering must advance the revision");
  return { ...frame, rootRevision: revision };
}

export function validateFrame(value: unknown): asserts value is ObjectiveFrameFields {
  const f = value as ObjectiveFrameFields;
  invariant(f && f.schema === FRAME_SCHEMA, "invalid objective frame schema");
  invariant(typeof f.rootId === "string" && f.rootId.length > 0, "invalid root id");
  invariant(Number.isSafeInteger(f.rootRevision) && f.rootRevision >= 1, "invalid root revision");
  invariant(/^[a-f0-9]{64}$/.test(f.originalInstructionHash), "invalid instruction hash");
  invariant(/^[a-f0-9]{64}$/.test(f.acceptanceContractHash), "invalid acceptance hash");
  invariant(typeof f.subgoalId === "string" && f.subgoalId.length > 0, "invalid subgoal id");
  invariant(Number.isSafeInteger(f.planEpoch) && f.planEpoch >= 1, "invalid plan epoch");
  invariant(f.lastVerifiedReceipt === null || /^[a-f0-9]{64}$/.test(f.lastVerifiedReceipt), "invalid receipt");
  invariant(/^[a-f0-9]{64}$/.test(f.changeDigest), "invalid change digest");
  invariant(!Number.isNaN(Date.parse(f.driftClockStartedAt)), "invalid drift clock");
}
