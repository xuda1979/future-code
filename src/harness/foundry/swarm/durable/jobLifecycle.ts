/** Durable external-job lifecycle: submit once, survive a lost reply, and
 * resume observing after a restart.
 *
 * Gap: job submission was a single in-memory call. If the reply never arrived
 * (timeout, dropped connection, controller exit) the harness could not tell
 * whether the remote work started, and a second attempt could double-spend an
 * expensive accelerator. Nothing recorded which backend ID belonged to which
 * logical request, so a restarted controller could not resume the observation
 * where it stopped.
 *
 * This lifecycle fixes the ordering: the submission intent is written to a
 * StateStore *before* the remote call, deduplication is by the logical key, the
 * backend ID is persisted on the target, and a superseded owner generation may
 * not overwrite a newer owner's record. Events form a cursor-addressed log, so
 * a reconnect replays only what was not yet acknowledged.
 *
 * The lifecycle records and reconciles state. It does not schedule, budget, or
 * accept results: a remote SUCCEEDED here is an observation, never an
 * independent verdict. */
import { digest, invariant } from "../../kernel.ts";
import { StateStore } from "./stateStore.ts";
import type { Json } from "../../types.ts";

export const LIFECYCLE_SCHEMA = 1;
/** Default page size for events(cursor). */
export const DEFAULT_EVENT_PAGE = 50;
export const MAX_EVENT_PAGE = 200;
const PADDED = 12;

/** Operations a runner may advertise. ensure/inspect are mandatory: without
 * them a job cannot be submitted or observed at all. */
export const RUNNER_OPERATIONS = ["ensure", "inspect", "cancel", "read_artifact"] as const;
export type JobOperation = (typeof RUNNER_OPERATIONS)[number];
const MANDATORY_OPERATIONS: JobOperation[] = ["ensure", "inspect"];

export type JobStatus = "INTENT" | "UNKNOWN" | "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
const TERMINAL: JobStatus[] = ["SUCCEEDED", "FAILED", "CANCELLED"];

/** What a runner says it is and what it can do. Recorded durably so a
 * controller can tell whether a resumed journal belongs to a compatible
 * backend. */
export interface RunnerAdvertisement {
  schema: 1;
  /** e.g. "research-job-agent/1"; free-form but bounded. */
  version: string;
  operations: JobOperation[];
}

/** One request, in exactly the shape the adapter is sent. `input` is opaque to
 * the lifecycle; identity is the caller's stable `key`. */
export interface LifecycleRequest {
  schema: 1;
  operation: JobOperation;
  key: string;
  template: string;
  /** Present once known. A lost submit reply means this stays undefined and the
   * next inspect resolves by `key` alone. */
  jobId?: string;
  input?: Json;
}

export interface LifecycleReply {
  schema: 1;
  key: string;
  jobId: string;
  status: JobStatus;
  progressToken?: string;
  attempt?: number;
  sequence?: number;
  result?: Json;
}

/** The remote side. A runner is pinned and trusted; it MUST dedupe ensure by
 * logical key, or a retried submission double-spends. */
export interface JobRunner {
  advertise(): RunnerAdvertisement;
  ensure(request: LifecycleRequest, signal: AbortSignal): Promise<LifecycleReply>;
  inspect(request: LifecycleRequest, signal: AbortSignal): Promise<LifecycleReply>;
  cancel?(request: LifecycleRequest, signal: AbortSignal): Promise<LifecycleReply>;
}

