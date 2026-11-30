import { digest, invariant } from "../../foundry/kernel.ts";
import type { Json, Task } from "../../foundry/types.ts";
import { inScope, type PinnedSwarm } from "../../foundry/swarm/config.ts";
import type { Call } from "../../foundry/swarm/context.ts";
import { validateSourceSearch } from "../../foundry/swarm/sourceSearch.ts";
import type { SessionJournal, Thread } from "../../foundry/swarm/session.ts";
import { checkExclusions } from "../convergent/contractClosure.ts";
import { chooseCrystalAction, crystalPolicy, CRYSTAL_MODEL, forecastCrystal,
  type CrystalAction, type CrystallizationBinding } from "./policy.ts";
import { crystalInput, restoreCrystalState, type CheckObservation, type CrystalState } from "./state.ts";

const EMPTY_PATCH = digest("");
const RECEIPT_SCHEMA = "future-code-source-lease-v1";

export function leasedSource(value: Json): { id: string; body: Json } | null {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      value.schema !== RECEIPT_SCHEMA || typeof value.id !== "string" || !Object.hasOwn(value, "body")) return null;
  return { id: value.id, body: value.body };
}

const isSource = (name: string) => ["read_file", "list_files", "search_files"].includes(name);

/** Defined by pinned executable acceptance checks with fault controls. */
export function rootDecidability(cfg: PinnedSwarm): number {
  const checks = cfg.spec.integrationChecks;
  if (!checks.length) return 0;
  return checks.filter(name => Object.hasOwn(cfg.checks, name) &&
    !!cfg.spec.checks[name]?.negativeControls?.length).length / checks.length;
}

export class CrystalController {
  readonly binding: CrystallizationBinding;
  readonly state: CrystalState;
  readonly mode: "shadow" | "enforce";
  private readonly t: Thread;
  private readonly journal: SessionJournal;
  private readonly cfg: PinnedSwarm;
  private readonly policy: ReturnType<typeof crystalPolicy>;
  private readonly decidability: number;
  constructor(t: Thread, journal: SessionJournal, cfg: PinnedSwarm) {
    this.t = t; this.journal = journal; this.cfg = cfg;
    this.binding = t.capsule.task.crystallization!;
    this.policy = crystalPolicy(cfg.spec.crystallization!);
    this.mode = this.policy.mode;
    this.state = t.state.crystallization = restoreCrystalState(t.capsule, t.state.crystallization);
    this.decidability = rootDecidability(cfg);
  }

  private input(): string { return crystalInput(this.state.binding, this.t.state); }

  private decide(action: Exclude<CrystalAction, "defer">, options: { blocked?: boolean; partition?: number } = {}) {
    const c = this.t.capsule, s = this.state;
    const usage = this.journal.usage(c.runId, c.task.id);
    const known = usage.requests - usage.unknownRequests;
    const billed = this.journal.billing(c.runId, c.task.id);
    const price = this.policy.pricing;
    const measured = billed.count > 0 ? (billed.uncachedInput +
      (billed.hit * price.hit + billed.write * price.write + billed.output * price.output) /
        price.uncachedInput) / billed.count : known > 0 && price.currency === "token-equivalent" ? usage.knownTokens / known : 1800;
    const x = { requestTokens: Math.min(10000, Math.max(200, measured)),
      failure: (1 + s.failures) / (4 + s.checks - s.unknownChecks),
      melt: (1 + s.invalidations) / (6 + s.checks - s.unknownChecks + s.invalidations),
      decidability: this.decidability, checkMs: s.check?.ms || this.binding.estimatedCheckMs,
      repairTokens: this.policy.repairTokens, blocked: options.blocked ?? false, partition: options.partition ?? 1,
      localRepairTokens: this.policy.localRepairTokens };
    return { model: CRYSTAL_MODEL, mode: this.mode, x,
      knownTokens: usage.knownTokens, unknownRequests: usage.unknownRequests,
      pricing: price, billed, missingBilledRequests: usage.requests - billed.count,
      ...chooseCrystalAction([forecastCrystal("defer", x), forecastCrystal(action, x)], this.policy) };
  }

  get activeLease(): null { return null; }

  /** Invoke after task/tool admission and before publication of an intent. */
  admit(call: Call): void {
    if (this.mode !== "enforce") return;
    const scopes = this.sourceScopes(call);
    if (call.name === "read_file") {
      invariant(inScope(call.arguments.path as string, scopes!), "read outside current crystallization scope");
    }
    if (call.name === "search_files") validateSourceSearch(call.arguments, scopes!);
    if (this.policy.suppressSameInput && call.name === "run_check" && call.arguments.name === this.binding.check &&
        this.state.stableFailureInput === this.input()) {
      invariant(false, "incremental check already failed on these exact inputs; use its existing diagnostic or change the candidate");
    }
  }

