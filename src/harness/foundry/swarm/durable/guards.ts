/** Recurring-failure guards: reproducer in the workspace, cheapest failing
 * check, and measured false alarms.
 *
 * Gap: `diagnostics.ts` remembers a failure only as long as one thread's
 * input key lives, and `lessons.ts` remembers prose. Neither stores the
 * thing a repeat failure needs most: a runnable reproducer plus one cheap
 * check that fails on the broken source and passes on the fixed one, with a
 * measured cost and an alarm rate. Without that, every recurrence is
 * re-diagnosed from scratch, and a noisy check silently teaches the agent to
 * ignore it.
 *
 * The plan distinguishes three recurring shapes and asks for a different
 * response to each:
 *
 *   - a transient network loss is not a defect; it needs reconciliation and
 *     backoff, so no failing check is demanded (structurally it never passes
 *     before the fix either);
 *   - a failure that appears only at scale belongs in the target canary, not
 *     in a cheap workspace unit check that cannot observe the condition;
 *   - any other repeatable failure gets the cheapest check that fails before
 *     the fix and passes afterward.
 *
 * Every guard is bound to the failure that produced it in project memory (a
 * distilled lesson), carries the digests of its inputs and dependencies, and
 * is refused once those change until it is revalidated. False alarms and
 * runtime are counters, not claims: a guard that cries wolf past the declared
 * bound is no longer admitted.
 *
 * Default OFF and advisory: `guardsEnabled()` gates call sites, admission is
 * compute permission rather than acceptance, and nothing here runs a command.
 */
import { canonical, digest, invariant } from "../../kernel.ts";
import { join } from "node:path";
import { GeneratedArtifacts, inputsHash, type LadderInput } from "./promotionLadder.ts";
import { StateStore } from "./stateStore.ts";
import { LessonLedger, distillLesson } from "../lessons.ts";

export const GUARDS_SCHEMA = 1;
export const GUARDS_ENV = "FUTURE_CODE_WORKSPACE_GUARDS";

export function guardsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[GUARDS_ENV] === "1";
}

/** A guard's cheap check is not worth a slow build: past this the "cheapest"
 * claim is void and the caller must find a smaller check. */
export const DEFAULT_CHECK_BUDGET_MS = 60_000;
/** A noisy guard is worse than none; this is the alarm rate it may not exceed
 * once it has enough samples to mean anything. */
export const FALSE_ALARM_LIMIT = 0.1;
export const MIN_ALARM_SAMPLES = 5;
export const DEFAULT_BACKOFF: BackoffPolicy = { baseMs: 1_000, maxMs: 60_000, attempts: 5 };

export type FailureClass = "transient_network" | "scale_only" | "deterministic";
export type GuardKind = "reconcile_backoff" | "target_canary" | "pre_fix_check";
export type CheckPosition = "workspace" | "target_canary";

export interface FailureObservation {
  /** Stable text a later run can match: failing check name or error signature. */
  signature: string;
  repeatable: boolean;
  /** Connection loss, timeout, reset — infrastructure, not a code defect. */
  transientNetwork?: boolean;
  /** Appears only beyond a size/topology threshold the workspace cannot reach. */
  scaleOnly?: boolean;
  excerpt?: string;
}

/** Classify a failure shape. A one-off failure earns no guard at all: a guard
 * installed for a flake is exactly the false alarm this module measures. */
export function classifyFailure(failure: FailureObservation): FailureClass | null {
  invariant(failure !== null && typeof failure === "object" && !Array.isArray(failure), "invalid failure observation");
  invariant(typeof failure.repeatable === "boolean", "invalid failure repeatability");
  if (failure.transientNetwork !== undefined) invariant(typeof failure.transientNetwork === "boolean", "invalid transient flag");
  if (failure.scaleOnly !== undefined) invariant(typeof failure.scaleOnly === "boolean", "invalid scale flag");
  invariant(!(failure.transientNetwork && failure.scaleOnly), "a failure cannot be both transient and scale-only");
  if (!failure.repeatable) return null;
  if (failure.transientNetwork) return "transient_network";
  if (failure.scaleOnly) return "scale_only";
  return "deterministic";
}

