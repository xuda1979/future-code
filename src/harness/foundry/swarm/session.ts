import { randomUUID } from "node:crypto";
import { canonical, digest, invariant } from "../kernel.ts";
import { FatalAttemptError } from "../errors.ts";
import { DeferredAttemptError } from "../continuation.ts";
import { Store } from "../store.ts";
import type { Capsule, Json, Verification } from "../types.ts";
import type { Call, Message, ProgressCheckpoint } from "./context.ts";
import type { SwarmBudget } from "./config.ts";
import { ProviderRecovery } from "./providerRecovery.ts";
import { installRequestAccounting, objectiveRequestTotals, runRequestTotals } from "./requestAccounting.ts";
import { performance } from "node:perf_hooks";
import type { DiagnosticMemory } from "./diagnostics.ts";
import type { DebuggingState } from "./debugging.ts";
import { installMemoryTables, indexMemory } from "./memory.ts";
import type { DecisionState } from "./decisions.ts";
import type { CompletionProbe } from "./verifiedCompletion.ts";
import type { ProjectKnowledge } from "./knowledge.ts";
import { chargeOperationsRequest } from "../operations/actions.ts";
import { leasedSource } from "../../long-project/crystallization/controller.ts";
import type { CapabilityGrants } from "./capabilityBroker.ts";
import type { CrystalState } from "../../long-project/crystallization/state.ts";

export interface PatchArtifact { schema: 1; patchHash: string; summary: string; certifiedTree?: string }
interface HostStateUpdate {
  schema: 1;
  id: string;
  kind: "scope_expiry" | "inspection_receipt" | "compact_result" | "capability_grant";
  fence: number;
  inputDigest: string;
  payload: Json;
}
export interface ThreadState {
  pinRevision?: number;
  compactAttempt?: string;
  recipeApplied?: boolean;
  capabilityGrants?: CapabilityGrants;
  hostUpdates?: HostStateUpdate[];
  publishedHostUpdates?: string[];
  lastFence?: number;
  lastCheckAt?: number;
  evaluationStartedAt?: number;
  lastExploratoryCheckpointKey?: string;
  lastJobReceipt?: string;
  lastSpawnReceipt?: string;
  recoveryNote?: string;
  closureRepairId?: string;
  history: Message[];
  progress?: ProgressCheckpoint;
  /** Host-measured bounded failure descriptors; full fixtures stay in receipts. */
  diagnostics?: DiagnosticMemory;
  debugging?: DebuggingState;
  decisions?: DecisionState;
  /** One full completion probe per material candidate; feedback/timer churn
   * cannot turn a failed/interrupted probe into blind repeated verification. */
  completionProbe?: CompletionProbe;
  /** Durable bounded repair streak; a valid admitted model message clears it. */
  responseRejections?: number;
  turns: number;
  toolCalls: number;
  patchHash: string | null;
  pending: Call | null;
  /** Durable IDs charged before a tool batch starts; unfinished batches replay
   * from patchHash without charging the calls again. */
  pendingBatch?: string[];
  output: PatchArtifact | null;
  feedbackHash: string | null;
  /** Immutable admitted provider-input envelope for this durable thread. */
  contextLimit?: number;
  /** Long-project drift counters (FUTURE_CODE_LONG_PROJECT=drift_guard),
   * persisted so a restart resumes instead of resetting the drift clock. */
  drift?: unknown;
  crystallization?: CrystalState;
}
export interface Thread { capsule: Capsule; seq: number; state: ThreadState }
const json = (value: unknown): Json => JSON.parse(canonical(value));

/** Keep provider billing classes disjoint and retain gaps as absent rows. */
function providerBilling(response: Json | null) {
  if (response === null || typeof response !== "object" || Array.isArray(response)) return null;
  const usage = response.usage;
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;
  const valid = (n: Json | undefined): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (valid(usage.input_tokens) && valid(usage.output_tokens) &&
      valid(usage.cache_read_input_tokens) && valid(usage.cache_creation_input_tokens)) {
    return { uncachedInput: usage.input_tokens, hit: usage.cache_read_input_tokens,
      write: usage.cache_creation_input_tokens, output: usage.output_tokens };
  }
  const details = usage.prompt_tokens_details;
  const hit = details && typeof details === "object" && !Array.isArray(details) ? details.cached_tokens : null;
  if (valid(usage.prompt_tokens) && valid(usage.completion_tokens) && valid(hit) && hit <= usage.prompt_tokens) {
    return { uncachedInput: usage.prompt_tokens - hit, hit, write: 0, output: usage.completion_tokens };
  }
  return null;
}

