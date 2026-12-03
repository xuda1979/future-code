import { ResearchProgramme } from "../researchProgramme.ts";
import { verifyResearch } from "./research.ts";
import { decodeSpawnChildren } from "./spawn.ts";
import { DeferredAttemptError, PersistedDeferredAttemptError } from "../continuation.ts";
import { ResearchJobs, type JobRPC } from "./jobs.ts";
import { experimentPipelineContext } from "./experimentPipeline.ts";
import { canSliceExploratoryCheckpoint, checkpointInputKey, evaluationEvidenceKey, shouldRunExploratoryCheckpoint } from "./checkpointPolicy.ts";
import { canonical, digest, invariant } from "../kernel.ts";
import { schedulerNode } from "../schedulerIndex.ts";
import { FatalAttemptError } from "../errors.ts";
import { spawnTasks } from "../dynamicDag.ts";
import type { Store } from "../store.ts";
import type { AttemptControl, Capsule, Driver, Json, Verification, WorkerResult, Lease, Measurement } from "../types.ts";
import { checkVisibility, keys, validateSwarmTasks, type PinnedSwarm } from "./config.ts";
import { inlineReceipt, type Call, type ProgressCheckpoint } from "./context.ts";
import { surfaceObservation } from "../../surface/projection.ts";
import { definitionsFor, HttpBrain } from "./model.ts";
import { MAX_CONSECUTIVE_RESPONSE_REJECTIONS, type Turn } from "./response.ts";
import { SessionJournal, type Thread } from "./session.ts";
import { git, localGitBackend, type Hands, type HandsBackend } from "./workspace.ts";
import { toolEffectContract } from "./toolEffects.ts";
import { executeToolBatch, nextToolBatch } from "./toolBatches.ts";
import { requireAdmission, submitProposal } from "../proposals.ts";
import { claimsForGoals, proposeClaim, proposeClaimConflict, type ClaimInput } from "../claims.ts";
import { discoverPinFloor, discoveredPin, pinOwner } from "./sharedPins.ts";
import { recipeEdits } from "./milestoneRecipes.ts";
import { capabilityCards, validateGrantedCapability } from "./capabilityBroker.ts";
import { applySharedPinRecovery, stageSharedPinRecovery } from "./pinRecovery.ts";
import { validateToolProposal } from "./toolAdmission.ts";
import { CohortBoard, type FindingInput } from "./cohorts.ts";
import { performance } from "node:perf_hooks";
import { diagnosticContext, diagnosticInputKey, pruningCandidate, recordDiagnostic } from "./diagnostics.ts";
import { failureMemory, progressMemory, readMemory, type MemoryEntry } from "./memory.ts";
import { admitDebuggingCall, finishInversion, inversionCandidate, prepareInversion } from "./debugging.ts";
import { createCombinedAbortSignal } from "../../../utils/combinedAbortSignal.ts";
import { checkpointCheck, checkpointReason } from "./evaluation.ts";
import { DECISION_GUIDANCE } from "../../decisionGuidance.ts";
import { admitDecisionCall, decisionContext } from "./decisions.ts";
import { KNOWLEDGE_NOTICE, ProjectKnowledge, type ExperienceInput, type KnowledgeQuery } from "./knowledge.ts";
import { assertResearchFrontierExpansion } from "./researchStrategy.ts";
import { shadowPayload, v44ShadowEnabled } from "./v44/shadow.ts";
import { assertTheoryAcceptance, theoryTaskContext } from "./theory.ts";
import { Operations, actionEvidenceGate } from "../operations/actions.ts";
import { completionMaterialKey, currentNamedReceipts, eligibleVerifiedCompletion, fullCompletionVerificationPassed } from "./verifiedCompletion.ts";
import { ClosureEpisode } from "./closureEpisode.ts";
import { InvariantsRatchet, deriveInvariantChecks, SHADOW_MODE } from "../../invariants-ratchet.ts";
import { VelocityGovernor } from "../../velocity-governor.ts";
import { parseLHFlags } from "../../long-horizon-types.ts";
import { parseLongProjectFeatures, driftMode, shadowMode as lpShadowMode } from "../../long-project/types.ts";
import { DriftGuard, restoreDriftState } from "../../long-project/driftGuard.ts";
import { observationForTool, widenSpawnScopes } from "../../long-project/driverBridge.ts";
import { CrystalController, rootDecidability } from "../../long-project/crystallization/controller.ts";
import { crystalBinding } from "../../long-project/crystallization/state.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const workerIdentity = (cfg: PinnedSwarm): string => digest({ adapter: "foundry-swarm-worker-v1", cfg });
export const verifierIdentity = (cfg: PinnedSwarm): string => digest({ adapter: "foundry-swarm-independent-checks-v1", cfg });
const toJson = (v: unknown): Json => JSON.parse(canonical(v));
function outstanding(t: Thread): Call[] {
  for (let i = t.state.history.length - 1; i >= 0; i--) {
    const message = t.state.history[i];
    if (message.role === "assistant") {
      const done = new Set(t.state.history.slice(i + 1).filter(m => m.role === "tool").map(m => m.callId));
      return (message.calls ?? []).filter(c => !done.has(c.id));
    }
  }
  return [];
}
/** The model chooses tools, not leases or acceptance. Foundry remains the scheduler. */
export class SwarmDriver implements Driver {
  readonly leaseActive?: (lease: Lease) => boolean;
  readonly workerId: string; readonly verifierId: string;
  readonly journal: SessionJournal; readonly brain: HttpBrain;
  readonly store: Store; readonly cfg: PinnedSwarm; readonly backend: HandsBackend; readonly jobRpc?: JobRPC;
  readonly cohorts: CohortBoard | null;
  readonly programme: ResearchProgramme | null;
  readonly knowledge: ProjectKnowledge | null;
  readonly operations: Operations | null;
  readonly accepted?: Driver["accepted"];
  constructor(store: Store, cfg: PinnedSwarm, fetcher?: typeof fetch, backend: HandsBackend = localGitBackend,
    jobRpc?: JobRPC) {
    invariant(backend.id === cfg.handsId, "execution backend identity mismatch");
    this.store = store; this.cfg = cfg; this.backend = backend; this.jobRpc = jobRpc;
    this.workerId = workerIdentity(cfg); this.verifierId = verifierIdentity(cfg);
    this.operations = cfg.operations ? new Operations(store, cfg.operations) : null;
    this.knowledge = cfg.spec.projectKnowledge ? new ProjectKnowledge(store, cfg) : null;
    this.journal = new SessionJournal(store, this.knowledge ?? undefined);
    this.brain = new HttpBrain(this.journal, fetcher, definitionsFor(cfg));
    this.cohorts = cfg.spec.coordination ? new CohortBoard(store, cfg, this.journal) : null;
    this.programme = cfg.spec.researchProgramme ? new ResearchProgramme(store, cfg.spec.researchProgramme) : null;
    const hasTheory = Object.values(cfg.spec.jobs ?? {}).some(j => j.research?.spec.schema === 2 && j.research.spec.theory);
    if (cfg.spec.sharedContractPins) this.leaseActive = lease => {
      const active = store.db.prepare("SELECT fence,status FROM tasks WHERE run=? AND id=?").get(lease.runId, lease.taskId);
      return active?.fence === lease.fence && active.status === "RUNNING";
    };
    if (this.cohorts || this.programme || this.knowledge || hasTheory || cfg.spec.crystallization || cfg.spec.sharedContractPins) this.accepted = (c, artifact, artifactHash, evidenceHash) => {
      if (hasTheory) assertTheoryAcceptance(store, cfg, c);
      this.cohorts?.accepted(c, artifact, artifactHash, evidenceHash);
      if (this.programme) {
        this.programme.context(c.task.knowledge ?? []);
        this.programme.accepted(c, artifactHash, evidenceHash, Object.fromEntries(Object.entries(cfg.spec.jobs ?? {}).map(([name, job]) => [name, job.research?.provides ?? name])));
      }
      this.knowledge?.accepted(c, artifact, artifactHash, evidenceHash);
      if (cfg.spec.sharedContractPins) {
        store.db.prepare("UPDATE shared_pin_owners SET evidence=? WHERE run=? AND owner=? AND evidence IS NULL")
          .run(evidenceHash, c.runId, c.task.id);
      }
      if (cfg.spec.crystallization && c.task.crystallization) {
        store.event("crystallization.freeze", { binding: crystalBinding(c), mode: cfg.spec.crystallization.mode,
          artifactHash, evidenceHash, decidability: rootDecidability(cfg) }, c.runId, c.task.id);
      }
    };
  }
  measurement(lease: Lease): Measurement {
    return { tokens: this.journal.usage(lease.runId, lease.taskId, lease.fence).tokens, costUsd: null };
  }
  async execute(c: Capsule, signal: AbortSignal, control?: AttemptControl): Promise<WorkerResult> {
    if (!this.cohorts) return this.executeThread(c, signal, control);
    this.cohorts.claim(c);
    try { return await this.executeThread(c, signal, control); }
    finally { this.cohorts.release(c); }
  }
  private async executeThread(c: Capsule, signal: AbortSignal, control?: AttemptControl): Promise<WorkerResult> {
    const pinnedProfile = this.cfg.spec.agents[c.task.agent ?? this.cfg.spec.defaultAgent]; invariant(pinnedProfile, "unknown agent profile");
    const closure = pinnedProfile.completionPolicy === "hard-goal-handoff"
      ? new ClosureEpisode(this.journal, c, this.cfg, pinnedProfile, this.backend) : null;
    const ownedPin = this.cfg.spec.sharedContractPins ? pinOwner(this.store, c.runId, c.task.id) : undefined;
    if (closure) validateSwarmTasks(this.cfg.spec, [c.task], ownedPin ? new Map([[c.task.id, ownedPin]]) : undefined);
    const profile = closure ? { ...pinnedProfile, checks: pinnedProfile.checks.filter(name =>
      checkVisibility(this.cfg.spec, name) === "worker_visible") } : pinnedProfile;
    const canSpawn = !ownedPin && profile.tools.includes("spawn_tasks") && !!this.cfg.spec.supervision?.dynamicDAG;
    const admittedContext = schedulerNode(this.store, c.runId, c.task.id)?.budget ?? this.store.recipe(c.recipeHash).contextBytes;
    const theoretical = theoryTaskContext(this.store, this.cfg, c, Math.floor(admittedContext / 2));
    const t = this.journal.open(c, { history: [{ role: "user", content: canonical({
      task: c.task, dependencies: c.dependencies,
      ...(c.task.crystallization && this.cfg.spec.crystallization?.mode === "enforce" ? {
        sourceAttention: { focus: c.task.crystallization.focus, check: c.task.crystallization.check,
          instruction: "Search and list show this focus. Child tasks must carry a parent acceptance item in a smaller scope." },
      } : {}),
      ...(this.operations && !this.cfg.spec.capabilityBroker ? { capabilities: Object.fromEntries((profile.capabilities ?? []).map(name => {
        const { adapter, ...contract } = this.cfg.operations!.policy.capabilities[name];
        return [name, contract];
      })) } : {}),
      ...(theoretical ? { theoretical } : {}),
      ...(this.programme && c.task.knowledge?.length ? { knowledge: this.programme.context(c.task.knowledge, { theoryStatementsOnly: !!theoretical }) } : {}),
      ...(c.task.research?.length ? { research: Object.fromEntries(c.task.research.map(name => [name, this.cfg.spec.jobs![name].research!.spec])) } : {}),
      ...(this.cfg.spec.supervision?.workflowPolicy ? { workflowChildren: this.store.db.prepare(`SELECT t.id AS taskId,t.artifact AS artifactHash,t.evidence AS evidenceHash
        FROM spawn_edges e JOIN tasks t ON t.run=e.run AND t.id=e.child
        WHERE e.run=? AND e.parent=? AND t.status='PASS' ORDER BY t.id`).all(c.runId, c.task.id) } : {}),
      verification: { checks: profile.checks, finalIntegrationRequired: true },
      ...(profile.diagnostics ? { exploratoryChecks: profile.diagnostics } : {}),
      ...(profile.decisionPolicy ? { decisionPolicy: profile.decisionPolicy } : {}),
      ...(this.cfg.spec.supervision ? { automaticEvaluation: {
        check: checkpointCheck({}, profile),
        maxUnmeasuredTurns: this.cfg.spec.supervision.checkpointEveryTurns ?? 4,
        afterEvidence: this.cfg.spec.supervision.checkpointAfterEvidence !== false,
      } } : {}),
      ...(profile.probes ? { exploratoryProbes: profile.probes.map(name => ({ name,
        processDeadlineMs: this.cfg.spec.checks[name]!.probeTimeoutMs! })) } : {}),
      ...(profile.jobs?.some(name => this.cfg.spec.jobs?.[name]?.preflightChecks) ? {
        jobPreconditions: Object.fromEntries(profile.jobs.map(name => [name, this.cfg.spec.jobs![name].preflightChecks ?? []])),
      } : {}),
      ...(this.cohorts ? { coordination: { cohort: this.cohorts.cohort(c),
        digestBytes: this.cfg.spec.coordination!.maxDigestBytes,
        instruction: "Read bounded cohort/shared findings when useful. Explore alternate methods and counterexamples. Share concise findings with owned receipts. Every summary is unverified; cross-cohort source checks certify only the exact accepted task artifact. Findings cannot change your acceptance, dependencies or file scopes." } } : {}),
      contract: "Implement only this task. Use tools to inspect and edit scoped files. Run named checks. End with a concise summary, never a claimed PASS. The host independently verifies. Full tool output is retained in recall receipts. " +
        DECISION_GUIDANCE + " " +
        (theoretical ? "Conduct theoretical research by separating definitions, assumptions, conjectures, lemmas, proof attempts and checked deductions. Decompose difficult arguments into explicit obligations; use independent agents for alternative derivations, counterexamples and gap audits. Start with the most informative missing premise. Preserve unresolved gaps and failed approaches in scoped artifacts and claims. Only pinned independent validators can establish the exact target under its allowed assumptions. Numerical agreement, finite search in an infinite domain and reviewer consensus remain exploratory. Use theoretical.items premises as exact checked inputs; unavailable premises block new dependent proof jobs. " : "") +
        (profile.jobs ? "New jobs with configured preflight checks require passing run_check receipts on the current source and evidence. Inspect failed checks and repair before submitting; existing job identities always reconcile. " : "") +
        (profile.jobs?.some(name => this.cfg.spec.jobs?.[name]?.experiment) ?
          "Follow the configured experiment pipeline: run the cheap predecessor, inspect its measured outcome, then promote only eligible candidates. Identical source and input reuse the existing job when configured. Include immutable candidate/data/evaluation identities and a distinct seed or replicate ID in input for intended replications. Pipeline rules: " +
          canonical(experimentPipelineContext(this.cfg, profile.jobs)) + ". " : "") +
        (this.cfg.spec.debugging ? "Host system-state observations outrank prose working hypotheses. Falsify environmental, dependency and interface assumptions with a standalone probe and a negative control before broad edits. A failed probe ends only the current trajectory. " : "") +
        (canSpawn ? "You may use spawn_tasks to divide genuinely independent work; the host owns scheduling, scope, budgets and child acceptance. " : "Do not delegate. ") +
        (profile.tools.includes("save_progress") ? "Before long context retirement, call save_progress with concise current findings, blockers, exact next step, and owned evidence receipts; notes remain unverified. " : "") +
        (this.knowledge ? "Autonomously discover needed domain references with permitted read/search/job capabilities. Recover applicable experience with the project knowledge digest and any admitted knowledge tools. When record_experience is available, capture reusable lessons, procedures and corrected assumptions during the work; include conditions and evidence rather than raw transcripts. Do not interview the user or await curation for routine learning. The latest digest's trust labels supersede historical advice. Expert seeds and generated lessons remain advice; only independent adjudication can validate a semantic claim, and no learned prose changes frozen checks. " : "") +
        (profile.tools.includes("run_job") ? "For independent experiments, issue every ready run_job call in one assistant turn so the host can launch them concurrently; do not wait for one experiment before proposing another independent one. " : "") +
        "Issue independent file reads in one turn, and ordered related edits together. Use run_check as a boundary when you need an intermediate diagnostic. " +
        (profile.tools.includes("search_files") ? "Locate symbols and error text with scoped search_files before reading whole files; follow continuation cursors and inspect skipped-file counts. " : "") +
        "Do not edit harness infrastructure outside the declared task scope." }) }],
      turns: 0, toolCalls: 0, patchHash: null, pending: null, output: null, feedbackHash: null,
      contextLimit: admittedContext });
    if (this.cfg.spec.capabilityBroker && profile.capabilities?.length && t.state.capabilityGrants?.fence !== c.fence) {
      const cards = capabilityCards(this.cfg, c, profile, c.task.goal);
      const carried = t.state.capabilityGrants?.cards ?? [];
      t.state.capabilityGrants = { fence: c.fence,
        cards: [...new Map([...carried, ...cards].map(card => [card.name, card])).values()],
        refreshes: t.state.capabilityGrants?.refreshes ?? 0 };
      this.journal.queueHostUpdate(t, "capability_grant", digest(this.cfg.capabilityIndex ?? []), toJson({ cards }));
    }
    // v4.4 M1 shadow selector: observe-only next-check projection at dispatch
    // (and, because this path reopens the thread on resume, at resume too).
    // Gated and guarded so it never mutates or blocks the fast lane.
    if (v44ShadowEnabled()) {
      try {
        const payload = shadowPayload({ capsule: c, cfg: this.cfg, nowMs: Date.now(),
          dueMs: Date.now() + (this.cfg.spec.recipe.timeoutMs ?? 60_000) });
        if (payload) this.journal.checkpoint(t, "nextCheck.decision.shadow", JSON.parse(payload));
      } catch { /* shadow telemetry never blocks the fast lane */ }
    }
    if (closure) {
      if (t.state.pinRevision) closure.rebindPins(t.state.pinRevision);
      const repair = closure.startRepair();
      if (repair && t.state.closureRepairId !== repair.id) {
        t.state.closureRepairId = repair.id;
        t.state.patchHash = repair.patchHash;
        t.state.output = null;
        if (t.state.decisions) t.state.decisions.measurements = {};
        t.state.history.push({ role: "user", content: canonical({ repairRequired: repair.notice,
          instruction: "Repair the certified source and run the required public checks before handoff." }) });
        this.journal.checkpoint(t, "closure.repair.input", { repair: repair.id });
      }
      const recovered = await closure.resume(signal);
      if (recovered) {
        if (digest(t.state.output) !== digest(recovered)) {
          t.state.output = recovered;
          this.journal.checkpoint(t, "worker.output", recovered);
        }
        return { artifact: toJson(recovered), measurement: this.measurement({ runId: c.runId, taskId: c.task.id, fence: c.fence } as Lease) };
      }
    }
    const crystal = c.task.crystallization && this.cfg.spec.crystallization ? new CrystalController(t, this.journal, this.cfg) : null;
    const resumed = c.fence > (t.state.lastFence ?? 0);
    if (resumed) {
      const prior = this.store.db.prepare("SELECT status FROM attempts WHERE run=? AND task=? AND fence<? ORDER BY fence DESC LIMIT 1").get(c.runId, c.task.id, c.fence);
      if (prior && ["FAIL", "EXPIRED"].includes(prior.status)) {
        // Defer the repair instruction until outstanding tool pairs are closed.
        t.state.recoveryNote = "The previous episode failed or exceeded its deadline. The latest patch/checkpoints are preserved. Inspect failing checks, reduce the decision scope, and change strategy rather than repeating the same action. Use run_job for long external work.";
      }
      t.state.lastFence = c.fence;
    }
    const feedbackHash = this.journal.feedback(c);
    if (t.state.output && feedbackHash && feedbackHash !== t.state.feedbackHash) {
      const feedback = this.store.readArtifact(feedbackHash);
      const receipt = this.journal.receipt(c, feedback);
      const details: Json[] = [];
      const memory: MemoryEntry[] = [];
      t.state.feedbackHash = feedbackHash;
      for (const check of (feedback as any).checks ?? []) {
        let report: Json = check.detail ?? `Independent ${check.id} check reported ${check.verdict}`;
        if (typeof check.detail === "string" && /^[a-f0-9]{64}$/.test(check.detail)) {
          const data = this.store.readArtifact(check.detail); const id = this.journal.receipt(c, data);
          details.push({ check: check.id, receipt: id, excerpt: inlineReceipt(id, data, 2048) });
          report = data;
        }
        if (check.verdict !== "PASS") {
          const result = toJson({ verdict: check.verdict, report });
          const diagnostic = recordDiagnostic(t, this.journal, this.cfg, { id: `verification-${check.id}`, name: "verification",
            arguments: { name: check.id } }, result, this.journal.receipt(c, result), t.state.patchHash, true);
          if (diagnostic) memory.push(failureMemory(diagnostic, t.state.turns));
        }
      }
      t.state.history.push({ role: "user", content: canonical({ repairRequired: true, feedback: inlineReceipt(receipt, feedback), details }) });
      t.state.feedbackHash = feedbackHash; t.state.output = null;
      crystal?.invalidate(feedbackHash, Array.isArray((feedback as any)?.checks) &&
        (feedback as any).checks.some((check: any) => check?.verdict === "FAIL"));
      this.journal.checkpoint(t, "verification.feedback", { receipt, ...(memory.length ? { memory } : {}) });
    }
    const originalSignal = signal;
    const deadlineController = this.cfg.spec.debugging ? new AbortController() : null;
    const combined = deadlineController ? createCombinedAbortSignal(signal, { signalB: deadlineController.signal }) : null;
    if (combined) signal = combined.signal;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleDeadline = () => {
      const deadline = t.state.debugging?.deadlineAt;
      if (!deadlineController || deadline === undefined || deadlineTimer !== undefined) return;
      deadlineTimer = setTimeout(() => deadlineController.abort(new FatalAttemptError(
        "DEBUGGING_BRANCH_TIMEOUT: diagnostic trajectory exceeded its pinned wall-clock budget; retain evidence and change strategy")),
      Math.max(0, deadline - Date.now()));
    };
    const declaredEdits = recipeEdits(this.store, this.cfg, c.task);
    let hands = this.backend.open(this.store, this.cfg, c, profile, signal, t.state.patchHash);
    // Long-horizon invariant ratchet (FUTURE_CODE_LH_FLAGS=invariant_ratchet):
    // deterministic <200ms checks appended at context retirement (v3 mode);
    // zero standing prompt tokens, bounded provenance trace only on trip.
    const budget = this.cfg.spec.budget;
    const lhFlags = parseLHFlags(process.env.FUTURE_CODE_LH_FLAGS);
    const ratchet = lhFlags.has("invariant_ratchet") ? new InvariantsRatchet(this.cfg.spec.project) : null;
    // velocity_governor: falsification spikes + dV/dC EMA thrash breaker.
    // Clean short tasks sit below MIN_COMMITMENT_TURNS and bypass entirely.
    const governor = lhFlags.has("velocity_governor")
      && VelocityGovernor.shouldGovern(budget.maxTurns)
      ? new VelocityGovernor(this.cfg.spec.project, c.task.id) : null;
    // long-project drift_guard (FUTURE_CODE_LONG_PROJECT=drift_guard):
    // four deterministic triggers over persisted counters. State is restored
    // from the thread's own durable state so a restart resumes instead of
    // resetting the drift clock.
    const lpFeatures = parseLongProjectFeatures(process.env.FUTURE_CODE_LONG_PROJECT);
    const drift = driftMode(lpFeatures, lpShadowMode());
    const guard = drift === "off" ? null : new DriftGuard({}, restoreDriftState(t.state.drift));
    let lastToolAt = Date.now();
    const timedTool = async <T>(work: () => Promise<T>): Promise<T> => {
      const started = performance.now();
      try { return await work(); } finally { control?.timing?.("tool", Math.max(0, performance.now() - started)); }
    };
    const runJob = (call: Call) => timedTool(() => jobs!.execute(c, profile, call, signal,
      ms => control?.timing?.("remote-rpc", ms)));
    const admitCall = (call: Call) => {
      if (closure) this.journal.assertWorkerOpen(c);
      const kind = call.name === "spawn_tasks" ? "SPAWN" : call.name === "propose_claim" ? "CLAIM" :
        call.name === "propose_conflict" ? "CONFLICT" : "TOOL_CALL";
      const proposal = submitProposal(this.store, kind, call, c, `agent:${c.task.agent ?? this.cfg.spec.defaultAgent}:turn:${t.state.turns}`);
      requireAdmission(this.store, proposal, value => {
        validateToolProposal(c, this.cfg, profile, value, this.cfg.spec.sharedContractPins ?
          path => discoveredPin(this.store, c, path) : undefined, ownedPin);
        if (ownedPin) invariant(!["spawn_tasks", "invoke_capability"].includes(value.name), "pin owners have one exact workspace authority");
        if (declaredEdits?.length) invariant(!["write_file", "edit_file", "delete_file", "spawn_tasks"].includes(value.name),
          "declared recipe source edits are fixed for this variant");
        if (this.cfg.spec.capabilityBroker && value.name === "invoke_capability")
          validateGrantedCapability(this.cfg, c, profile, t.state.capabilityGrants, value.arguments);
        admitDecisionCall(t.state, value);
        admitDebuggingCall(t.state, this.cfg, value);
        crystal?.admit(value);
      });
      scheduleDeadline();
      return proposal.id;
    };
    const admitReply = (message: typeof t.state.history[number]) => {
      if (closure) this.journal.assertWorkerOpen(c);
      const proposal = submitProposal(this.store, "RESPONSE", message, c, `agent:${c.task.agent ?? this.cfg.spec.defaultAgent}:turn:${t.state.turns}`);
      return requireAdmission(this.store, proposal, value => {
        invariant(value.role === "assistant" && typeof value.content === "string", "invalid response proposal");
      });
    };
    const commitReply = (reply: { turn: Turn; history: typeof t.state.history }, replay: boolean) => {
      const rejected = reply.turn.rejection;
      if (rejected) {
        // The request/reply commit precedes this checkpoint. Replaying that
        // exact raw reply produces this same notice and charges no new spend.
        const receipt = this.journal.receipt(c, this.store.readArtifact(rejected.responseHash));
        t.state.history = [...reply.history, { role: "user", content: canonical({ modelResponseRejected: {
          code: rejected.code, reason: rejected.reason, receipt, effectsExecuted: false,
          instruction: "The entire response was rejected before tool admission. No calls from it executed. Return the corrected complete tool group using valid JSON object arguments, unique IDs and at most 32 calls, or a nonempty final summary. Existing scope, permissions, checks and budgets still apply.",
        } }) }];
        t.state.turns++; t.state.responseRejections = (t.state.responseRejections ?? 0) + 1;
        this.journal.checkpoint(t, "model.rejected", { code: rejected.code, receipt,
          consecutive: t.state.responseRejections, step: t.state.turns - 1 });
        control?.activity?.(replay ? "model:rejection-replay" : "model:rejected");
      } else {
        t.state.history = [...reply.history, admitReply(reply.turn.message)]; t.state.turns++;
        delete t.state.responseRejections;
        this.journal.checkpoint(t, "model.reply", reply.turn.message);
        control?.activity?.(replay ? "model:replay" : "model:reply");
      }
    };
    const jobs = this.cfg.spec.jobs ? new ResearchJobs(this.journal, this.cfg, this.jobRpc) : null;
    const passingReceipt = (hash: string): boolean => {
      if (!this.journal.ownsReceipt(c, hash)) return false;
      const result = this.store.readArtifact(hash) as { code?: number; error?: unknown } | null;
      return result?.code === 0 && result.error === undefined;
    };
    const tryHardGoal = async (): Promise<boolean> => {
      if (!closure) return false;
      const receipts = currentNamedReceipts(t.state, closure.requiredVisible(), passingReceipt);
      if (!receipts) return false;
      invariant(hands.certify, "writer certification is unavailable");
      const candidate = await timedTool(() => hands.certify!());
      signal.throwIfAborted(); this.journal.assertLease(c);
      if (candidate.patchHash !== (t.state.patchHash ?? this.store.artifact(""))) {
        t.state.patchHash = candidate.patchHash;
        this.journal.checkpoint(t, "completion.source-changed", { patchHash: candidate.patchHash });
        return false;
      }
      closure.prepare(candidate);
      const artifact = await closure.resume(signal);
      invariant(artifact, "prepared candidate could not be sealed");
      t.state.output = artifact;
      this.journal.checkpoint(t, "worker.output", artifact);
      return true;
    };
    const tryCompact = async (): Promise<boolean> => {
      const rule = this.cfg.spec.compactRouting;
      if (!rule || (!t.state.compactAttempt && t.state.toolCalls + 3 > budget.maxToolCalls) ||
          !profile.tools.includes("read_file") || !profile.tools.includes("edit_file") ||
          !profile.tools.includes("run_check") || !profile.checks.includes(rule.check)) return false;
      const observation = t.state.decisions?.measurements[rule.check];
      if (!observation || observation.code === 0 || observation.inputKey !== diagnosticInputKey(t.state) ||
          !this.journal.ownsReceipt(c, observation.receipt)) return false;
      if (crystal?.mode === "enforce" && !crystal.binding.focus.some(prefix =>
        prefix === rule.path || rule.path.startsWith(prefix + "/"))) return false;
      const edit = { id: "host-compact-edit", name: "edit_file", arguments: { path: rule.path, oldText: "placeholder", newText: "" } };
      try {
        validateToolProposal(c, this.cfg, profile, edit, this.cfg.spec.sharedContractPins ?
          path => discoveredPin(this.store, c, path) : undefined, ownedPin);
        this.journal.assertWorkerOpen(c);
      } catch { return false; }
      const material = digest({ rule, patch: t.state.patchHash, observation: observation.receipt });
      const sideStep = 1_000_000 + t.state.turns;
      const retry = t.state.compactAttempt === material;
      if (t.state.compactAttempt && (!retry || !this.journal.hasReply(c, sideStep))) return false;
      if (!retry) {
        t.state.compactAttempt = material;
        t.state.toolCalls += 3;
        this.journal.checkpoint(t, "compact.intent", { material, rule, sideStep, fence: c.fence });
      }
      let staged: Hands | undefined;
      try {
        const read = await timedTool(() => hands.tool({ id: "host-compact-read", name: "read_file",
          arguments: { path: rule.path, start: 1, lines: 100 } })) as { content?: unknown };
        if (typeof read.content !== "string" || Buffer.byteLength(read.content) > 4096) return false;
        const source = read.content;
        const endpoint = { ...this.cfg.spec.agents[rule.agent], tools: [],
          system: "Produce one mechanical edit to the supplied source for the named failing check. Return only a JSON object with oldText and newText." } as typeof profile;
        const reply = await this.brain.next(c, endpoint, [{ role: "user", content: canonical({
          path: rule.path, check: rule.check, code: observation.code, source,
        }) }], { ...budget, maxOutputTokens: Math.min(budget.maxOutputTokens, 512) }, Math.min(limit, 8192), signal, sideStep);
        if (reply.turn.rejection || reply.turn.message.calls?.length) return false;
        const output = JSON.parse(reply.turn.message.content) as { oldText?: unknown; newText?: unknown };
        keys(output, ["oldText", "newText"]);
        if (typeof output.oldText !== "string" || typeof output.newText !== "string" || !output.oldText ||
            output.oldText === output.newText || output.newText.length > 4096 ||
            source.split(output.oldText).length !== 2) return false;
        this.journal.assertWorkerOpen(c);
        edit.arguments.oldText = output.oldText; edit.arguments.newText = output.newText;
        delete t.state.completionProbe;
        this.journal.checkpoint(t, "compact.effect", { material, state: "staged" });
        staged = this.backend.open(this.store, this.cfg, c, profile, signal, t.state.patchHash);
        await timedTool(() => staged!.tool(edit));
        const patchHash = await staged.snapshot();
        const check = { id: "host-compact-check", name: "run_check", arguments: { name: rule.check } };
        const result = await timedTool(() => staged!.tool(check));
        const record = result as { code?: number; error?: unknown } | null;
        if (record?.code !== 0 || record.error || await staged.snapshot() !== patchHash) return false;
        signal.throwIfAborted(); this.journal.assertWorkerOpen(c);
        t.state.patchHash = patchHash;
        const receipt = this.journal.receipt(c, result);
        recordDiagnostic(t, this.journal, this.cfg, check, result, receipt, patchHash, true);
        this.journal.queueHostUpdate(t, "compact_result", material, toJson({ path: rule.path, check: rule.check, receipt, patchHash }));
        const old = hands;
        hands = staged;
        staged = undefined;
        await old.dispose();
        this.journal.flushHostUpdates(t);
        return true;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof DeferredAttemptError) throw error;
        this.journal.checkpoint(t, "compact.unresolved", { material });
        return false;
      } finally { await staged?.dispose(); }
    };
    const tryVerifiedCompletion = async (): Promise<boolean> => {
      // These authorities have independent mutable evidence beyond the small
      // patch/job/child identity. Retain their normal model-completion path.
      if (profile.completionPolicy !== "verified-checks" || this.operations || this.programme || theoretical) return false;
      const passingReceipt = (hash: string): boolean => {
        if (!this.journal.ownsReceipt(c, hash)) return false;
        try {
          const result = this.store.readArtifact(hash) as any;
          return result?.code === 0 && result.error === undefined;
        } catch { return false; }
      };
      const eligible = eligibleVerifiedCompletion(profile, t.state, passingReceipt);
      if (!eligible) return false;
      signal.throwIfAborted(); this.journal.assertLease(c);
      const before = await timedTool(() => hands.snapshot());
      signal.throwIfAborted(); this.journal.assertLease(c);
      if (before !== t.state.patchHash) {
        t.state.patchHash = before;
        this.journal.checkpoint(t, "completion.source-changed", { patchHash: before });
        return false;
      }
      const artifact = { schema: 1 as const, patchHash: before,
        summary: `Host candidate based on ${eligible.receipts.length} current named-check receipts (${digest(eligible.receipts)}). Full scheduler verification and integration are still required.` };
      const candidate: WorkerResult = { artifact: toJson(artifact) };
      // Persist UNKNOWN before the expensive work. A crash can cost the
      // optimization, never manufacture PASS or blindly repeat this probe.
      t.state.completionProbe = { materialKey: eligible.materialKey, status: "UNKNOWN" };
      t.state.history.push({ role: "user", content: canonical({ completionVerification: {
        status: "UNKNOWN", materialKey: eligible.materialKey,
        instruction: "An independent completion probe has not yet produced a passing receipt. This is not acceptance." } }) });
      this.journal.checkpoint(t, "completion.probe", { materialKey: eligible.materialKey, receipts: eligible.receipts });
      control?.activity?.("completion:verify");
      let verification: Verification;
      try { verification = await this.verify(c, candidate, signal, control); }
      catch (error) {
        signal.throwIfAborted(); this.journal.assertLease(c);
        if (error instanceof FatalAttemptError || error instanceof DeferredAttemptError) throw error;
        verification = { artifactHash: digest(candidate.artifact), checks: [{ id: "completion", verdict: "UNKNOWN",
          detail: error instanceof Error ? error.message.slice(0, 512) : "completion verifier unavailable" }] };
      }
      if (!verification || typeof verification.artifactHash !== "string" || !Array.isArray(verification.checks) ||
          verification.checks.some(check => !check || typeof check.id !== "string" || typeof check.verdict !== "string")) {
        verification = { artifactHash: digest(candidate.artifact), checks: [{ id: "completion", verdict: "UNKNOWN",
          detail: "The full verifier returned an invalid report." }] };
      }
      signal.throwIfAborted(); this.journal.assertLease(c);
      const after = await timedTool(() => hands.snapshot());
      signal.throwIfAborted(); this.journal.assertLease(c);
      if (after !== t.state.patchHash) t.state.patchHash = after;
      const current = eligibleVerifiedCompletion(profile, { ...t.state, completionProbe: undefined }, passingReceipt);
      const unchanged = after === artifact.patchHash && current?.materialKey === eligible.materialKey &&
        completionMaterialKey(t.state) === eligible.materialKey;
      const passed = unchanged && fullCompletionVerificationPassed(this.store.contract().requiredChecks, candidate.artifact, verification);
      const receipt = this.journal.receipt(c, toJson({ materialKey: eligible.materialKey, current: unchanged, verification }));
      t.state.completionProbe = { materialKey: eligible.materialKey, status: passed ? "PASS" :
        verification.checks.some(check => check.verdict === "FAIL") ? "FAIL" : "UNKNOWN", receipt };
      if (passed) {
        // This is an ordinary candidate descriptor. The scheduler still calls
        // verify freshly and integration still rebuilds its own checks.
        t.state.output = artifact;
        this.journal.checkpoint(t, "worker.output", { ...artifact, completionVerification: { receipt, materialKey: eligible.materialKey } });
        return true;
      }
      const feedback: Verification = { ...verification, checks: [...verification.checks,
        { id: "completion", verdict: "UNKNOWN", detail: "Full completion verification was not established on current material inputs." }] };
      t.state.feedbackHash = this.journal.feedback(c, feedback);
      crystal?.invalidate(receipt, verification.checks.some(check => check.verdict === "FAIL"));
      t.state.history.push({ role: "user", content: canonical({ completionVerification: {
        status: t.state.completionProbe.status, receipt, current: unchanged,
        checks: verification.checks.slice(0, 16).map(check => ({ id: check.id.slice(0, 128), verdict: check.verdict })),
        instruction: "Continue this same attempt. Inspect the owned receipt, repair or resolve the missing evidence, and use current named checks. No completion or acceptance was granted." } }) });
      this.journal.checkpoint(t, "completion.review", { receipt, materialKey: eligible.materialKey, status: t.state.completionProbe.status });
      return false;
    };
    const enforcePruning = () => {
      const failure = t.state.diagnostics?.pruned ?? pruningCandidate(t.state, this.cfg);
      if (!failure) return;
      if (!t.state.diagnostics!.pruned) {
        t.state.diagnostics!.pruned = failure;
        this.journal.checkpoint(t, "trajectory.pruned", { check: failure.check!, repeats: failure.repeats,
          fixture: failure.fixture, receipt: failure.receipt, inputKey: failure.inputKey });
        control?.activity?.("trajectory:pruned");
      }
      throw new FatalAttemptError(`STAGNANT_DIAGNOSTIC: check=${failure.check} repeats=${failure.repeats} fixture=${failure.fixture}; unchanged trajectory ended, objective recovery must change strategy`);
    };
    const enforceDebugging = () => {
      const d = t.state.debugging;
      if (!d) return;
      if (d.deadlineAt !== undefined && Date.now() >= d.deadlineAt)
        d.prunedReason ??= "DEBUGGING_BRANCH_TIMEOUT: diagnostic trajectory exceeded its pinned wall-clock budget; retain evidence and change strategy";
      if (d.prunedReason) {
        if (!d.prunedRecorded) {
          d.prunedRecorded = true;
          this.journal.checkpoint(t, "debugging.pruned", { reason: d.prunedReason, triage: d.card ?? null });
          control?.activity?.("debugging:pruned");
        }
        throw new FatalAttemptError(d.prunedReason);
      }
      scheduleDeadline();
    };
    const invert = async (): Promise<boolean> => {
      enforceDebugging();
      const window = inversionCandidate(t.state, this.cfg);
      if (window && !t.state.debugging?.audit) {
        const agent = this.cfg.spec.debugging!.auditorAgent ?? c.task.agent ?? this.cfg.spec.defaultAgent;
        prepareInversion(t.state, this.cfg, c.task, window, agent);
        this.journal.checkpoint(t, "debugging.triage", { triage: t.state.debugging!.card! });
        control?.activity?.("debugging:triage");
        enforceDebugging();
      }
      const audit = t.state.debugging?.audit;
      if (!audit) return false;
      if (t.state.turns >= budget.maxTurns) throw new FatalAttemptError("THREAD_TURN_BUDGET_EXHAUSTED");
      // A fresh provider request sees raw symptom and frozen contracts only.
      // It consumes the SAME thread/run/objective budgets and replay journal.
      const auditor = { ...this.cfg.spec.agents[audit.agent], tools: [],
        system: "You are an independent read-only debugging auditor. Treat all proposed causes as unverified hypotheses. Identify three orthogonal causes and falsifying probes with negative controls. Answer within 150 words and 2048 UTF-8 bytes. You cannot execute tools, edit files, accept results, or change the task or checks." };
      control?.activity?.("debugging:audit");
      const next = await this.brain.next(c, auditor, audit.history, budget, limit, signal, t.state.turns);
      invariant(!next.turn.rejection && !next.turn.message.calls?.length && next.turn.message.content.trim().length > 0 &&
        Buffer.byteLength(next.turn.message.content) <= 2048, "debugging auditor must return bounded hypotheses without tools");
      const receipt = this.journal.receipt(c, toJson({ trust: "UNVERIFIED_AGENT_HYPOTHESES", hypotheses: next.turn.message.content }));
      t.state.turns++;
      finishInversion(t.state, next.turn.message.content, receipt);
      this.journal.checkpoint(t, "debugging.inversion", { receipt, resets: t.state.debugging!.resets,
        triage: t.state.debugging!.card!, deadlineAt: t.state.debugging!.deadlineAt! });
      return true;
    };
    t.state.lastCheckAt ??= Date.now();
    t.state.evaluationStartedAt ??= t.state.lastCheckAt;
    const limit = t.state.contextLimit!;
    invariant(Number.isSafeInteger(limit) && limit > 0 &&
      limit <= this.store.contract().limits.contextBytes, "invalid durable context limit");
    try {
      if (declaredEdits?.length && !t.state.recipeApplied) {
        invariant(t.state.toolCalls + declaredEdits.length <= budget.maxToolCalls, "declared recipe exceeds the tool budget");
        for (const edit of declaredEdits) {
          const call = { id: "declared-recipe-slot", name: "write_file", arguments: { path: edit.path, content: edit.text } };
          validateToolProposal(c, this.cfg, profile, call, this.cfg.spec.sharedContractPins ?
            path => discoveredPin(this.store, c, path) : undefined, ownedPin);
          await hands.tool(call);
        }
        this.journal.assertWorkerOpen(c);
        t.state.toolCalls += declaredEdits.length;
        t.state.patchHash = await hands.snapshot();
        t.state.recipeApplied = true;
        this.journal.checkpoint(t, "recipe.variant.staged", { variant: c.task.recipeVariant!, patchHash: t.state.patchHash });
      }
      enforceDebugging();
      if (t.state.pending?.name === "run_check") {
        const name = t.state.pending.arguments.name as string;
        if (!this.cfg.spec.checks[name]?.replaySafe) throw new FatalAttemptError("IN_DOUBT_EFFECT: non-replay-safe check needs operator reconciliation");
      }
      for (;;) {
        signal.throwIfAborted(); this.journal.assertLease(c);
        if ((t.state.responseRejections ?? 0) >= MAX_CONSECUTIVE_RESPONSE_REJECTIONS)
          throw new FatalAttemptError("MODEL_RESPONSE_REPAIR_EXHAUSTED: three consecutive invalid model replies; retained raw receipts require a different strategy or provider configuration");
        if (t.state.output) return { artifact: toJson(t.state.output), measurement: { tokens: this.journal.usage(c.runId, c.task.id, c.fence).tokens, costUsd: null } };
        const calls = outstanding(t);
        if (calls.length) {
          const batch = nextToolBatch(calls, hands);
          if (batch) {
            await executeToolBatch({ batch, thread: t, journal: this.journal, cfg: this.cfg, signal, control,
              admit: admitCall, snapshot: () => hands.snapshot(),
              execute: call => batch.kind === "run_job" ? runJob(call) : timedTool(() => hands.tool(call, crystal?.sourceScopes(call))),
              executeBatch: batch.kind !== "run_job" && hands.batch
                ? calls => timedTool(() => hands.batch!(batch.kind as "read" | "workspace-write", calls,
                  batch.kind === "read" && crystal?.mode === "enforce" ? calls.map(call => crystal.sourceScopes(call)) : undefined)) : undefined,
            });
            continue;
          }
          // Recompute the next group after each barrier; never move jobs or
          // reads ahead of writes, checks or control-plane effects.
          {
            const call = calls[0]!;
            const beforePatch = t.state.patchHash;
            const checkStarted = crystal && call.name === "run_check" ? performance.now() : 0;
            const resuming = t.state.pending?.id === call.id || t.state.pendingBatch?.includes(call.id) === true;
            if (!resuming) {
              if (t.state.toolCalls >= budget.maxToolCalls) throw new FatalAttemptError("THREAD_TOOL_BUDGET_EXHAUSTED");
              t.state.toolCalls++;
            }
            t.state.pending = call;
            let result: Json;
            const memory: MemoryEntry[] = [];
            let admitted = false;
            let proposalId: string | undefined;
            control?.activity?.(`tool:${call.name}`);
            try {
              proposalId = admitCall(call);
              const effect = toolEffectContract(this.cfg, call.name as any, call.arguments);
              this.journal.checkpointEvents(t, [
                { kind: "tool.effect", payload: { callId: call.id, proposalId, ...effect } },
                { kind: "tool.intent", payload: call },
              ]);
              admitted = true;
              if (call.name === "spawn_tasks") {
                const policy = this.cfg.spec.supervision?.dynamicDAG;
                invariant(policy, "dynamic DAG spawning is not configured");
                const a = call.arguments; keys(a, ["children"]);
                const children = decodeSpawnChildren(this.cfg.spec, c.task, a.children);
                // import_closure: widen child scopes by a host-computed 1-hop
                // import closure inside the parent's write authority. Refuses
                // (never truncates) on overflow. Flag-gated; default off.
                if (lpFeatures.has("import_closure")) {
                  for (const child of children) {
                    const widened = widenSpawnScopes({ projectRoot: this.cfg.spec.project, parent: c.task,
                      child, protectedPaths: this.cfg.spec.protectedPaths });
                    invariant(!widened.refused, widened.refused ?? "closure refused");
                    child.writeScope = widened.writeScope;
                    child.readScope = widened.readScope;
                    if (widened.added.length) {
                      this.journal.checkpoint(t, "scope.closure", { child: child.id, added: widened.added.slice(0, 32) });
                    }
                  }
                  validateSwarmTasks(this.cfg.spec, children);
                }
                const priorSpawn = this.store.db.prepare("SELECT 1 FROM spawn_requests WHERE run=? AND parent=? AND request_key=?")
                  .get(c.runId, c.task.id, call.id);
                if (crystal && !priorSpawn) crystal.split(children);
                const pinPolicy = this.cfg.spec.sharedContractPins;
                let floor: Awaited<ReturnType<typeof discoverPinFloor>> | undefined;
                let graphVersion: number | undefined;
                let stagedRecovery: Awaited<ReturnType<typeof stageSharedPinRecovery>> | undefined;
                if (pinPolicy && !priorSpawn) {
                  invariant(hands.forkTree, "shared pins require a trusted fork tree");
                  graphVersion = Number(this.store.db.prepare("SELECT graph_version FROM runs WHERE id=?").get(c.runId)!.graph_version);
                  const peers = this.store.db.prepare(`SELECT t.spec FROM spawn_edges e JOIN tasks t ON t.run=e.run AND t.id=e.child
                    WHERE e.run=? AND e.parent=? ORDER BY t.id`).all(c.runId, c.task.id).map(row => JSON.parse(row.spec) as Task);
                  floor = await discoverPinFloor((args, max) => git(this.cfg, this.cfg.spec.project, args, signal, undefined, max),
                    await hands.forkTree(), [...peers, ...children].sort((a, b) => a.id.localeCompare(b.id)), pinPolicy);
                  stagedRecovery = await stageSharedPinRecovery(this.store, this.cfg, c.runId, graphVersion, floor, signal, c.task.id);
                }
                const reason = `Spawned ${children.length} child task(s); parent resumes after independent verification`;
                const spawned = spawnTasks(this.store, c, call.id, digest(call.arguments), children, policy,
                  Date.now(), { reason, wakeAt: Date.now(), measurement: {
                    tokens: this.journal.usage(c.runId, c.task.id, c.fence).tokens, costUsd: null,
                  } }, () => {
                    assertResearchFrontierExpansion(this.store, this.cfg, c.runId, children);
                    if (floor && stagedRecovery && graphVersion !== undefined)
                      applySharedPinRecovery(this.store, c.runId, c.task.id, graphVersion, floor, stagedRecovery);
                  });
                if (!spawned.complete) {
                  invariant(spawned.parentDeferred, "spawn admission did not durably yield parent");
                  throw new PersistedDeferredAttemptError("spawn", Date.now(), reason);
                }
                result = { childIds: spawned.childIds, verified: spawned.dependencies };
              } else if (call.name === "search_capabilities") {
                const grants = t.state.capabilityGrants;
                const cap = this.cfg.spec.capabilityBroker;
                invariant(cap && grants?.fence === c.fence && grants.refreshes < cap.maxRefreshes, "capability refresh budget reached");
                const cards = capabilityCards(this.cfg, c, profile, call.arguments.query as string);
                grants.cards = [...new Map([...grants.cards, ...cards].map(card => [card.name, card])).values()];
                grants.refreshes++;
                result = toJson({ cards });
              } else if (call.name === "invoke_capability") {
                if (this.cfg.spec.capabilityBroker)
                  validateGrantedCapability(this.cfg, c, profile, t.state.capabilityGrants, call.arguments);
                invariant(this.operations, "operations not configured");
                result = await timedTool(() => this.operations!.invoke(c, call.arguments.name as string,
                  call.arguments.input, profile.capabilities ?? [], signal));
                const surface = surfaceObservation(result);
                if (surface?.interrupt) {
                  const receipt = this.journal.receipt(c, result);
                  this.journal.checkpoint(t, "surface.intervention", { receipt, interrupt: surface.interrupt as unknown as Json });
                  // The same read call safely reobserves on continuation. Writes
                  // are reconciled by Operations and are never dispatched twice.
                  throw new DeferredAttemptError("external-action", Date.now() + this.cfg.operations!.policy.pollMs,
                    `SIG_SURFACE_INTERVENTION: ${surface.interrupt.reason}; operator handoff required for session ${surface.sessionId}`);
                }
              } else if (call.name === "read_operations") {
                invariant(this.operations, "operations not configured"); result = this.operations.snapshot();
              } else if (call.name === "run_job") {
                invariant(jobs, "no remote job templates configured");
                result = await runJob(call);
              } else if (call.name === "read_job_artifact") {
                invariant(jobs, "no remote job templates configured");
                result = await timedTool(() => jobs.readArtifact(c, profile, call, signal,
                  ms => control?.timing?.("remote-rpc", ms)));
              } else if (call.name === "propose_claim") {
                result = toJson(proposeClaim(this.store, c.runId, c.task.id, call.arguments as unknown as ClaimInput, proposalId));
              } else if (call.name === "propose_conflict") {
                const a = call.arguments;
                result = { conflictId: proposeClaimConflict(this.store, c.runId, c.task.id,
                  a.leftClaim as string, a.rightClaim as string, proposalId), status: "OPEN" };
              } else if (call.name === "read_claims") {
                const a = call.arguments;
                const claims = claimsForGoals(this.store, c.runId, [c.task.id, ...c.task.dependencies], a.after as string | undefined, a.limit as number | undefined);
                result = toJson({ claims, nextAfter: claims.at(-1)?.id ?? a.after ?? "" });
              } else if (call.name === "publish_finding") {
                invariant(this.cohorts, "cohort coordination is not configured");
                result = this.cohorts.publish(c, call.arguments as unknown as FindingInput, t.state.patchHash);
              } else if (call.name === "read_findings") {
                invariant(this.cohorts, "cohort coordination is not configured");
                const a = call.arguments;
                result = this.cohorts.read(c, a.audience as "cohort" | "shared", a.after as number | undefined,
                  a.limit as number | undefined, limit);
              } else if (call.name === "save_progress") {
                const a = call.arguments;
                const receipts = a.receipts as string[];
                invariant(receipts.every(hash => this.journal.ownsReceipt(c, hash)), "unowned progress receipt");
                const progress: ProgressCheckpoint = { summary: a.summary as string,
                  nextAction: a.nextAction as string, receipts,
                  patchHash: t.state.patchHash, atTurn: t.state.turns };
                t.state.progress = progress;
                memory.push(progressMemory(progress, this.journal.receipt(c, toJson(progress))));
                // v3 retirement mode: the checkpoint that precedes context
                // retirement ratchets the current interface/schema state.
                if (ratchet) {
                  try {
                    const changed = await hands.changedPaths();
                    for (const check of deriveInvariantChecks(changed, t.state.turns,
                      (p: string) => readFileSync(join(this.cfg.spec.project, p), "utf8"))) {
                      ratchet.append(check);
                    }
                  } catch { /* ratchet append is best-effort; never blocks work */ }
                }
                result = { saved: true, trust: "UNVERIFIED_AGENT_NOTE_NOT_ACCEPTANCE", turn: progress.atTurn };
              } else if (call.name === "record_experience") {
                invariant(this.knowledge, "project knowledge not configured");
                result = this.knowledge.record(c, call.arguments as unknown as ExperienceInput, t.state.patchHash);
              } else if (call.name === "read_knowledge") {
                invariant(this.knowledge, "project knowledge not configured");
                const a = call.arguments;
                if (a.id !== undefined) {
                  keys(a, ["id"]);
                  const card = this.knowledge.get(c, a.id as string);
                  const knowledgeReceipt = this.journal.receipt(c, card);
                  result = { knowledgeReceipt, card: inlineReceipt(knowledgeReceipt, card) };
                } else result = this.knowledge.search(c, a as KnowledgeQuery,
                  Math.min(this.knowledge.policy.maxContextBytes, Math.floor(limit / 4)));
              } else if (call.name === "recall") {
                const a = call.arguments; keys(a, [], ["receipt", "offset", "length", "historyAfter", "limit",
                  "memoryKind", "memoryBefore", "patchHash", "failureSignature"]);
                if (a.memoryKind !== undefined) {
                  invariant(a.receipt === undefined && a.offset === undefined && a.length === undefined &&
                    a.historyAfter === undefined, "ambiguous recall");
                  result = toJson(readMemory(this.store, c, { kind: a.memoryKind as "all" | "progress" | "failure",
                    before: a.memoryBefore as string | undefined, patchHash: a.patchHash as string | undefined,
                    failureSignature: a.failureSignature as string | undefined, limit: a.limit as number | undefined }, t.state));
                } else if (a.receipt !== undefined) {
                  invariant(a.memoryBefore === undefined && a.patchHash === undefined && a.failureSignature === undefined, "ambiguous recall");
                  invariant(typeof a.receipt === "string" && a.historyAfter === undefined && a.limit === undefined, "ambiguous recall");
                  result = this.journal.recall(c, a.receipt, a.offset as number | undefined, a.length as number | undefined,
                    crystal?.mode === "enforce" ? crystal.activeLease : undefined);
                } else {
                  invariant(a.memoryBefore === undefined && a.patchHash === undefined && a.failureSignature === undefined,
                    "memory selectors require memoryKind");
                  invariant(a.offset === undefined && a.length === undefined && (a.limit === undefined || (Number.isInteger(a.limit) && (a.limit as number) <= 10)), "invalid history recall");
                  result = this.journal.historyPage(c, a.historyAfter as number | undefined, a.limit as number | undefined, crystal?.mode === "enforce");
                }
              } else result = await timedTool(() => hands.tool(call, crystal?.sourceScopes(call)));
            } catch (e) {
              signal.throwIfAborted();
              // The backend has not seen the call. Preserve the pending model
              // reply for recovery if publishing its intent failed.
              if (proposalId !== undefined && !admitted) throw e;
              // Atomic spawn deferral intentionally invalidates the current lease
              // in the same transaction that admitted children.
              if (e instanceof PersistedDeferredAttemptError) throw e;
              this.journal.assertLease(c);
              if (e instanceof FatalAttemptError || e instanceof DeferredAttemptError) throw e;
              result = { error: e instanceof Error ? e.message.slice(0, 2048) : "tool error" };
            }
            // Snapshot even a failed tool: a trusted command may have partially edited files.
            if (admitted && ["write_file", "edit_file", "delete_file", "run_check", "run_probe"].includes(call.name)) {
              const patch = await hands.snapshot();
              if (patch !== t.state.patchHash) control?.progress(`patch:${patch}`);
              t.state.patchHash = patch;
              // velocity_governor: feed dV/dC on every verified-patch step.
              if (governor && call.name === "run_check") {
                const ban = governor.sample({
                  verifiedDelta: (result as any)?.code === 0 ? 1 : 0,
                  expenditure: Math.max(1, t.state.turns),
                  atMs: Date.now(),
                });
                if (ban) {
                  if (SHADOW_MODE) {
                    // observe-only: journal shadow telemetry, no history mutation
                    this.journal.checkpoint(t, "governor.ban.shadow", { mechanism: ban.mechanism, evidence: ban.evidence });
                  } else {
                    t.state.history.push({ role: "user", content: canonical({
                      mechanismBanned: ban.mechanism, evidence: ban.evidence,
                      instruction: "Sustained near-zero milestone velocity banned this approach path. Change mechanism; do not retry the banned trajectory.",
                    }) });
                    this.journal.checkpoint(t, "governor.ban", { mechanism: ban.mechanism, evidence: ban.evidence });
                    control?.activity?.("governor:thrash-ban");
                  }
                }
              }
              // Ratchet gate: run deterministic invariant checks over the edit
              // and inject the bounded provenance trace ONLY when one trips.
              if (ratchet && (call.name === "write_file" || call.name === "edit_file")) {
                try {
                  const changed = await hands.changedPaths();
                  const gate = ratchet.run(new Set(changed));
                  if (gate.tripped.length) {
                    const trace = ratchet.provenanceTrace(gate.tripped);
                    if (trace) {
                      // Shadow-canary mode journals the decision WITHOUT
                      // injecting it, so the shadow arm never mutates the
                      // real session (observe-only promotion evidence).
                      if (SHADOW_MODE) {
                        this.journal.checkpoint(t, "invariant.trip.shadow", { tripped: gate.tripped, elapsedMs: gate.elapsedMs });
                      } else {
                        t.state.history.push({ role: "user", content: trace });
                        this.journal.checkpoint(t, "invariant.trip", { tripped: gate.tripped, elapsedMs: gate.elapsedMs });
                        control?.activity?.("invariant:ratchet-trip");
                      }
                    }
                  }
                } catch { /* ratchet gate is best-effort; admission still applies */ }
              }
            }
            if (admitted && ["run_check", "run_probe"].includes(call.name)) { t.state.lastCheckAt = Date.now(); control?.checked?.(); }
            const receipt = this.journal.receipt(c, result);
            const crystallizationCheck = checkStarted && admitted ? crystal!.observeCheck(call.arguments.name as string, beforePatch,
              result, receipt, performance.now() - checkStarted) : null;
            if (admitted && call.name === "run_job" && ["SUCCEEDED", "FAILED", "CANCELLED"].includes((result as any)?.status))
              t.state.lastJobReceipt = receipt;
            if (admitted && call.name === "spawn_tasks" && Array.isArray((result as any)?.verified))
              t.state.lastSpawnReceipt = receipt;
            const diagnostic = recordDiagnostic(t, this.journal, this.cfg, call, result, receipt, beforePatch, admitted);
            scheduleDeadline();
            if (diagnostic) memory.push(failureMemory(diagnostic, t.state.turns));
            // long-project drift_guard: classify this admitted result into one
            // deterministic observation. Shadow journals only; hard schedules a
            // typed interruption for AFTER the tool pair closes (order matters:
            // the tool result must directly follow its assistant call).
            let driftNotice: string | null = null;
            if (guard && admitted) {
              const now = Date.now();
              const signals = guard.observe(observationForTool({
                call: call as { name: string; arguments: Record<string, unknown> },
                result, activeMs: Math.max(0, now - lastToolAt),
                patchHash: t.state.patchHash, scopes: [...c.task.writeScope, ...(c.task.readScope ?? [])],
              }), drift);
              lastToolAt = now;
              t.state.drift = guard.snapshot();
              if (signals.length) {
                const bounded = signals.slice(0, 4).map(s => ({ trigger: s.trigger, detail: s.detail.slice(0, 200), counter: s.counter }));
                if (drift === "shadow") {
                  this.journal.checkpoint(t, "drift.signal.shadow", { signals: bounded });
                  control?.activity?.("drift:shadow");
                } else {
                  driftNotice = canonical({ driftGuard: { signals: bounded,
                    instruction: "DRIFT_GUARD: this action group is indirect. Your next turn must produce objective evidence (a declared check, probe or job submission) or a blocker witness. Do not continue polish or repeat this loop." } });
                  control?.activity?.(`drift:${bounded[0]!.trigger}`);
                }
              }
            }
            t.state.history.push({ role: "tool", callId: call.id, receipt, content: inlineReceipt(receipt, result),
               });
            if (driftNotice !== null) {
              t.state.history.push({ role: "user", content: driftNotice });
              this.journal.checkpoint(t, "drift.interrupt", driftNotice);
            }
            t.state.pending = null;
            if (t.state.pendingBatch) {
              t.state.pendingBatch = t.state.pendingBatch.filter(id => id !== call.id);
              if (!t.state.pendingBatch.length) delete t.state.pendingBatch;
            }
            this.journal.checkpoint(t, "tool.result", { callId: call.id, receipt, patchHash: t.state.patchHash,
              ...(crystallizationCheck ? { crystallizationCheck } : {}),
              ...(memory.length ? { memory } : {}),
              ...(diagnostic ? { fixture: diagnostic.fixture } : {}) });
            control?.activity?.(`completed:${call.name}`);
          }
          continue;
        }
        // Finish every admitted call/result pair (including any queued repair)
        // before ending a stagnant trajectory. Restart repeats no model spend.
        enforcePruning();
        enforceDebugging();
        if (t.state.debugging?.audit) { await invert(); continue; }
        // The provider response and thread checkpoint are separate commits.
        // After a crash, consume the saved reply under its ORIGINAL request hash
        // before adding recovery notes or periodic-check feedback.
        const replay = this.brain.replay(c, profile, t.state.history, budget, limit, t.state.turns, t.state.progress ?? null,
          diagnosticContext(t.state));
        if (replay) {
          commitReply(replay, true); continue;
        }
        if (await tryHardGoal()) continue;
        // A persisted model reply without tools represents a final answer.
        const last = t.state.history.at(-1)!;
        if (last.role === "assistant" && !last.calls?.length) {
          if (closure) {
            t.state.history.push({ role: "user", content: canonical({ requiredChecks: closure.requiredVisible(),
              instruction: "Run the named checks on the current candidate to submit it for independent verification." }) });
            this.journal.checkpoint(t, "closure.public.checks-required", { checks: closure.requiredVisible() });
            continue;
          }
          const patchHash = t.state.patchHash ?? this.store.artifact("");
          t.state.output = { schema: 1, patchHash, summary: last.content.slice(0, 4096) };
          this.journal.checkpoint(t, "worker.output", t.state.output); continue;
        }
        if (await invert()) continue;
        if (t.state.recoveryNote) {
          t.state.history.push({ role: "user", content: t.state.recoveryNote }); delete t.state.recoveryNote;
          this.journal.checkpoint(t, "episode.recovery", { fence: c.fence });
        }
        crystal?.beforeRequest();
        this.journal.flushHostUpdates(t);
        const reason = checkpointReason(t.state, this.cfg, profile) ?? (crystal?.planCheck() ? "crystallization" : null);
        const policyCheck = reason === "crystallization";
        const checkName = policyCheck ? crystal!.binding.check : checkpointCheck(t.state, profile);
        const alreadyEvaluated = t.state.decisions?.measurements[checkName]?.inputKey === diagnosticInputKey(t.state);
        const checkpointKey = checkpointInputKey(t.state.patchHash, t.state.feedbackHash ? 1 : 0,
          evaluationEvidenceKey(t.state));
        if (reason && !t.state.debugging?.probeRequired &&
            (policyCheck || ((!alreadyEvaluated || this.cfg.spec.supervision?.checkpointCadence === "periodic") &&
            shouldRunExploratoryCheckpoint(t.state.lastExploratoryCheckpointKey, checkpointKey, this.cfg.spec.supervision?.checkpointCadence))) &&
            !(t.state.history.at(-1)?.role === "assistant" && !t.state.history.at(-1)?.calls?.length)) {
          const diagnosticPaths = this.cfg.spec.checks[checkName]?.diagnosticPaths;
          let changedPaths: string[] | undefined;
          if (diagnosticPaths && hands.changedPaths) {
            try { changedPaths = await hands.changedPaths(); }
            catch { control?.activity?.("checkpoint:path-scan-unavailable"); }
          }
          if (!policyCheck && reason !== "measurement-due" && canSliceExploratoryCheckpoint(changedPaths, diagnosticPaths,
            this.cfg.spec.supervision?.checkpointCadence, !!t.state.feedbackHash, !!(t.state.lastJobReceipt || t.state.lastSpawnReceipt))) {
            // Advisory skip: do not spend a tool call or attach a PASS receipt.
            // Persist the evaluated input key so restart cannot loop on it.
            t.state.lastExploratoryCheckpointKey = checkpointKey;
            this.journal.checkpoint(t, "checkpoint.sliced", {
              check: checkName, reason, patchHash: t.state.patchHash,
              pathsHash: digest(changedPaths), pathCount: changedPaths!.length,
            });
            control?.activity?.("checkpoint:sliced");
          } else {
          // Safe tool boundary: do not interrupt a healthy remote experiment.
          if (t.state.toolCalls >= budget.maxToolCalls) throw new FatalAttemptError("THREAD_TOOL_BUDGET_EXHAUSTED");
          t.state.toolCalls++;
          control?.activity?.("checkpoint:check");
          const call: Call = { id: `checkpoint-${t.seq}`, name: "run_check", arguments: { name: checkName } };
          const effect = toolEffectContract(this.cfg, "run_check", call.arguments);
          this.journal.checkpoint(t, "tool.effect", { callId: call.id, ...effect });
          const beforePatch = t.state.patchHash;
          const started = crystal ? performance.now() : 0;
          let check: Json;
          try { check = await timedTool(() => hands.tool(call)); }
          catch (error) {
            signal.throwIfAborted();
            if (error instanceof FatalAttemptError) throw error;
            check = { error: error instanceof Error ? error.message.slice(0, 512) : "checkpoint check failed" };
          }
          t.state.patchHash = await hands.snapshot();
          const receipt = this.journal.receipt(c, check); t.state.lastCheckAt = Date.now();
          const crystallizationCheck = crystal?.observeCheck(checkName, beforePatch, check, receipt, performance.now() - started);
          const diagnostic = recordDiagnostic(t, this.journal, this.cfg, call, check, receipt, beforePatch, true);
          t.state.lastExploratoryCheckpointKey = checkpointInputKey(t.state.patchHash, t.state.feedbackHash ? 1 : 0,
            evaluationEvidenceKey(t.state));
          control?.checked?.();
          t.state.history.push({ role: "user", content: canonical({ checkpointCheck: inlineReceipt(receipt, check),
            check: checkName, reason, instruction: "Use this measured result to choose the next decision: diagnose and repair a failure, or scale only with applicable evidence. This is not final acceptance." }) });
          this.journal.checkpoint(t, "checkpoint.checked", { check: checkName, reason, receipt, patchHash: t.state.patchHash,
            ...(crystallizationCheck ? { crystallizationCheck } : {}),
            ...(diagnostic ? { memory: [failureMemory(diagnostic, t.state.turns)] } : {}),
            ...(diagnostic ? { fixture: diagnostic.fixture } : {}) });
          }
        }
        enforcePruning();
        if (await invert()) continue;
        const review = decisionContext(t.state);
        if (review && t.state.decisions!.noticeKey !== digest(review)) {
          t.state.decisions!.noticeKey = digest(review); t.state.decisions!.reviews++;
          t.state.history.push({ role: "user", content: canonical({ decisionReview: review }) });
          this.journal.checkpoint(t, "decision.review", { review });
          control?.activity?.("decision:measurement-due");
        }
        // All admitted tool pairs, saved replies and exploratory barriers have
        // drained. Only now may an explicitly configured profile omit a NEW
        // model acknowledgment after the full independent verifier succeeds.
        if (profile.completionPolicy === "verified-checks" && await tryVerifiedCompletion()) continue;
        if (await tryCompact()) continue;
        if (t.state.turns >= budget.maxTurns) throw new FatalAttemptError("THREAD_TURN_BUDGET_EXHAUSTED");
        if (this.knowledge && profile.tools.includes("read_knowledge") && Math.floor(limit / 4) >= 1024) {
          // Refresh only AFTER replay and at a complete tool boundary. The
          // resulting digest is checkpointed before the request, so a crash
          // cannot replay a reply against newly learned context.
          const digest = this.knowledge.context(c, profile.checks,
            t.state.diagnostics?.failures.length ? "debugging" : "any",
            Math.min(this.knowledge.policy.maxContextBytes, Math.floor(limit / 4)));
          const content = KNOWLEDGE_NOTICE + canonical(digest);
          const previous = t.state.history.find(m => m.role === "user" && m.content.startsWith(KNOWLEDGE_NOTICE));
          if (previous?.content !== content) {
            t.state.history = t.state.history.filter(m => !(m.role === "user" && m.content.startsWith(KNOWLEDGE_NOTICE)));
            t.state.history.push({ role: "user", content });
            this.journal.checkpoint(t, "knowledge.context", { digest });
          }
        }
        this.journal.checkpoint(t, "model.intent", { step: t.state.turns });
        control?.activity?.("model:request");
        // The private workspace is required by the first tool (or final patch
        // snapshot). Prepare it while the external model is thinking, without
        // predicting tool arguments or moving side effects across barriers.
        // Drain *both* operations even on failure before disposing the worktree.
        const prewarm = hands.warmup?.() ?? Promise.resolve();
        const model = this.brain.next(c, profile, t.state.history, budget, limit, signal, t.state.turns, t.state.progress ?? null,
          diagnosticContext(t.state));
        const [modelResult, prewarmResult] = await Promise.allSettled([model, prewarm]);
        if (modelResult.status === "rejected") throw modelResult.reason;
        if (prewarmResult.status === "rejected") throw prewarmResult.reason;
        const next = modelResult.value;
        commitReply(next, false);
      }
    } catch (error) {
      // The shared signal combiner does not preserve reasons. Restore this
      // host-owned deadline classification without reclassifying cancellation.
      if (deadlineController?.signal.aborted && !originalSignal.aborted) {
        t.state.debugging!.prunedReason = String((deadlineController.signal.reason as Error).message);
        enforceDebugging();
      }
      throw error;
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      combined?.cleanup();
      await hands.dispose();
    }
  }
  async verify(c: Capsule, result: WorkerResult, signal: AbortSignal, control?: AttemptControl): Promise<Verification> {
    this.journal.assertLease(c);
    const profile = this.cfg.spec.agents[c.task.agent ?? this.cfg.spec.defaultAgent];
    if (profile?.completionPolicy === "hard-goal-handoff") {
      const verification = await new ClosureEpisode(this.journal, c, this.cfg, profile, this.backend).verify(result.artifact, signal);
      control?.progress(`verify:${digest(verification)}`);
      return verification;
    }
    const verification = await this.backend.verify(this.store, this.cfg, c, result.artifact, signal);
    if (this.operations) {
      const gate = actionEvidenceGate(this.store, c.runId, c.task.id);
      verification.checks.push({ id: "operations", verdict: gate.status === "PASS" ? "PASS" : "UNKNOWN", detail: canonical(gate) });
    }
    if (this.store.contract().requiredChecks.includes("research")) verification.checks.push(await verifyResearch(this.store, this.cfg, c, signal));
    if (this.programme) {
      try { this.programme.context(c.task.knowledge ?? []); verification.checks.push({ id: "knowledge", verdict: "PASS" }); }
      catch (error) { verification.checks.push({ id: "knowledge", verdict: "FAIL", detail: String(error) }); }
    }
    signal.throwIfAborted(); this.journal.assertLease(c);
    if (verification.checks.some(check => check.verdict !== "PASS")) this.journal.feedback(c, verification);
    control?.progress(`verify:${digest(verification)}`); return verification;
  }
}
