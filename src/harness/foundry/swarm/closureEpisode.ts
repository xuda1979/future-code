import { checkPins } from "../commands.ts";
import { DeferredAttemptError } from "../continuation.ts";
import { FatalAttemptError } from "../errors.ts";
import { canonical, digest, invariant } from "../kernel.ts";
import type { Capsule, Json, Verification } from "../types.ts";
import { checkVisibility, type AgentProfile, type PinnedSwarm } from "./config.ts";
import type { PatchArtifact, SessionJournal } from "./session.ts";
import { checkPassed, type CheckReport } from "./verification.ts";
import { checkWriterPins } from "./process.ts";
import type { CertifiedCandidate, HandsBackend } from "./workspace.ts";

type Phase = "working" | "prepared_readiness" | "sealed" | "repair_reserved" | "blocked";
interface RepairNotice {
  checks: string[];
  requirement?: string;
  attributableFailures?: { check: string; code: number; diagnostic: string }[];
}
interface EpisodeState {
  schema: 1;
  binding: string;
  phase: Phase;
  candidate: CertifiedCandidate | null;
  failures: string[];
  observations: string[];
  streaks: Record<string, number>;
  cycles: number;
  retries: number;
  preparedPasses: Record<string, string>;
  privateReports: string[];
  holdouts?: Record<string, { generation: number; report?: string }>;
  verifyGeneration?: number;
  pinRevision?: number;
  verifyIntent?: { generation: number; input: string };
  verifyReturn?: { input: string; receipt: string };
  holdoutRepair?: { check: string; candidate: string; redReceipt: string };
  repair?: { run: string; fence: number; patchHash: string; notice: RepairNotice };
  verified?: { environment: string; result: Verification };
  blocked?: string;
}
const maxRepairCycles = 3;
const maxVerifierRetries = 2;
const asJson = (value: unknown): Json => JSON.parse(canonical(value));

export class ClosureEpisode {
  private readonly key: string;
  private readonly binding: string;
  private readonly journal: SessionJournal;
  private readonly c: Capsule;
  private readonly cfg: PinnedSwarm;
  private readonly profile: AgentProfile;
  private readonly backend: HandsBackend;
  constructor(journal: SessionJournal, c: Capsule, cfg: PinnedSwarm, profile: AgentProfile, backend: HandsBackend) {
    this.journal = journal; this.c = c; this.cfg = cfg; this.profile = profile; this.backend = backend;
    invariant(cfg.writerContainment && backend.verifyCertified, "certified writer and verifier capabilities are required");
    const db = this.journal.store.db;
    db.exec(`CREATE TABLE IF NOT EXISTS agent_closure_episodes(
      key TEXT PRIMARY KEY, state TEXT NOT NULL)`);
    const revisions = db.prepare("SELECT 1 FROM sqlite_master WHERE name='swarm_objective_revisions'").get();
    const objective = revisions && db.prepare("SELECT objective FROM swarm_objective_revisions WHERE run=?").get(c.runId)?.objective;
    this.key = digest({ owner: objective ? { objective } : { run: c.runId }, task: c.task.id });
    this.binding = digest({ contract: c.contractHash, hardGoal: c.task.closure?.hardGoalPredicateId ?? null,
      acceptance: c.task.acceptance, scope: c.task.writeScope, checks: profile.checks });
  }

  private read(): EpisodeState {
    const row = this.journal.store.db.prepare("SELECT state FROM agent_closure_episodes WHERE key=?").get(this.key);
    if (!row) return { schema: 1, phase: "working", binding: this.binding, candidate: null, failures: [],
      observations: [], streaks: {}, cycles: 0, retries: 0, preparedPasses: {}, privateReports: [] };
    const state = this.journal.store.readArtifact(row.state) as unknown as EpisodeState;
    invariant(state.schema === 1 && state.binding === this.binding, "closure episode binding changed");
    return state;
  }

  private update(update: (state: EpisodeState) => void, event: string): void {
    const store = this.journal.store;
    const { c } = this;
    store.transaction(() => {
      this.journal.assertLease(c);
      const state = this.read();
      update(state);
      if (state.phase === "working") store.db.prepare("DELETE FROM agent_closure_effects WHERE run=? AND task=?").run(c.runId, c.task.id);
      else store.db.prepare("INSERT OR IGNORE INTO agent_closure_effects VALUES(?,?)").run(c.runId, c.task.id);
      store.db.prepare(`INSERT INTO agent_closure_episodes VALUES(?,?)
        ON CONFLICT(key) DO UPDATE SET state=excluded.state`).run(this.key, store.artifact(asJson(state)));
      // Private receipts, verdicts and timings are never agent events or owned recall receipts.
      store.event(event, { fence: c.fence }, c.runId, c.task.id);
    });
  }

