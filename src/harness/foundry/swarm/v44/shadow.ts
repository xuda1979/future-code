/**
 * v4.4 M1 shadow next-check telemetry.
 *
 * The milestone protocol (nextCheck.ts) projects a Decision the host will
 * eventually apply. Until the fast lane is qualified, SwarmDriver calls this
 * projector at dispatch/resume and journals the result as
 * `nextCheck.decision.shadow` — observe-only, gated behind
 * FUTURE_CODE_V44_SHADOW=1, exactly like governor.ban.shadow. The selector's
 * decision never mutates scheduling, budgets, acceptance or the CLI lane here.
 */
import { digest } from "../../kernel.ts";
import type { Capsule } from "../../types.ts";
import type { PinnedSwarm } from "../config.ts";
import { encodeDecision, type Counter } from "./wire.ts";

export const SHADOW_ENV = "FUTURE_CODE_V44_SHADOW";
export function v44ShadowEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[SHADOW_ENV] === "1" || env[SHADOW_ENV] === "true";
}

const sha = (v: unknown) => `sha256:${digest(v)}`;

export interface ShadowInputs {
  capsule: Capsule;
  cfg: PinnedSwarm;
  /** Wall clock and the run's dispatch horizon. */
  nowMs: number;
  dueMs: number;
  /** Durable job key if this thread is observing one. */
  jobKey?: string;
  /** Committed owner/lease generations for the capsule's task, when known. */
  ownerGeneration?: Counter;
  leaseGeneration?: Counter;
}

/** Build a wire Decision suitable for shadow journalling. Pure. */
export function projectShadowDecision(input: ShadowInputs): Record<string, unknown> {
  const { capsule, cfg, nowMs, dueMs } = input;
  const objectiveHash = sha({ run: capsule.runId, task: capsule.task.id, goal: capsule.task.goal });
  const checkName = (cfg.spec.agents[capsule.task.agent ?? cfg.spec.defaultAgent]?.checks ?? [])[0] ?? "behavior";
  const checkHash = sha(cfg.spec.checks[checkName] ?? checkName);
  const fence = {
    storeId: digest({ project: cfg.spec.project }).slice(0, 16),
    scopeId: digest({ run: capsule.runId, task: capsule.task.id }).slice(0, 16),
    ownerGeneration: input.ownerGeneration ?? (1n as Counter),
    leaseGeneration: input.leaseGeneration ?? (1n as Counter),
  };
  const dueYet = nowMs >= dueMs;
  if (input.jobKey !== undefined && !dueYet) {
    // A healthy, not-yet-due job: wait, never cancel.
    return encodeDecision({ kind: "wait", wakeMs: Math.max(0, dueMs - nowMs), jobKey: input.jobKey });
  }
  return encodeDecision({
    kind: "dispatch",
    logicalId: `${capsule.runId}:${capsule.task.id}:${checkName}`,
    check: {
      runId: capsule.runId, milestoneId: capsule.task.id, objectiveHash: objectiveHash as never,
      checkHash: checkHash as never, inputHash: sha(capsule).slice(0, "sha256:".length + 64) as never,
      fence: fence as never, dueMs, ...(input.jobKey !== undefined ? { jobKey: input.jobKey } : {}),
    },
  });
}

/** Canonical payload for the shadow event, when enabled. */
export function shadowPayload(input: ShadowInputs): string | null {
  return JSON.stringify(projectShadowDecision(input));
}