export interface LifecycleJob {
  schema: 1;
  /** Logical key: the adapter-stable identity of the request. */
  key: string;
  template: string;
  status: JobStatus;
  /** Owner generation that last wrote this record. */
  owner: number;
  /** Remote identity, persisted as soon as any reply carries it. */
  backendId: string | null;
  attempt: number;
  /** Last acknowledged observation sequence. */
  sequence: number;
  /** True once the intent row exists; distinguishes "never submitted" from
   * "submitted, reply lost". */
  submitted: boolean;
  /** digest of the last accepted reply. */
  receipt: string | null;
  progressToken?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LifecycleEvent {
  schema: 1;
  id: number;
  kind: "submitted" | "observed" | "replayed" | "cancelled" | "obsolete-write" | "runner";
  key: string;
  status: JobStatus | "ADVERTISED";
  jobId?: string;
  attempt?: number;
  sequence?: number;
  at: string;
}

export interface EventPage {
  /** Cursor the caller passed in. */
  cursor: number;
  /** Pass this as the next cursor; equal to cursor when nothing was new. */
  nextCursor: number;
  items: LifecycleEvent[];
  /** False when the page stopped because it filled; more events may follow. */
  complete: boolean;
}

function jobKey(key: string): string { return `job.${key}`; }
function eventKey(seq: number): string { return `event.${String(seq).padStart(PADDED, "0")}`; }

/** The refusal a non-cancel-capable runner forces: the job is still live, so
 * releasing its allocation could let a second owner double-spend the budget. */
function CANCEL_UNSUPPORTED(status: JobStatus): string {
  return `runner does not advertise cancel and the remote job is ${status}; ` +
    "confirm termination before releasing the job allocation";
}

/** Read-only event paging over a lifecycle journal. Free of any runner so a CLI
 * can replay events without constructing (and advertising) a backend. When
 * `key` is given only that job's events page, so one operator's cursor never
 * depends on other jobs' traffic. */
export function readLifecycleEvents(directory: string, cursor = 0, limit = DEFAULT_EVENT_PAGE, key?: string): EventPage {
  invariant(typeof directory === "string" && directory.length > 0, "invalid lifecycle directory");
  invariant(Number.isSafeInteger(cursor) && cursor >= 0, "invalid event cursor");
  invariant(Number.isSafeInteger(limit) && limit > 0 && limit <= MAX_EVENT_PAGE, "invalid event page size");
  if (key !== undefined) validateKey(key);
  const store = new StateStore(directory, "job-lifecycle");
  const items = store.prefix("event.")
    .map(r => r.value as LifecycleEvent)
    .filter(e => e.id > cursor && (key === undefined || e.key === key))
    .sort((a, b) => a.id - b.id);
  const page = items.slice(0, limit);
  return {
    cursor,
    nextCursor: page.length > 0 ? page[page.length - 1].id : cursor,
    items: page,
    complete: items.length <= page.length,
  };
}

function validateKey(key: unknown): asserts key is string {
  invariant(typeof key === "string" && /^[a-f0-9]{64}$/.test(key), "invalid logical job key");
}

function validateAdvertisement(a: RunnerAdvertisement): void {
  invariant(a !== null && typeof a === "object" && !Array.isArray(a), "invalid runner advertisement");
  invariant(a.schema === LIFECYCLE_SCHEMA, "invalid runner advertisement schema");
  invariant(typeof a.version === "string" && a.version.length > 0 && a.version.length <= 64 &&
    !/[\0\n]/.test(a.version), "invalid runner version");
  invariant(Array.isArray(a.operations) && a.operations.length > 0 && a.operations.length <= RUNNER_OPERATIONS.length &&
    new Set(a.operations).size === a.operations.length, "invalid runner operations");
  for (const operation of a.operations)
    invariant((RUNNER_OPERATIONS as readonly string[]).includes(operation), `unknown runner operation ${String(operation)}`);
  for (const mandatory of MANDATORY_OPERATIONS)
    invariant(a.operations.includes(mandatory), `runner must advertise ${mandatory}`);
}

/** Only fields the adapter is allowed to send, each bounded. A reply is
 * untrusted input at this boundary. */
function validateReply(reply: LifecycleReply, key: string, operation: string): asserts reply is LifecycleReply {
  invariant(reply !== null && typeof reply === "object" && !Array.isArray(reply), `invalid ${operation} reply`);
  for (const field of Object.keys(reply))
    invariant(["schema", "key", "jobId", "status", "progressToken", "attempt", "sequence", "result"].includes(field),
      `unexpected ${operation} reply field ${field}`);
  invariant(reply.schema === LIFECYCLE_SCHEMA, `invalid ${operation} reply schema`);
  invariant(reply.key === key, `invalid ${operation} reply key`);
  invariant(typeof reply.jobId === "string" && reply.jobId.length > 0 && reply.jobId.length <= 512 &&
    !reply.jobId.includes("\0"), `invalid ${operation} reply job identity`);
  invariant([...TERMINAL, "QUEUED", "RUNNING", "UNKNOWN"].includes(reply.status), `invalid ${operation} reply status`);
  if (reply.progressToken !== undefined)
    invariant(typeof reply.progressToken === "string" && reply.progressToken.length > 0 &&
      reply.progressToken.length <= 512, `invalid ${operation} reply progress token`);
  for (const [name, value] of [["attempt", reply.attempt], ["sequence", reply.sequence]] as const)
    invariant(value === undefined || (Number.isSafeInteger(value) && value >= 0), `invalid ${operation} reply ${name}`);
  if (reply.status === "SUCCEEDED") invariant(Object.hasOwn(reply, "result"), `successful ${operation} reply needs a result`);
}

export class JobLifecycle {
  private readonly store: StateStore;
  private readonly runner: JobRunner;
  private readonly owner: number;
  private readonly advertisement: RunnerAdvertisement;