  rebindPins(revision: number): void {
    const state = this.read();
    if ((state.pinRevision ?? 0) >= revision || state.phase === "blocked") return;
    this.update(s => {
      s.pinRevision = revision;
      s.phase = "working";
      s.candidate = null;
      s.preparedPasses = {};
      delete s.verified;
      delete s.verifyIntent;
      delete s.verifyReturn;
      delete s.repair;
    }, "closure.pin_revision");
  }
  requiredVisible(): string[] {
    return [...new Set([this.c.task.closure!.hardGoalPredicateId!, ...this.read().failures])]
      .filter(name => checkVisibility(this.cfg.spec, name) === "worker_visible");
  }

  startRepair(): { id: string; notice: RepairNotice; patchHash: string } | undefined {
    const state = this.read();
    if (state.phase === "blocked") throw new FatalAttemptError(state.blocked ?? "CLOSURE_REQUIRES_SUPERVISION");
    if (!state.repair) return;
    if (state.phase === "repair_reserved") {
      invariant(state.repair.run !== this.c.runId || this.c.fence > state.repair.fence, "repair requires a fresh fence");
      this.update(s => { s.phase = "working"; s.candidate = null; }, "closure.repair.opened");
    }
    if (state.phase === "sealed" || state.phase === "prepared_readiness") return;
    return { id: digest([this.key, state.cycles]), notice: state.repair.notice, patchHash: state.repair.patchHash };
  }

  prepare(candidate: CertifiedCandidate): void {
    this.update(s => {
      invariant(s.phase === "working", "candidate preparation already closed");
      s.phase = "prepared_readiness";
      s.candidate = candidate;
      s.retries = 0;
      s.preparedPasses = {};
      delete s.verified;
      delete s.verifyReturn;
    }, "closure.prepared");
  }

  private artifact(candidate: CertifiedCandidate): PatchArtifact {
    return { schema: 1, patchHash: candidate.patchHash, summary: "Host-certified hard-goal candidate.", certifiedTree: candidate.tree };
  }

  private environment(): string {
    const pinned = [...new Set([...this.profile.checks,
      ...this.profile.checks.flatMap(name => this.cfg.spec.checks[name].publicRepairWitness?.check ?? [])])]
      .map(name => this.cfg.checks[name]);
    checkWriterPins(this.cfg.writerContainment!);
    for (const command of pinned) checkPins(command);
    const names = new Set(["PATH", ...pinned.flatMap(check => check.envAllow ?? [])]);
    return digest({ platform: process.platform, arch: process.arch, containment: this.cfg.writerContainment,
      env: [...names].sort().map(name => [name, process.env[name] ?? null]) });
  }

  private receiptKey(candidate: CertifiedCandidate, name: string, environment: string): string {
    return digest({ name, candidate, environment, command: this.cfg.checks[name], check: this.cfg.spec.checks[name] });
  }

  private async reports(candidate: CertifiedCandidate, names: string[], signal: AbortSignal): Promise<CheckReport[]> {
    if (!names.length) return [];
    const environment = this.environment();
    const state = this.read();
    if (state.verifyIntent) this.retryVerification();
    const input = digest({ candidate, names, environment, phase: state.phase });
    if (state.verifyReturn?.input === input) {
      return this.journal.store.readArtifact(state.verifyReturn.receipt) as unknown as CheckReport[];
    }
    let generation = 0;
    this.update(s => {
      invariant(!s.verifyIntent && s.candidate && digest(s.candidate) === digest(candidate), "stale verifier input");
      generation = (s.verifyGeneration ?? 0) + 1;
      s.verifyGeneration = generation;
      s.verifyIntent = { generation, input };
    }, "closure.verifier.dispatched");
    try {
      const reports = await this.backend.verifyCertified!(this.journal.store, this.cfg, this.c, candidate, names, signal);
      signal.throwIfAborted();
      this.journal.assertLease(this.c);
      invariant(environment === this.environment() && reports.length === names.length &&
        reports.every((report, index) => report.name === names[index] && report.tree === candidate.tree &&
          (report.sourceUnchanged === true || !!report.error)), "incompatible certified verifier report");
      this.update(s => {
        invariant(s.verifyIntent?.generation === generation && s.verifyIntent.input === input, "stale verifier callback");
        s.verifyReturn = { input, receipt: this.journal.store.artifact(asJson(reports)) };
        delete s.verifyIntent;
      }, "closure.verifier.returned");
      return reports;
    } catch (error) {
      signal.throwIfAborted();
      this.journal.assertLease(this.c);
      if (error instanceof FatalAttemptError) throw error;
      this.retryVerification();
    }
  }