export const GUARD_KIND: Record<FailureClass, GuardKind> = {
  transient_network: "reconcile_backoff",
  scale_only: "target_canary",
  deterministic: "pre_fix_check",
};

export interface CheckCandidate {
  id: string;
  command: string[];
  runtimeMs: number;
  /** Observed on the broken source. */
  failsBefore: boolean;
  /** Observed on the fixed source. */
  passesAfter: boolean;
  position: CheckPosition;
}

export interface GuardCheck {
  id: string;
  command: string[];
  runtimeMs: number;
  position: CheckPosition;
}

export interface BackoffPolicy {
  baseMs: number;
  maxMs: number;
  attempts: number;
}

export interface ReproducerInput {
  steps: string[];
  inputs?: LadderInput[];
}

export interface InstallInput {
  failure: FailureObservation;
  reproducer: ReproducerInput;
  /** Evidence gathered by the caller. Never inferred here. */
  candidates?: CheckCandidate[];
  dependencies?: string[];
  scopeGlobs: string[];
  changedFiles?: string[];
  rootCause: string;
  invariantRule: string;
  backoff?: BackoffPolicy;
  now?: string;
}

export interface GuardRecord {
  schema: 1;
  id: string;
  kind: GuardKind;
  failureClass: FailureClass;
  failure: { signature: string; excerpt?: string };
  reproducerPath: string;
  reproducerDigest: string;
  check?: GuardCheck;
  backoff?: BackoffPolicy;
  /** The distilled lesson that remembers this guard and its failure. */
  lessonId: string;
  inputs: LadderInput[];
  inputsHash: string;
  dependencies: string[];
  scopeGlobs: string[];
  installedAt: string;
  stale: boolean;
  staleReason?: string;
  revoked: boolean;
  revokeReason?: string;
  runs: number;
  falseAlarms: number;
  totalRuntimeMs: number;
}

export interface GuardStats {
  runs: number;
  falseAlarms: number;
  falseAlarmRate: number;
  totalRuntimeMs: number;
  averageRuntimeMs: number;
}

export interface GuardDecision {
  allowed: boolean;
  reason: string;
  check?: GuardCheck;
}

export interface RevalidationResult {
  valid: boolean;
  changed: ("inputs" | "dependencies")[];
  reason: string;
}

export interface BackoffPlan {
  attempt: number;
  action: "reconcile";
  delayMs: number;
  exhausted: boolean;
}

/** Deterministic exponential backoff with a hard ceiling: reconciliation is
 * retried, never re-run from zero, so a lost reply cannot duplicate a job. */
export function backoffDelayMs(attempt: number, policy: BackoffPolicy = DEFAULT_BACKOFF): number {
  validateBackoff(policy);
  invariant(Number.isSafeInteger(attempt) && attempt >= 1 && attempt <= policy.attempts, "invalid backoff attempt");
  return Math.min(policy.maxMs, policy.baseMs * 2 ** (attempt - 1));
}

function validateBackoff(policy: BackoffPolicy): void {
  invariant(policy !== null && typeof policy === "object" && !Array.isArray(policy), "invalid backoff policy");
  for (const key of Object.keys(policy)) invariant(["baseMs", "maxMs", "attempts"].includes(key), `unexpected backoff field ${key}`);
  invariant(Number.isSafeInteger(policy.baseMs) && policy.baseMs > 0, "invalid backoff base");
  invariant(Number.isSafeInteger(policy.maxMs) && policy.maxMs >= policy.baseMs, "invalid backoff maximum");
  invariant(Number.isSafeInteger(policy.attempts) && policy.attempts > 0 && policy.attempts <= 32, "invalid backoff attempts");
}