  /** `owner` is this controller's generation. A restarted controller passes a
   * higher value; a superseded one keeps its old value and loses write rights. */
  constructor(directory: string, runner: JobRunner, options: { owner?: number } = {}) {
    invariant(typeof directory === "string" && directory.length > 0, "invalid lifecycle directory");
    const owner = options.owner ?? 1;
    invariant(Number.isSafeInteger(owner) && owner >= 1, "invalid owner generation");
    this.store = new StateStore(directory, "job-lifecycle");
    this.runner = runner;
    this.owner = owner;
    this.advertisement = runner.advertise();
    validateAdvertisement(this.advertisement);
  }

  /** The runner as advertised by this controller. Re-read after a restart; it
   * is recomputed (not cached from disk) so a stale version cannot be
   * silently inherited. */
  advertise(): RunnerAdvertisement {
    return { schema: 1, version: this.advertisement.version, operations: [...this.advertisement.operations] };
  }

  /** Submit once. Writes the intent durably before dispatch, deduplicates by
   * logical key, and resolves an ambiguous dispatch to UNKNOWN rather than
   * pretending the job never started. */
  async ensure(key: string, template: string, input: Json, signal: AbortSignal): Promise<LifecycleJob> {
    validateKey(key);
    invariant(typeof template === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(template), "invalid job template");
    signal.throwIfAborted();
    const existing = this.get(key);
    if (existing !== undefined) {
      // Deduplication by logical key: one request, one remote job.
      if (existing.submitted) return existing;
    }
    const now = new Date().toISOString();
    const intent: LifecycleJob = existing ?? {
      schema: 1, key, template, status: "INTENT", owner: this.owner, backendId: null,
      attempt: 0, sequence: 0, submitted: true, receipt: null, createdAt: now, updatedAt: now,
    };
    const record: LifecycleJob = { ...intent, submitted: true, owner: this.owner, updatedAt: now };
    if (existing === undefined) record.createdAt = now;
    // Intent first: a crash between here and dispatch leaves a visible INTENT
    // row, not an invisible in-flight submission.
    this.store.put(jobKey(key), record);
    this.append({ kind: "submitted", key, status: record.status });
    try {
      const reply = await this.runner.ensure({ schema: 1, operation: "ensure", key, template, input }, signal);
      return this.record(key, reply, this.owner);
    } catch (error) {
      if (signal.aborted) throw error;
      // Ambiguous outcome: the remote may or may not have started. Keep the
      // intent and mark it UNKNOWN so a later inspect can resolve by key.
      const current = this.get(key)!;
      const unknown: LifecycleJob = { ...current, status: "UNKNOWN", updatedAt: new Date().toISOString() };
      this.store.put(jobKey(key), unknown);
      this.append({ kind: "observed", key, status: "UNKNOWN", ...(current.backendId ? { jobId: current.backendId } : {}) });
      return unknown;
    }
  }