  private retryVerification(): never {
    let exhausted = false;
    this.update(s => {
      delete s.verifyIntent;
      delete s.verifyReturn;
      for (const [key, intent] of Object.entries(s.holdouts ?? {})) {
        if (!intent.report) delete s.holdouts![key];
      }
      exhausted = s.retries >= maxVerifierRetries;
      if (exhausted) { s.phase = "blocked"; s.blocked = "CLOSURE_VERIFIER_INCONCLUSIVE"; }
      else s.retries++;
    }, "closure.verifier.retry");
    if (exhausted) throw new FatalAttemptError("CLOSURE_VERIFIER_INCONCLUSIVE");
    throw new DeferredAttemptError("checkpoint", Date.now(), "Retry independent verification on the certified candidate");
  }

  private async holdout(candidate: CertifiedCandidate, name: string, signal: AbortSignal): Promise<CheckReport> {
    const key = this.receiptKey(candidate, name, this.environment());
    const intent = this.read().holdouts?.[key];
    if (intent?.report) return this.journal.store.readArtifact(intent.report) as unknown as CheckReport;
    if (intent) this.retryVerification();
    let generation = 0;
    this.update(s => {
      generation = (s.verifyGeneration ?? 0) + 1;
      s.verifyGeneration = generation;
      (s.holdouts ??= {})[key] = { generation };
    }, "closure.holdout.reserved");
    const [report] = await this.reports(candidate, [name], signal);
    const receipt = this.journal.store.artifact(asJson(report));
    this.update(s => {
      const live = s.holdouts?.[key];
      invariant(live?.generation === generation, "stale holdout verification generation");
      s.privateReports.push(receipt);
      if (checkPassed(report) || this.isDefect(report)) live.report = receipt;
      else delete s.holdouts![key];
    }, "closure.independent.receipt");
    return report;
  }

  private isDefect(report: CheckReport): boolean {
    const policy = this.cfg.spec.checks[report.name];
    if (policy?.traceTriage === "enforce" && report.traceTriage?.disposition === "suspected_flake") return false;
    return report.sourceUnchanged === true && report.code !== null && !report.error &&
      !!policy?.candidateDefectExitCodes?.includes(report.code);
  }

  private repair(candidate: CertifiedCandidate, reports: CheckReport[], witness?: RepairNotice, red?: CheckReport): never {
    const visibleFailures = reports.filter(report => !checkPassed(report));
    if (!witness && !visibleFailures.some(report => this.isDefect(report))) this.retryVerification();
    let blocked: string | undefined;
    this.update(s => {
      invariant(digest(s.candidate) === digest(candidate), "stale closure failure");
      for (const report of visibleFailures) {
        if (checkVisibility(this.cfg.spec, report.name) === "holdout_control") continue;
        if (!s.failures.includes(report.name)) s.failures.push(report.name);
        if (!this.isDefect(report)) continue;
        const diagnostic = (report.stderr || report.stdout).trim().replace(/future-swarm-verifier-[a-zA-Z0-9]+/g, "isolated-verifier");
        const signature = digest({ check: report.name, code: report.code, diagnostic });
        const key = digest({ signature, candidate, command: this.cfg.checks[report.name] });
        if (s.observations.includes(key)) { blocked ??= "CLOSURE_UNCHANGED_DEFECT"; continue; }
        s.observations.push(key);
        s.streaks[signature] = (s.streaks[signature] ?? 0) + 1;
        if (s.streaks[signature] >= 2) blocked ??= "CLOSURE_REPEATED_DEFECT";
      }
      if (s.cycles >= maxRepairCycles) blocked ??= "CLOSURE_REPAIR_BUDGET_EXHAUSTED";
      if (blocked) { s.phase = "blocked"; s.blocked = blocked; return; }
      s.cycles++;
      s.phase = "repair_reserved";
      if (witness) {
        invariant(red, "missing public red witness");
        s.holdoutRepair = { check: red.name, candidate: digest(candidate), redReceipt: this.journal.store.artifact(asJson(red)) };
        for (const name of witness.checks) if (!s.failures.includes(name)) s.failures.push(name);
      }
      s.repair = { run: this.c.runId, fence: this.c.fence, patchHash: candidate.patchHash, notice: witness ?? {
        checks: s.failures.filter(name => checkVisibility(this.cfg.spec, name) === "worker_visible"),
        attributableFailures: visibleFailures.filter(report => this.isDefect(report) &&
          checkVisibility(this.cfg.spec, report.name) !== "holdout_control").map(report => ({
            check: report.name, code: report.code!,
            diagnostic: (report.stderr || report.stdout).trim().slice(0, 512),
          })),
      } };
    }, "closure.repair.disposition");
    if (blocked) throw new FatalAttemptError(blocked);
    throw new DeferredAttemptError("checkpoint", Date.now(), "A bounded certified repair was reserved");
  }