function validString(value: unknown, max: number, label: string): asserts value is string {
  invariant(typeof value === "string" && value.trim().length > 0 && Buffer.byteLength(value) <= max && !value.includes("\0"),
    `invalid ${label}`);
}

function validateInput(input: LadderInput): void {
  invariant(input !== null && typeof input === "object" && !Array.isArray(input), "invalid guard input");
  for (const key of Object.keys(input)) invariant(["path", "digest"].includes(key), `unexpected guard input field ${key}`);
  invariant(typeof input.path === "string" && input.path.length > 0 && input.path.length <= 256 &&
    !input.path.startsWith("/") && !input.path.split("/").includes("..") && !input.path.includes("\0"), "invalid guard input path");
  invariant(typeof input.digest === "string" && /^[a-f0-9]{64}$/.test(input.digest), "invalid guard input digest");
}

function validateCandidate(candidate: CheckCandidate): void {
  invariant(candidate !== null && typeof candidate === "object" && !Array.isArray(candidate), "invalid guard check candidate");
  for (const key of Object.keys(candidate))
    invariant(["id", "command", "runtimeMs", "failsBefore", "passesAfter", "position"].includes(key),
      `unexpected guard candidate field ${key}`);
  validString(candidate.id, 128, "guard check id");
  invariant(Array.isArray(candidate.command) && candidate.command.length > 0 && candidate.command.length <= 64,
    "invalid guard check command");
  for (const part of candidate.command) invariant(typeof part === "string" && part.length <= 512 && !part.includes("\0"),
    "invalid guard check argument");
  invariant(Number.isSafeInteger(candidate.runtimeMs) && candidate.runtimeMs >= 0, "invalid guard check runtime");
  invariant(typeof candidate.failsBefore === "boolean" && typeof candidate.passesAfter === "boolean",
    "invalid guard check evidence");
  invariant(candidate.position === "workspace" || candidate.position === "target_canary", "invalid guard check position");
}

function slug(signature: string): string {
  const cleaned = signature.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return cleaned.length > 0 ? cleaned : "failure";
}

export class WorkspaceGuards {
  private readonly root: string;
  private readonly store: StateStore;
  private readonly artifacts: GeneratedArtifacts;
  private readonly ledger: LessonLedger;
  private readonly checkBudgetMs: number;

  constructor(root: string, options: { ledgerPath?: string; checkBudgetMs?: number } = {}) {
    invariant(typeof root === "string" && root.length > 0, "invalid guard root");
    invariant(options !== null && typeof options === "object", "invalid guard options");
    this.root = root;
    this.store = new StateStore(join(root, ".future-code"), "guards");
    this.artifacts = new GeneratedArtifacts(root);
    this.ledger = new LessonLedger(options.ledgerPath ?? join(root, ".future-code", "lessons.jsonl"));
    this.checkBudgetMs = options.checkBudgetMs ?? DEFAULT_CHECK_BUDGET_MS;
    invariant(Number.isSafeInteger(this.checkBudgetMs) && this.checkBudgetMs > 0, "invalid guard check budget");
  }

  private key(id: string): string { return `guard.${id}`; }

  private persist(record: GuardRecord): GuardRecord {
    this.store.put(this.key(record.id), record);
    return record;
  }

  get(id: string): GuardRecord | null {
    invariant(typeof id === "string" && id.length > 0 && id.length <= 128 && !id.includes("\n"), "invalid guard id");
    const raw = this.store.get(this.key(id)) as GuardRecord | undefined;
    invariant(raw === undefined || raw.schema === GUARDS_SCHEMA, "invalid stored guard");
    return raw ?? null;
  }

  all(): GuardRecord[] {
    return this.store.prefix("guard.").map(record => record.value as GuardRecord);
  }