  /** Bounded read-only observation. Resolves a lost submit reply by key alone. */
  async inspect(key: string, signal: AbortSignal): Promise<LifecycleJob> {
    validateKey(key);
    const current = this.get(key);
    invariant(current !== undefined, `unknown job: ${key.slice(0, 12)}`);
    signal.throwIfAborted();
    if (this.terminal(current)) return current;
    const reply = await this.runner.inspect(this.request("inspect", current), signal);
    return this.record(key, reply, this.owner);
  }

  /** Confirm termination at the backend, then record the terminal state. A
   * runner that cannot cancel leaves the job running: refusing is the only safe
   * answer, because releasing the allocation without confirmed termination
   * would let two owners spend the same budget. */
  async cancel(key: string, signal: AbortSignal): Promise<LifecycleJob> {
    validateKey(key);
    const current = this.get(key);
    invariant(current !== undefined, `unknown job: ${key.slice(0, 12)}`);
    signal.throwIfAborted();
    if (this.terminal(current)) return current;
    if (this.advertisement.operations.includes("cancel")) {
      invariant(typeof this.runner.cancel === "function", "runner advertises cancel but does not implement it");
      const reply = await this.runner.cancel(this.request("cancel", current), signal);
      invariant(TERMINAL.includes(reply.status), "cancel reply must be terminal");
      const done = this.record(key, reply, this.owner);
      this.append({ kind: "cancelled", key, status: done.status, ...(done.backendId ? { jobId: done.backendId } : {}) });
      return done;
    }
    const observed = await this.inspect(key, signal);
    invariant(this.terminal(observed), CANCEL_UNSUPPORTED(observed.status));
    return observed;
  }

  /** Seed the journal from a job that was submitted elsewhere (for example a
   * durable `research_jobs` row written by a controller whose lifecycle journal
   * did not survive). Idempotent: an existing record wins, so adopting twice is
   * safe and a stale seed cannot roll back a newer observation. */
  adopt(key: string, template: string, seed: { status: JobStatus; backendId: string | null; attempt?: number; sequence?: number }): LifecycleJob {
    validateKey(key);
    invariant(typeof template === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(template), "invalid job template");
    invariant([...TERMINAL, "UNKNOWN", "QUEUED", "RUNNING"].includes(seed.status), "invalid adopted job status");
    invariant(seed.backendId === null || (typeof seed.backendId === "string" && seed.backendId.length > 0 &&
      seed.backendId.length <= 512 && !seed.backendId.includes("\0")), "invalid adopted job identity");
    const existing = this.get(key);
    if (existing !== undefined) return existing;
    const now = new Date().toISOString();
    const record: LifecycleJob = {
      schema: 1, key, template, status: seed.status, owner: this.owner, backendId: seed.backendId,
      attempt: Math.max(0, seed.attempt ?? 0), sequence: Math.max(0, seed.sequence ?? 0),
      submitted: true, receipt: null, createdAt: now, updatedAt: now,
    };
    this.store.put(jobKey(key), record);
    this.append({ kind: "runner", key, status: "ADVERTISED", ...(seed.backendId ? { jobId: seed.backendId } : {}) });
    return record;
  }