  async resume(signal: AbortSignal): Promise<PatchArtifact | undefined> {
    const state = this.read();
    if (state.phase !== "prepared_readiness" && state.phase !== "sealed") return;
    const candidate = state.candidate!;
    if (state.phase === "sealed") return this.artifact(candidate);
    const environment = this.environment();
    const names = state.failures.filter(name => this.cfg.spec.checks[name].reusePreparedPass &&
      !state.preparedPasses[this.receiptKey(candidate, name, environment)]);
    for (const report of await this.reports(candidate, names, signal)) {
      if (!checkPassed(report)) this.repair(candidate, [report]);
      this.update(s => {
        s.preparedPasses[this.receiptKey(candidate, report.name, environment)] = this.journal.store.artifact(asJson(report));
      }, "closure.readiness.receipt");
    }
    this.update(s => { s.phase = "sealed"; }, "closure.sealed");
    return this.artifact(candidate);
  }

  async verify(artifact: Json, signal: AbortSignal): Promise<Verification> {
    const state = this.read();
    const candidate = state.candidate!;
    invariant(state.phase === "sealed" && digest(artifact) === digest(this.artifact(candidate)), "uncertified closure candidate");
    const environment = this.environment();
    if (state.verified?.environment === environment) {
      const evidence = state.verified.result.checks.find(check => check.id === "behavior")?.detail;
      if (evidence) this.journal.store.readArtifact(evidence);
      return state.verified.result;
    }
    const cached = (name: string) => state.preparedPasses[this.receiptKey(candidate, name, environment)];
    const required = [...new Set([...this.profile.checks, ...state.failures])];
    const ordinary = required.filter(name => checkVisibility(this.cfg.spec, name) !== "holdout_control");
    const reports = await this.reports(candidate, ordinary.filter(name => !cached(name)), signal);
    for (const name of ordinary) if (cached(name)) {
      const report = this.journal.store.readArtifact(cached(name)) as unknown as CheckReport;
      invariant(report.name === name && report.tree === candidate.tree && checkPassed(report), "invalid prepared verification receipt");
      reports.push(report);
    }
    if (reports.some(report => !checkPassed(report))) this.repair(candidate, reports);
    const holdouts = required.filter(name => checkVisibility(this.cfg.spec, name) === "holdout_control");
    if (state.holdoutRepair) invariant(state.holdoutRepair.candidate !== digest(candidate) &&
      reports.some(r => r.name === state.holdoutRepair!.check && checkPassed(r)), "public holdout repair evidence is missing or stale");
    for (const name of holdouts) {
      const report = await this.holdout(candidate, name, signal);
      if (checkPassed(report)) continue;
      if (!this.isDefect(report)) this.retryVerification();
      const witness = this.cfg.spec.checks[report.name].publicRepairWitness;
      if (witness && !state.holdoutRepair) {
        const [red] = await this.reports(candidate, [witness.check], signal);
        if (red.code === witness.expectedExitCode && red.sourceUnchanged === true && !red.error) {
          this.repair(candidate, [], { checks: [witness.check], requirement: witness.requirement }, red);
        }
      }
      this.update(s => { s.phase = "blocked"; s.blocked = "CLOSURE_REQUIRES_SUPERVISION"; }, "closure.supervisor.required");
      throw new FatalAttemptError("CLOSURE_REQUIRES_SUPERVISION");
    }
    const evidence = this.journal.store.artifact(asJson({ schema: 1, candidate, environment,
      verifier: digest({ adapter: this.backend.id, profile: this.profile, commands: this.cfg.checks }),
      generation: this.read().verifyGeneration ?? 0,
      reports: reports.map(report => ({ check: report.name, key: this.receiptKey(candidate, report.name, environment),
        receipt: this.journal.store.artifact(asJson(report)) })),
    }));
    const result: Verification = { artifactHash: digest(artifact), checks: [
      { id: "scope", verdict: "PASS" }, { id: "behavior", verdict: "PASS", detail: evidence },
    ], measurement: { tokens: 0, costUsd: 0 } };
    this.update(s => { s.verified = { environment, result }; }, "closure.verified");
    return result;
  }
}