  /** Install (or refresh) the guard a recurring failure has earned. The
   * check must already have been observed failing on the broken source and
   * passing on the fixed one; this module never runs it. */
  install(input: InstallInput): GuardRecord {
    invariant(input !== null && typeof input === "object" && !Array.isArray(input), "invalid guard install input");
    for (const key of Object.keys(input))
      invariant(["failure", "reproducer", "candidates", "dependencies", "scopeGlobs", "changedFiles",
        "rootCause", "invariantRule", "backoff", "now"].includes(key), `unexpected guard install field ${key}`);
    const failureClass = classifyFailure(input.failure);
    if (failureClass === null) throw new Error("failure is not repeatable; no guard is warranted");
    validString(input.failure.signature, 2048, "guard failure signature");
    if (input.failure.excerpt !== undefined) validString(input.failure.excerpt, 2048, "guard failure excerpt");
    invariant(Array.isArray(input.scopeGlobs) && input.scopeGlobs.length > 0 && input.scopeGlobs.length <= 16,
      "invalid guard scope");
    for (const glob of input.scopeGlobs) validString(glob, 256, "guard scope glob");
    invariant(!input.scopeGlobs.some(g => g.includes("..")), "unsafe guard scope glob");
    const changedFiles = input.changedFiles ?? input.scopeGlobs;
    invariant(Array.isArray(changedFiles) && changedFiles.length > 0, "invalid guard changed files");
    for (const file of changedFiles) validString(file, 512, "guard changed file");
    const dependencies = [...new Set(input.dependencies ?? [])].sort();
    for (const dep of dependencies) validString(dep, 256, "guard dependency");
    const at = input.now ?? new Date().toISOString();
    invariant(typeof at === "string" && !Number.isNaN(Date.parse(at)), "invalid guard timestamp");

    const inputs = [...(input.reproducer.inputs ?? [])];
    for (const entry of inputs) validateInput(entry);
    const steps = input.reproducer.steps ?? [];
    invariant(Array.isArray(steps) && steps.length > 0 && steps.length <= 32, "invalid reproducer steps");
    for (const step of steps) validString(step, 1024, "reproducer step");

    const id = `guard-${digest({ signature: input.failure.signature, kind: GUARD_KIND[failureClass] }).slice(0, 12)}`;
    const reproducerDigest = digest({ schema: 1, kind: "workspace-reproducer", signature: input.failure.signature, steps, inputs });
    const reproducerPath = `reproducers/${slug(input.failure.signature)}-${reproducerDigest.slice(0, 8)}.json`;
    const reproducerBody = JSON.stringify({
      schema: 1, kind: "workspace-reproducer", trust: "OBSERVATION_NOT_ACCEPTANCE",
      failureClass, signature: input.failure.signature,
      ...(input.failure.excerpt === undefined ? {} : { excerpt: input.failure.excerpt }),
      steps, inputs, recordedAt: at,
    }, null, 2) + "\n";
    this.artifacts.generate(reproducerPath, reproducerBody, inputs.map(i => `${i.path}:${i.digest}`));
    if (this.artifacts.read(reproducerPath) !== reproducerBody)
      throw new Error(`refusing to install a guard: ${reproducerPath} was edited outside the generator`);

    const candidates = (input.candidates ?? []).map(candidate => { validateCandidate(candidate); return candidate; });
    const check = this.selectCheck(failureClass, candidates);
    const backoff = failureClass === "transient_network" ? { ...(input.backoff ?? DEFAULT_BACKOFF) } : undefined;
    if (backoff !== undefined) validateBackoff(backoff);

    const lessonId = this.remember({
      signature: input.failure.signature, changedFiles, rootCause: input.rootCause,
      invariantRule: input.invariantRule, scopeGlobs: [...input.scopeGlobs],
      ...(check === undefined ? {} : { verifyCmd: check.command.join(" ") }),
    });

    const prior = this.get(id);
    const record: GuardRecord = {
      schema: 1, id, kind: GUARD_KIND[failureClass], failureClass,
      failure: { signature: input.failure.signature,
        ...(input.failure.excerpt === undefined ? {} : { excerpt: input.failure.excerpt }) },
      reproducerPath, reproducerDigest,
      ...(check === undefined ? {} : { check }),
      ...(backoff === undefined ? {} : { backoff }),
      lessonId, inputs, inputsHash: inputsHash(inputs), dependencies, scopeGlobs: [...input.scopeGlobs],
      installedAt: at, stale: false, revoked: false,
      runs: prior?.runs ?? 0, falseAlarms: prior?.falseAlarms ?? 0, totalRuntimeMs: prior?.totalRuntimeMs ?? 0,
    };
    return this.persist(record);
  }