const permitWaiters = new Map<string, Set<() => void>>();
function notifyPermit(provider: string): void {
  const waiters = permitWaiters.get(provider);
  if (!waiters) return;
  permitWaiters.delete(provider);
  for (const wake of waiters) wake();
}
function waitPermit(provider: string, signal: AbortSignal, maxMs = 250): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    let done = false;
    const finish = () => {
      if (done) return; done = true; clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      const set = permitWaiters.get(provider); set?.delete(finish);
      if (set && set.size === 0) permitWaiters.delete(provider);
      resolve();
    };
    const timer = setTimeout(finish, maxMs);
    const set = permitWaiters.get(provider) ?? new Set<() => void>();
    set.add(finish); permitWaiters.set(provider, set);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

function objectiveRequestBudget(store: Store, run: string, incomingBytes: number): void {
  const hasBudgets = store.db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='swarm_objective_budgets'"
  ).get();
  if (!hasBudgets) return;
  const objective = store.db.prepare(`SELECT objective FROM swarm_objective_revisions WHERE run=?
    UNION SELECT id AS objective FROM swarm_objectives WHERE run=? LIMIT 1`).get(run, run)?.objective;
  if (!objective) return;
  const limits = store.db.prepare(
    "SELECT max_requests,max_request_bytes FROM swarm_objective_budgets WHERE objective=?"
  ).get(objective);
  if (!limits) return;
  const used = objectiveRequestTotals(store, String(objective));
  if (used.requests >= limits.max_requests || used.bytes + incomingBytes > limits.max_request_bytes)
    throw new FatalAttemptError("OBJECTIVE_REQUEST_BUDGET_EXHAUSTED");
}