  /** Adopt a reply obtained elsewhere (operator reconciliation, or a peer
   * controller's journal). Writes from an older owner generation are rejected
   * so a late reply cannot clobber a newer owner's record. */
  record(key: string, reply: LifecycleReply, ownerGeneration = this.owner): LifecycleJob {
    validateKey(key);
    invariant(Number.isSafeInteger(ownerGeneration) && ownerGeneration >= 1, "invalid owner generation");
    const current = this.get(key);
    invariant(current !== undefined, `unknown job: ${key.slice(0, 12)}`);
    validateReply(reply, key, "observe");
    if (current.owner > ownerGeneration) {
      this.append({ kind: "obsolete-write", key, status: current.status,
        ...(current.backendId ? { jobId: current.backendId } : {}) });
      return current;
    }
    invariant(current.backendId === null || current.backendId === reply.jobId, "remote job identity changed");
    if (this.terminal(current)) {
      invariant(current.status === reply.status, "job already terminal with a different status");
      return current;
    }
    const attempt = Math.max(current.attempt, reply.attempt ?? current.attempt);
    const sequence = Math.max(current.sequence, reply.sequence ?? current.sequence);
    const replayed = reply.sequence !== undefined && reply.sequence <= current.sequence;
    const next: LifecycleJob = {
      ...current, status: reply.status, backendId: reply.jobId, attempt, sequence,
      owner: Math.max(current.owner, ownerGeneration),
      receipt: digest(reply as unknown as Json), updatedAt: new Date().toISOString(),
      ...(reply.progressToken !== undefined ? { progressToken: reply.progressToken }
        : current.progressToken !== undefined ? { progressToken: current.progressToken } : {}),
    };
    this.store.put(jobKey(key), next);
    this.append({ kind: replayed ? "replayed" : "observed", key, status: next.status, jobId: next.backendId!,
      attempt, sequence });
    return next;
  }

  get(key: string): LifecycleJob | undefined {
    // The on-disk journal is the authority. A controller that was superseded
    // must observe the newer owner's record before deciding it may write.
    this.store.refresh();
    const raw = this.store.get(jobKey(key)) as LifecycleJob | undefined;
    invariant(raw === undefined || raw.schema === LIFECYCLE_SCHEMA, "invalid stored job record");
    return raw;
  }

  /** Cursor-addressed event log. Reconnect replays strictly after `cursor`;
   * replaying an acknowledged page returns nothing new. */
  events(cursor = 0, limit = DEFAULT_EVENT_PAGE): EventPage {
    invariant(Number.isSafeInteger(cursor) && cursor >= 0, "invalid event cursor");
    invariant(Number.isSafeInteger(limit) && limit > 0 && limit <= MAX_EVENT_PAGE, "invalid event page size");
    const items = this.store.prefix("event.")
      .map(r => r.value as LifecycleEvent)
      .filter(e => e.id > cursor)
      .sort((a, b) => a.id - b.id);
    const page = items.slice(0, limit);
    return {
      cursor,
      nextCursor: page.length > 0 ? page[page.length - 1].id : cursor,
      items: page,
      complete: items.length <= page.length,
    };
  }

  private request(operation: JobOperation, current: LifecycleJob): LifecycleRequest {
    return { schema: 1, operation, key: current.key, template: current.template,
      ...(current.backendId !== null ? { jobId: current.backendId } : {}) };
  }

  private terminal(job: LifecycleJob): boolean { return TERMINAL.includes(job.status); }

  private append(event: Omit<LifecycleEvent, "schema" | "id" | "at">): void {
    const cursor = this.store.get("cursor") as { next: number } | undefined;
    const id = Math.max(0, Number(cursor?.next ?? 0)) + 1;
    invariant(id <= Number.MAX_SAFE_INTEGER - 1, "event log exhausted");
    const record: LifecycleEvent = { schema: 1, id, at: new Date().toISOString(), ...event };
    this.store.put(eventKey(id), record);
    this.store.put("cursor", { next: id });
  }
}