  /** Cheapest valid check for the class. A candidate that did not fail before
   * the fix proves nothing; a workspace check cannot see a scale-only defect. */
  private selectCheck(failureClass: FailureClass, candidates: CheckCandidate[]): GuardCheck | undefined {
    if (failureClass === "transient_network") {
      invariant(candidates.length === 0, "a transient network failure takes reconciliation and backoff, not a check");
      return undefined;
    }
    const position: CheckPosition = failureClass === "scale_only" ? "target_canary" : "workspace";
    const eligible = candidates
      .filter(c => c.position === position && c.failsBefore && c.passesAfter)
      .sort((a, b) => a.runtimeMs - b.runtimeMs || a.id.localeCompare(b.id));
    if (eligible.length === 0)
      throw new Error(failureClass === "scale_only"
        ? "a scale-only failure needs a target canary check that fails before the fix and passes afterward"
        : "no workspace check fails before the fix and passes afterward");
    const best = eligible[0]!;
    if (position === "workspace" && best.runtimeMs > this.checkBudgetMs)
      throw new Error(`cheapest workspace check costs ${best.runtimeMs}ms, above the ${this.checkBudgetMs}ms guard budget`);
    return { id: best.id, command: [...best.command], runtimeMs: best.runtimeMs, position };
  }

  /** Keep the guard and the failure that caused it in project memory. A
   * duplicate lesson is strengthened, never duplicated. */
  private remember(source: {
    signature: string; changedFiles: string[]; rootCause: string; invariantRule: string;
    scopeGlobs: string[]; verifyCmd?: string;
  }): string {
    const distilled = distillLesson({
      failureSignature: source.signature, changedFiles: source.changedFiles,
      passingReceipt: "guard installed from observed pre-fix failure and post-fix pass",
      rootCause: source.rootCause, invariantRule: source.invariantRule,
      scopeGlobs: source.scopeGlobs, category: "failure",
      ...(source.verifyCmd === undefined ? {} : { verifyCmd: source.verifyCmd }),
    }, [...this.ledger.all()]);
    if (distilled !== null) { this.ledger.append(distilled); return distilled.id; }
    const lessonId = `lesson-${digest(canonical({ s: source.signature, r: source.rootCause,
      i: source.invariantRule, g: source.scopeGlobs })).slice(0, 12)}`;
    this.ledger.recordHit(lessonId);
    return lessonId;
  }

  /** A guard is admitted only while it is current and quiet enough to trust.
   * This is permission to spend the check, never a claim that work is good. */
  admit(id: string): GuardDecision {
    const record = this.get(id);
    if (record === null) return { allowed: false, reason: `unknown guard ${id}` };
    if (record.revoked) return { allowed: false, reason: record.revokeReason ?? "guard was revoked" };
    if (record.stale) return { allowed: false, reason: record.staleReason ?? "guard inputs changed; revalidate it" };
    const stats = this.stats(id);
    if (stats.runs >= MIN_ALARM_SAMPLES && stats.falseAlarmRate > FALSE_ALARM_LIMIT)
      return { allowed: false, reason:
        `guard false-alarmed on ${stats.falseAlarms}/${stats.runs} runs; a noisy check is not admitted` };
    if (record.check === undefined)
      return { allowed: true, reason: `${record.kind}: reconcile and back off before treating this as a defect` };
    return { allowed: true, reason: `cheapest ${record.check.position} check (${record.check.runtimeMs}ms) fails before the fix`,
      check: record.check };
  }