/** Same Foundry database and artifact store, not a second scheduler. */
export class SessionJournal {
  readonly store: Store;
  readonly providerRecovery: ProviderRecovery;
  readonly knowledge?: ProjectKnowledge;
  constructor(store: Store, knowledge?: ProjectKnowledge) {
    this.store = store;
    this.knowledge = knowledge;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_threads(run TEXT NOT NULL, task TEXT NOT NULL, binding TEXT NOT NULL,
        fence INTEGER NOT NULL, seq INTEGER NOT NULL, state TEXT NOT NULL, PRIMARY KEY(run,task));
      CREATE TABLE IF NOT EXISTS agent_events(run TEXT NOT NULL, task TEXT NOT NULL, seq INTEGER NOT NULL,
        at REAL NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(run,task,seq));
      CREATE TRIGGER IF NOT EXISTS agent_events_immutable_update BEFORE UPDATE ON agent_events BEGIN SELECT RAISE(ABORT,'append-only agent events'); END;
      CREATE TRIGGER IF NOT EXISTS agent_events_immutable_delete BEFORE DELETE ON agent_events BEGIN SELECT RAISE(ABORT,'append-only agent events'); END;
      CREATE TABLE IF NOT EXISTS agent_receipts(run TEXT NOT NULL, task TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(run,task,hash));
      CREATE TABLE IF NOT EXISTS agent_closure_effects(run TEXT NOT NULL, task TEXT NOT NULL,
        PRIMARY KEY(run,task));
      CREATE TABLE IF NOT EXISTS agent_feedback(run TEXT NOT NULL, task TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(run,task));
      CREATE TABLE IF NOT EXISTS agent_requests(id TEXT PRIMARY KEY, run TEXT NOT NULL, task TEXT NOT NULL,
        fence INTEGER NOT NULL, provider TEXT NOT NULL, bytes INTEGER NOT NULL, request TEXT NOT NULL,
        started REAL NOT NULL, deadline REAL NOT NULL, status TEXT NOT NULL, tokens INTEGER, response TEXT);
      CREATE INDEX IF NOT EXISTS agent_requests_run ON agent_requests(run,task,fence);
      CREATE INDEX IF NOT EXISTS agent_requests_live ON agent_requests(provider,status,deadline);
      CREATE TABLE IF NOT EXISTS agent_request_billing(id TEXT PRIMARY KEY, uncached INTEGER NOT NULL,
        hit INTEGER NOT NULL, write INTEGER NOT NULL, output INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_replies(run TEXT NOT NULL, task TEXT NOT NULL, step INTEGER NOT NULL, body TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY(run,task,step));
      CREATE TABLE IF NOT EXISTS agent_cooldowns(provider TEXT PRIMARY KEY, until_ms REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_triage(run TEXT NOT NULL, task TEXT NOT NULL, card TEXT NOT NULL,
        PRIMARY KEY(run,task));
      CREATE TABLE IF NOT EXISTS agent_decision_reviews(run TEXT NOT NULL, task TEXT NOT NULL, card TEXT NOT NULL,
        PRIMARY KEY(run,task));
    `);
    const columns = new Set(store.db.prepare("PRAGMA table_info(agent_requests)").all().map(r => String(r.name)));
    if (!columns.has("finished")) store.db.exec("ALTER TABLE agent_requests ADD COLUMN finished REAL");
    if (!columns.has("wait_ms")) store.db.exec("ALTER TABLE agent_requests ADD COLUMN wait_ms REAL");
    if (!columns.has("replay_request")) store.db.exec("ALTER TABLE agent_requests ADD COLUMN replay_request TEXT");
    installRequestAccounting(store);
    installMemoryTables(store);
    this.providerRecovery = new ProviderRecovery(store);
  }
  assertLease(c: Capsule, now = Date.now()): void {
    const task = this.store.db.prepare("SELECT status,fence,deadline FROM tasks WHERE run=? AND id=?").get(c.runId, c.task.id);
    const run = this.store.db.prepare("SELECT recipe,contract FROM runs WHERE id=?").get(c.runId);
    invariant(task?.status === "RUNNING" && task.fence === c.fence && task.deadline > now &&
      run?.recipe === c.recipeHash && run?.contract === c.contractHash, "stale agent lease");
  }
  assertWorkerOpen(c: Capsule): void {
    this.assertLease(c);
    if (!c.task.closure?.hardGoalPredicateId) return;
    invariant(!this.store.db.prepare("SELECT 1 FROM agent_closure_effects WHERE run=? AND task=?")
      .get(c.runId, c.task.id), "worker effects are closed for the certified candidate");
  }
  open(c: Capsule, initial: ThreadState): Thread {
    invariant(initial.contextLimit !== undefined && Number.isSafeInteger(initial.contextLimit) && initial.contextLimit > 0,
      "missing durable context limit");
    const legacyBinding = digest({ task: c.task, dependencies: c.dependencies, contract: c.contractHash, recipe: c.recipeHash });
    const binding = digest({ task: c.task, dependencies: c.dependencies, contract: c.contractHash,
      recipe: c.recipeHash, contextLimit: initial.contextLimit });
    const hash = this.store.artifact(json(initial));
    return this.store.transaction(() => {
      this.assertLease(c);
      const row = this.store.db.prepare("SELECT * FROM agent_threads WHERE run=? AND task=?").get(c.runId, c.task.id);
      const pinTable = this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='shared_pin_rebind'").get();
      const pin = pinTable && this.store.db.prepare(
        "SELECT * FROM shared_pin_rebind WHERE run=? AND task=? AND applied=0").get(c.runId, c.task.id);
      if (pin) {
        invariant((row?.state ?? null) === pin.prior_state && pin.task_hash === digest(c.task) && c.fence > pin.prior_fence,
          "stale shared pin recovery checkpoint");
        const previous = row ? this.store.readArtifact(row.state) as unknown as ThreadState : undefined;
        const history = [...initial.history];
        history.push({ role: "user", content: canonical({ hostStateUpdate: { schema: 1, kind: "pin_revision",
          id: digest([c.runId, c.task.id, pin.revision, pin.receipt]), fence: c.fence, inputDigest: pin.delta,
          payload: { revision: pin.revision, witness: pin.receipt } } }) });
        const ids = new Set([...(previous?.pendingBatch ?? []), ...(previous?.pending ? [previous.pending.id] : [])]);
        const pending = previous?.history.findLast(message => message.role === "assistant")?.calls
          ?.filter(call => call.name === "run_job" && ids.has(call.id)) ?? [];
        if (pending.length) history.push({ role: "assistant", content: "", calls: pending });
        const state: ThreadState = { ...initial, history, pinRevision: pin.revision, patchHash: pin.delta,
          turns: previous?.turns ?? 0, toolCalls: previous?.toolCalls ?? 0,
          ...(pending.length ? { pendingBatch: pending.map(call => call.id) } : {}) };
        const updated = this.store.artifact(json(state));
        this.store.db.prepare(`INSERT INTO agent_threads VALUES(?,?,?,?,?,?)
          ON CONFLICT(run,task) DO UPDATE SET binding=excluded.binding,fence=excluded.fence,state=excluded.state`)
          .run(c.runId, c.task.id, binding, c.fence, row?.seq ?? 0, updated);
        this.store.db.prepare("DELETE FROM agent_receipts WHERE run=? AND task=?").run(c.runId, c.task.id);
        this.store.db.prepare("DELETE FROM agent_feedback WHERE run=? AND task=?").run(c.runId, c.task.id);
        this.store.db.prepare("UPDATE shared_pin_rebind SET applied=1 WHERE run=? AND task=?").run(c.runId, c.task.id);
        this.store.event("thread.pin_revision", { revision: pin.revision, priorState: pin.prior_state, fence: c.fence }, c.runId, c.task.id);
        return { capsule: c, seq: row?.seq ?? 0, state };
      }
      if (row) {
        invariant(row.fence <= c.fence, "thread fence regression");
        const state = this.store.readArtifact(row.state) as unknown as ThreadState;
        if (state.contextLimit === undefined) {
          // One-time migration for threads admitted before context envelopes were
          // bound durably. Pin the envelope observed at first upgraded resume.
          invariant(row.binding === legacyBinding, "thread input binding changed");
          state.contextLimit = initial.contextLimit;
          const stateHash = this.store.artifact(json(state));
          this.store.db.prepare("UPDATE agent_threads SET binding=?,fence=?,state=? WHERE run=? AND task=?")
            .run(binding, c.fence, stateHash, c.runId, c.task.id);
          this.store.event("thread.context.pinned", { contextLimit: state.contextLimit, migrated: true }, c.runId, c.task.id);
          return { capsule: c, seq: row.seq, state };
        }
        const persistedBinding = digest({ task: c.task, dependencies: c.dependencies, contract: c.contractHash,
          recipe: c.recipeHash, contextLimit: state.contextLimit });
        invariant(row.binding === persistedBinding, "thread input binding changed");
        this.store.db.prepare("UPDATE agent_threads SET fence=? WHERE run=? AND task=?").run(c.fence, c.runId, c.task.id);
        return { capsule: c, seq: row.seq, state };
      }
      this.store.db.prepare("INSERT INTO agent_threads VALUES(?,?,?,?,0,?)").run(c.runId, c.task.id, binding, c.fence, hash);
      this.store.event("thread.context.pinned", { contextLimit: initial.contextLimit, migrated: false }, c.runId, c.task.id);
      return { capsule: c, seq: 0, state: initial };
    });
  }
  checkpoint(t: Thread, kind: string, payload: unknown): void {
    this.checkpointEvents(t, [{ kind, payload }]);
  }
  queueHostUpdate(t: Thread, kind: HostStateUpdate["kind"], inputDigest: string, payload: Json): void {
    const { runId, fence, task } = t.capsule;
    const id = digest([runId, task.id, fence, kind, inputDigest, payload]);
    if (t.state.publishedHostUpdates?.includes(id) || t.state.hostUpdates?.some(update => update.id === id)) return;
    (t.state.hostUpdates ??= []).push({ schema: 1, id, kind, fence, inputDigest, payload });
    this.checkpoint(t, "host.update.queued", { id, kind, fence, inputDigest });
  }
  flushHostUpdates(t: Thread): void {
    if (!t.state.hostUpdates?.length || t.state.pending || t.state.pendingBatch?.length) return;
    const latest = t.state.history.findLastIndex(message => message.role === "assistant");
    const expected = t.state.history[latest]?.calls ?? [];
    const delivered = new Set(t.state.history.slice(latest + 1).filter(message => message.role === "tool")
      .map(message => message.callId));
    if (expected.some(call => !delivered.has(call.id))) return;
    const updates = t.state.hostUpdates.filter(update => update.fence === t.capsule.fence);
    delete t.state.hostUpdates;
    for (const update of updates) {
      t.state.history.push({ role: "user", content: canonical({ hostStateUpdate: update }) });
      (t.state.publishedHostUpdates ??= []).push(update.id);
    }
    this.checkpoint(t, "host.update.flushed", { ids: updates.map(update => update.id) });
  }

  /** Publish ordered events at a single pre- or post-effect boundary. The durable
   * cursor and thread state advance together only after all records commit. */
  checkpointEvents(t: Thread, events: { kind: string; payload: unknown }[]): void {
    if (!events.length) return;
    const c = t.capsule;
    this.assertLease(c);
    const state = this.store.artifact(json(t.state));
    const hashes = events.map(event => this.store.artifact(json(event.payload)));
    this.store.transaction(() => {
      this.assertLease(c);
      const row = this.store.db.prepare("SELECT seq,fence FROM agent_threads WHERE run=? AND task=?").get(c.runId, c.task.id);
      invariant(row?.seq === t.seq && row?.fence === c.fence, "stale thread checkpoint");
      const insert = this.store.db.prepare("INSERT INTO agent_events VALUES(?,?,?,?,?,?)");
      for (const [i, { kind, payload }] of events.entries()) {
        const seq = t.seq + i + 1;
        insert.run(c.runId, c.task.id, seq, Date.now(), kind, hashes[i]);
        indexMemory(this.store, c.runId, c.task.id, seq, payload);
        this.knowledge?.observe(c, seq, (payload as any)?.memory ?? []);
      }
      if (t.state.debugging) {
        if (t.state.debugging.card)
          this.store.db.prepare("INSERT INTO agent_triage VALUES(?,?,?) ON CONFLICT(run,task) DO UPDATE SET card=excluded.card")
            .run(c.runId, c.task.id, canonical(t.state.debugging.card));
        else this.store.db.prepare("DELETE FROM agent_triage WHERE run=? AND task=?").run(c.runId, c.task.id);
      }
      if (t.state.decisions) {
        if (t.state.decisions.review)
          this.store.db.prepare("INSERT INTO agent_decision_reviews VALUES(?,?,?) ON CONFLICT(run,task) DO UPDATE SET card=excluded.card")
            .run(c.runId, c.task.id, canonical(t.state.decisions.review));
        else this.store.db.prepare("DELETE FROM agent_decision_reviews WHERE run=? AND task=?").run(c.runId, c.task.id);
      }
      this.store.db.prepare("UPDATE agent_threads SET seq=?,state=? WHERE run=? AND task=?").run(t.seq + events.length, state, c.runId, c.task.id);
    });
    t.seq += events.length;
  }
  receipt(c: Capsule, value: Json): string {
    this.assertWorkerOpen(c); const hash = this.store.artifact(value);
    this.store.transaction(() => {
      this.assertWorkerOpen(c);
      this.store.db.prepare("INSERT OR IGNORE INTO agent_receipts VALUES(?,?,?)").run(c.runId, c.task.id, hash);
    });
    return hash;
  }
  ownsReceipt(c: Capsule, hash: string): boolean {
    return /^[a-f0-9]{64}$/.test(hash) && !!this.store.db.prepare(
      "SELECT 1 FROM agent_receipts WHERE run=? AND task=? AND hash=?").get(c.runId, c.task.id, hash);
  }
  recall(c: Capsule, hash: string, offset = 0, length = 4096, sourceLease?: string | null): Json {
    invariant(Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(length) && length > 0 && length <= 8192, "invalid recall range");
    invariant(this.store.db.prepare("SELECT 1 FROM agent_receipts WHERE run=? AND task=? AND hash=?").get(c.runId, c.task.id, hash), "receipt not owned by this thread");
    const value = this.store.readArtifact(hash), lease = sourceLease === undefined ? null : leasedSource(value);
    invariant(!lease || sourceLease === lease.id, "source receipt outside active crystallization scope");
    const text = canonical(lease ? lease.body : value); const bytes = Buffer.from(text);
    return { receipt: hash, offset, bytes: bytes.length, content: bytes.subarray(offset, offset + length).toString("utf8"),
      ...(lease ? { sourceLease: lease.id } : {}),
      nextOffset: offset + length < bytes.length ? offset + length : null };
  }
  page(run: string, task: string, after = 0, limit = 10): Json[] {
    invariant(Number.isSafeInteger(after) && after >= 0 && Number.isSafeInteger(limit) && limit > 0 && limit <= 100, "invalid event page");
    return this.store.db.prepare("SELECT seq,at,kind,payload FROM agent_events WHERE run=? AND task=? AND seq>? ORDER BY seq LIMIT ?")
      .all(run, task, after, limit).map(row => ({ seq: row.seq, at: row.at, kind: row.kind, payloadHash: row.payload }));
  }
  historyPage(c: Capsule, after = 0, limit = 3, metadataOnly = false): Json {
    const events = this.page(c.runId, c.task.id, after, limit) as { seq: number; payloadHash: string; kind: string }[];
    if (metadataOnly) return { events, nextAfter: events.at(-1)?.seq ?? after };
    const results = events.map(e => {
      // A history page grants access only to this thread's event payloads.
      const value = this.store.readArtifact(e.payloadHash);
      const hash = this.receipt(c, value);
      return { ...e, receipt: hash, preview: canonical(value).slice(0, 800) };
    });
    return { events: results, nextAfter: events.at(-1)?.seq ?? after };
  }
  feedback(c: Capsule, verification?: Verification): string | null {
    if (verification) {
      this.assertLease(c);
      const hash = this.store.artifact(json(verification));
      this.store.transaction(() => {
        this.assertLease(c);
        this.store.db.prepare("INSERT INTO agent_feedback VALUES(?,?,?) ON CONFLICT(run,task) DO UPDATE SET hash=excluded.hash")
          .run(c.runId, c.task.id, hash);
      });
      return hash;
    }
    return this.store.db.prepare("SELECT hash FROM agent_feedback WHERE run=? AND task=?").get(c.runId, c.task.id)?.hash ?? null;
  }
  async reserve(c: Capsule, provider: string, body: Json, budget: SwarmBudget, signal: AbortSignal,
    replayBody?: Json): Promise<string> {
    const waitingSince = performance.now();
    if (replayBody !== undefined) {
      const wire = body as Record<string, Json>, logical = replayBody as Record<string, Json>;
      invariant(wire && logical && typeof wire.model === "string" && typeof logical.model === "string" &&
        digest({ ...wire, model: logical.model }) === digest(logical),
      "route replay binding may only change the model identifier");
    }
    const count = Buffer.byteLength(canonical(body)); const request = this.store.artifact(body);
    // Meter/store the exact wire payload. Alternate models compete for the
    // same logical turn, whose original input must remain replayable on restart.
    const replayRequest = replayBody === undefined || digest(replayBody) === request ? null : this.store.artifact(replayBody);
    for (;;) {
      signal.throwIfAborted();
      const id = this.store.transaction(() => {
        this.assertWorkerOpen(c); const now = Date.now();
        // A lost RPC is unknown spend, never a refund or a known-zero request.
        this.store.db.prepare("UPDATE agent_requests SET status='UNKNOWN' WHERE status='ACTIVE' AND deadline<=?").run(now);
        const used = runRequestTotals(this.store, c.runId);
        if (used.requests >= budget.maxRequests || used.bytes + count > budget.maxRequestBytes) throw new FatalAttemptError("RUN_REQUEST_BUDGET_EXHAUSTED");
        objectiveRequestBudget(this.store, c.runId, count);
        const wake = this.providerRecovery.ready(provider, c.runId, c.task.id, c.fence, now);
        if (wake !== null) return { wake };
        const live = this.store.db.prepare("SELECT COUNT(*) AS n FROM agent_requests WHERE provider=? AND status='ACTIVE'").get(provider)!.n;
        if (live >= budget.modelConcurrency) return null;
        chargeOperationsRequest(this.store, count);
        const id = randomUUID();
        this.store.db.prepare(`INSERT INTO agent_requests
          (id,run,task,fence,provider,bytes,request,started,deadline,status,wait_ms,replay_request)
          VALUES(?,?,?,?,?,?,?,?,?,'ACTIVE',?,?)`)
          .run(id, c.runId, c.task.id, c.fence, provider, count, request, now, now + budget.requestTimeoutMs,
            Math.max(0, performance.now() - waitingSince), replayRequest);
        this.providerRecovery.admit(id, provider);
        return id;
      });
      if (typeof id === "string") return id;
      if (id) throw new DeferredAttemptError("provider", id.wake, "Provider cooldown or recovery probe; durable resume scheduled");
      // Same-process releases wake waiters immediately; the timeout is only a
      // bounded fallback for another process sharing the SQLite store.
      await waitPermit(provider, signal);
    }
  }
  /** Reserve a provider request for host control-plane work such as bounded
   * objective replanning. It shares the run's request/byte budget and provider
   * concurrency pool but does not require a live worker lease. */
  async reserveRun(run: string, task: string, provider: string, body: Json,
    budget: SwarmBudget, signal: AbortSignal): Promise<string> {
    const waitingSince = performance.now();
    invariant(typeof task === "string" && task.length > 0 && task.length <= 128, "invalid control-plane task");
    const count = Buffer.byteLength(canonical(body)); const request = this.store.artifact(body);
    for (;;) {
      signal.throwIfAborted();
      const id = this.store.transaction(() => {
        invariant(this.store.db.prepare("SELECT 1 FROM runs WHERE id=?").get(run), "unknown run");
        const now = Date.now();
        this.store.db.prepare("UPDATE agent_requests SET status='UNKNOWN' WHERE status='ACTIVE' AND deadline<=?").run(now);
        const used = runRequestTotals(this.store, run);
        if (used.requests >= budget.maxRequests || used.bytes + count > budget.maxRequestBytes)
          throw new FatalAttemptError("RUN_REQUEST_BUDGET_EXHAUSTED");
        objectiveRequestBudget(this.store, run, count);
        const wake = this.providerRecovery.ready(provider, run, task, 0, now);
        if (wake !== null) return { wake };
        const live = this.store.db.prepare("SELECT COUNT(*) AS n FROM agent_requests WHERE provider=? AND status='ACTIVE'").get(provider)!.n;
        if (live >= budget.modelConcurrency) return null;
        const id = randomUUID();
        this.store.db.prepare(`INSERT INTO agent_requests
          (id,run,task,fence,provider,bytes,request,started,deadline,status,wait_ms)
          VALUES(?,?,?,?,?,?,?,?,?,'ACTIVE',?)`)
          .run(id, run, task, 0, provider, count, request, now, now + budget.requestTimeoutMs,
            Math.max(0, performance.now() - waitingSince));
        this.providerRecovery.admit(id, provider);
        return id;
      });
      if (typeof id === "string") return id;
      if (id) throw new DeferredAttemptError("provider", id.wake, "Recovery provider cooldown or probe; durable retry scheduled");
      // Same-process releases wake waiters immediately; the timeout is only a
      // bounded fallback for another process sharing the SQLite store.
      await waitPermit(provider, signal);
    }
  }
  /** Replay a completed host control-plane API response by exact request body.
   * Used for crash-safe recovery planning; replay consumes no new request budget. */
  cachedRun(run: string, task: string, body: Json): Json | null {
    const request = digest(body);
    const row = this.store.db.prepare(`SELECT r.response FROM agent_requests r
      LEFT JOIN agent_provider_admissions a ON a.request=r.id
      WHERE r.run=? AND r.task=? AND r.request=? AND r.status='DONE' AND r.response IS NOT NULL
        AND (a.outcome IS NULL OR a.outcome='SUCCESS')
      ORDER BY r.started DESC,r.id DESC LIMIT 1`).get(run, task, request);
    return row?.response ? this.store.readArtifact(String(row.response)) : null;
  }

  /** Host-authenticated replay binding only; callers may choose a deterministic
   * compatible projection, but cached() still enforces the exact body digest. */
  replyRequestHash(c: Capsule, step: number): string | null {
    this.assertLease(c);
    invariant(Number.isSafeInteger(step) && step >= 0, "invalid model step");
    const row = this.store.db.prepare("SELECT body FROM agent_replies WHERE run=? AND task=? AND step=?")
      .get(c.runId, c.task.id, step);
    return row ? String(row.body) : null;
  }
  hasReply(c: Capsule, step: number): boolean {
    this.assertLease(c);
    invariant(Number.isSafeInteger(step) && step >= 0, "invalid model step");
    return !!this.store.db.prepare("SELECT 1 FROM agent_replies WHERE run=? AND task=? AND step=?")
      .get(c.runId, c.task.id, step);
  }
  cached(c: Capsule, step: number, body: Json): Json | null {
    this.assertLease(c);
    const row = this.store.db.prepare("SELECT body,response FROM agent_replies WHERE run=? AND task=? AND step=?").get(c.runId, c.task.id, step);
    if (!row) return null;
    invariant(row.body === digest(body), "model replay input drift");
    return this.store.readArtifact(row.response);
  }
  complete(id: string, tokens: number | null, response: Json | null, step?: number,
    competing = false): boolean {
    invariant(tokens === null || (Number.isSafeInteger(tokens) && tokens >= 0), "invalid provider usage");
    const hash = response === null ? null : this.store.artifact(response);
    const billing = providerBilling(response);
    return this.store.transaction(() => {
      const row = this.store.db.prepare("SELECT * FROM agent_requests WHERE id=?").get(id);
      invariant(row && row.status !== "DONE", "unknown/already completed request");
      this.store.db.prepare("UPDATE agent_requests SET status=?,tokens=?,response=?,finished=? WHERE id=?")
        .run(response === null ? "UNKNOWN" : "DONE", tokens, hash, Date.now(), id);
      if (billing) this.store.db.prepare("INSERT INTO agent_request_billing VALUES(?,?,?,?,?)")
        .run(id, billing.uncachedInput, billing.hit, billing.write, billing.output);
      this.store.changed();
      notifyPermit(String(row.provider));
      return step !== undefined && hash ? this.recordReply(row, hash, step, competing) : false;
    });
  }
  /** Select an already metered rejected hedge only after no valid route won. */
  publishReply(id: string, step: number): boolean {
    return this.store.transaction(() => {
      const row = this.store.db.prepare("SELECT * FROM agent_requests WHERE id=?").get(id);
      invariant(row?.status === "DONE" && row.response, "reply requires a completed response");
      return this.recordReply(row, String(row.response), step, true);
    });
  }
  private recordReply(row: Record<string, any>, hash: string, step: number, competing: boolean): boolean {
    const task = this.store.db.prepare("SELECT status,fence,deadline FROM tasks WHERE run=? AND id=?").get(row.run, row.task);
    // Late spend remains recorded, but superseded RPCs cannot publish replies.
    if (task?.status !== "RUNNING" || task.fence !== row.fence || task.deadline <= Date.now() ||
        this.store.db.prepare("SELECT 1 FROM agent_closure_effects WHERE run=? AND task=?").get(row.run, row.task)) return false;
    invariant(Number.isSafeInteger(step) && step >= 0, "invalid model step");
    const replayRequest = row.replay_request ?? row.request;
    const old = this.store.db.prepare("SELECT body,response FROM agent_replies WHERE run=? AND task=? AND step=?").get(row.run, row.task, step);
    if (old) {
      invariant(old.body === replayRequest, "model replay input drift");
      if (!competing) invariant(old.response === hash, "model reply already committed");
      return old.response === hash;
    }
    this.store.db.prepare("INSERT INTO agent_replies VALUES(?,?,?,?,?)")
      .run(row.run, row.task, step, replayRequest, hash);
    return true;
  }
  cooldown(provider: string, ms: number): void {
    invariant(Number.isFinite(ms) && ms >= 0 && ms <= 60000, "invalid provider cooldown");
    this.store.db.prepare("INSERT INTO agent_cooldowns VALUES(?,?) ON CONFLICT(provider) DO UPDATE SET until_ms=MAX(until_ms,excluded.until_ms)")
      .run(provider, Date.now() + ms);
    // Wake local waiters so they can observe the updated cooldown and choose
    // the bounded fallback interval instead of spinning.
    notifyPermit(provider);
  }
  providerFailure(id: string, retryAfter: string | null = null, status: number | null = null): number {
    const wake = this.providerRecovery.failure(id, retryAfter, status);
    const provider = String(this.store.db.prepare("SELECT provider FROM agent_requests WHERE id=?").get(id)!.provider);
    notifyPermit(provider); return wake;
  }
  providerSuccess(id: string): void {
    this.providerRecovery.success(id);
    const provider = String(this.store.db.prepare("SELECT provider FROM agent_requests WHERE id=?").get(id)!.provider);
    notifyPermit(provider);
  }
  billing(run: string, task: string): { count: number; uncachedInput: number; hit: number; write: number; output: number } {
    return this.store.db.prepare(`SELECT COUNT(*) AS count,COALESCE(SUM(b.uncached),0) AS uncachedInput,
      COALESCE(SUM(b.hit),0) AS hit,COALESCE(SUM(b.write),0) AS write,COALESCE(SUM(b.output),0) AS output
      FROM agent_requests r JOIN agent_request_billing b ON b.id=r.id WHERE r.run=? AND r.task=?`)
      .get(run, task) as ReturnType<SessionJournal["billing"]>;
  }
  usage(run: string, task?: string, fence?: number): { requests: number; requestBytes: number; knownTokens: number; unknownRequests: number; tokens: number | null } {
    const where = task === undefined ? "run=? AND task='' AND fence=0" : fence === undefined ? "run=? AND task=?" : "run=? AND task=? AND fence=?";
    const args = task === undefined ? [run] : fence === undefined ? [run, task] : [run, task, fence];
    const row = this.store.db.prepare(`SELECT COALESCE(SUM(requests),0) AS n,COALESCE(SUM(bytes),0) AS bytes,COALESCE(SUM(tokens),0) AS tokens,
      COALESCE(SUM(missing),0) AS unknown_count FROM agent_request_totals WHERE ${where}`).get(...args)!;
    return { requests: row.n, requestBytes: row.bytes, knownTokens: row.tokens, unknownRequests: row.unknown_count,
      tokens: row.unknown_count ? null : row.tokens };
  }
}