  sourceScopes(call: Call): string[] | undefined {
    return this.mode === "enforce" && isSource(call.name) ? this.binding.focus : undefined;
  }

  /** Only a typed, current, non-mutating check can witness expansion. */
  observeCheck(name: string, beforePatch: string | null, result: Json, receipt: string, ms: number): CheckObservation | null {
    if (name !== this.binding.check) return null;
    const s = this.state;
    const code = (beforePatch ?? EMPTY_PATCH) === (this.t.state.patchHash ?? EMPTY_PATCH) &&
      result && typeof result === "object" && !Array.isArray(result) && !result.error &&
      typeof result.code === "number" && Number.isInteger(result.code) && result.code >= 0 ? result.code : null;
    const observation: CheckObservation = { input: this.input(), code, receipt, ms, fence: this.t.capsule.fence };
    // An immediate retry on the same input does not improve the prior.
    if (s.check?.input !== observation.input) {
      s.checks++;
      if (code === null) s.unknownChecks++;
      else if (code !== 0) s.failures++;
    }
    s.check = observation;
    s.mark = code === 0 ? "CHECKED" : "OPEN";
    // An existing deterministic check annotation permits a same-input
    // no-repeat constraint. Ordinary flaky or unknown checks stay callable.
    if (this.policy.suppressSameInput && code !== null && code !== 0 &&
        this.cfg.spec.checks[name]?.candidateDefectExitCodes?.includes(code) &&
        s.stableFailureInput !== observation.input) {
      const decision = this.decide("add_constraint");
      if (decision.winner.action === "add_constraint") s.stableFailureInput = observation.input;
      this.journal.checkpoint(this.t, "crystallization.constraint", { observation, ...decision });
    }
    return observation;
  }

  invalidate(verification: string, failed: boolean): void {
    const s = this.state;
    const decision = this.decide("rollback");
    s.invalidations += Number(s.mark === "CHECKED" && failed);
    if (failed) s.rework++;
    else s.verificationUnknown++;
    s.mark = "STALE";
    s.check = null;
    s.stableFailureInput = null;
    // The independent verifier owns code acceptance. Roll back the provisional
    // evidence and scope, keeping the current patch available for repair.
    const previousGrant = s.grant; s.grant = null;
    this.journal.checkpoint(this.t, "crystallization.rollback", { verification, previousGrant, failed,
      applied: "rollback", ...decision });
  }

  /** The initial profile never imports temporary source into the primary prompt. */
  beforeRequest(): void {
    invariant(!this.t.state.history.some(message => message.sourceLease),
      "temporary-source history requires an authorized fresh prompt generation");
    const grant = this.state.grant;
    if (!grant) return;
    this.state.grant = null;
    this.journal.queueHostUpdate(this.t, "scope_expiry", this.input(), { lease: grant.id });
  }

  planCheck(): boolean {
    const s = this.state, t = this.t.state, input = this.input();
    if (t.turns === 0 || t.toolCalls >= this.cfg.spec.budget.maxToolCalls ||
        ((t.patchHash === null || t.patchHash === EMPTY_PATCH) && !t.lastJobReceipt && !t.lastSpawnReceipt) ||
        s.check?.input === input || s.autoInput === input || s.autoChecks >= this.policy.maxAutoChecks ||
        t.debugging?.probeRequired || (this.t.capsule.task.closure?.scopeExclusions?.length &&
        checkExclusions({ tool: "run_check", args: { name: this.binding.check },
          exclusions: this.t.capsule.task.closure.scopeExclusions }).blocked)) return false;
    const decision = this.decide("verify");
    s.autoInput = input;
    if (decision.winner.action === "verify") s.autoChecks++;
    this.journal.checkpoint(this.t, "crystallization.verify", { input, ...decision });
    return this.mode === "enforce" && decision.winner.action === "verify";
  }

  split(children: Task[]): void {
    const c = this.t.capsule;
    const separated = children.every(child =>
      child.acceptance.some(a => c.task.acceptance.includes(a)) &&
      [...child.writeScope, ...(child.readScope ?? [])].every(path => inScope(path, this.binding.focus)));
    const narrowed = children.every(child => {
      const scopes = [...child.writeScope, ...(child.readScope ?? [])];
      return this.binding.focus.some(parent => !inScope(parent, scopes));
    });
    const feasible = separated && narrowed;
    const decision = feasible ? this.decide("split", { partition: Math.min(8, children.length) }) : null;
    this.journal.checkpoint(this.t, "crystallization.split", { feasible, children: children.map(child => child.id), decision });
    if (this.mode === "enforce") invariant(feasible && decision?.winner.action === "split",
      "defer decomposition without a narrower scope and a parent acceptance binding");
  }
}