  /** Revalidate when the guard's inputs or dependencies changed. Unchanged
   * evidence keeps the guard; any drift marks it stale until re-installed. */
  revalidate(id: string, current: { inputs?: LadderInput[]; dependencies?: string[] }): RevalidationResult {
    const record = this.get(id);
    invariant(record !== null, `unknown guard ${id}`);
    const inputs = [...(current.inputs ?? [])];
    for (const entry of inputs) validateInput(entry);
    const dependencies = [...new Set(current.dependencies ?? record.dependencies)].sort();
    for (const dep of dependencies) validString(dep, 256, "guard dependency");
    const changed: ("inputs" | "dependencies")[] = [];
    if (inputsHash(inputs) !== record.inputsHash) changed.push("inputs");
    if (dependencies.join("\n") !== record.dependencies.join("\n")) changed.push("dependencies");
    if (changed.length === 0)
      return { valid: true, changed, reason: "guard inputs and dependencies are unchanged" };
    record.stale = true;
    record.staleReason = `guard ${changed.join(" and ")} changed; reinstall it against the new evidence`;
    this.persist(record);
    return { valid: false, changed, reason: record.staleReason };
  }

  revoke(id: string, reason: string): GuardRecord {
    const record = this.get(id);
    invariant(record !== null, `unknown guard ${id}`);
    validString(reason, 512, "guard revoke reason");
    record.revoked = true;
    record.revokeReason = reason;
    return this.persist(record);
  }

  /** Measure the guard, do not assume it: counts and runtime are per guard. */
  record(id: string, outcome: { falseAlarm?: boolean; runtimeMs?: number }): GuardStats {
    const record = this.get(id);
    invariant(record !== null, `unknown guard ${id}`);
    invariant(outcome !== null && typeof outcome === "object" && !Array.isArray(outcome), "invalid guard outcome");
    for (const key of Object.keys(outcome)) invariant(["falseAlarm", "runtimeMs"].includes(key),
      `unexpected guard outcome field ${key}`);
    if (outcome.falseAlarm !== undefined) invariant(typeof outcome.falseAlarm === "boolean", "invalid false alarm flag");
    if (outcome.runtimeMs !== undefined)
      invariant(Number.isSafeInteger(outcome.runtimeMs) && outcome.runtimeMs >= 0, "invalid guard runtime");
    record.runs += 1;
    if (outcome.falseAlarm === true) record.falseAlarms += 1;
    record.totalRuntimeMs += outcome.runtimeMs ?? 0;
    this.persist(record);
    return this.stats(id);
  }

  stats(id: string): GuardStats {
    const record = this.get(id);
    invariant(record !== null, `unknown guard ${id}`);
    return {
      runs: record.runs, falseAlarms: record.falseAlarms,
      falseAlarmRate: record.runs === 0 ? 0 : record.falseAlarms / record.runs,
      totalRuntimeMs: record.totalRuntimeMs,
      averageRuntimeMs: record.runs === 0 ? 0 : record.totalRuntimeMs / record.runs,
    };
  }

  /** Reconciliation and backoff for a transient loss. The action is always a
   * reconcile: re-running from zero after a lost reply can duplicate work. */
  backoffPlan(id: string, attempt: number): BackoffPlan {
    const record = this.get(id);
    invariant(record !== null, `unknown guard ${id}`);
    invariant(record.failureClass === "transient_network", "backoff applies only to transient network failures");
    const policy = record.backoff!;
    invariant(Number.isSafeInteger(attempt) && attempt >= 1, "invalid backoff attempt");
    if (attempt > policy.attempts) return { attempt, action: "reconcile", delayMs: policy.maxMs, exhausted: true };
    return { attempt, action: "reconcile", delayMs: backoffDelayMs(attempt, policy), exhausted: false };
  }
}
