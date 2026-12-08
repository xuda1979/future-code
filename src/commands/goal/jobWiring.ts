/** Goal-side wiring of the ordinary long-goal path to the durable external-job
 * lifecycle (`jobLifecycle.ts`) and the compatible Python/agent endpoint reached
 * through the pinned adapter (`defaultRPC`).
 *
 * Gap: a long goal that submits remote work through a side channel leaves no
 * durable record that the *goal* owns a job. A dropped submit reply, a
 * controller restart or a stale owner generation could then either lose the
 * result or double-spend an accelerator.
 *
 * Contract implemented here (plan, week-2 gate):
 *  - the logical key is derived from the goal identity, so one goal returns one
 *    reconciled job;
 *  - submission intent is written to the lifecycle journal before dispatch
 *    (`JobLifecycle.ensure` does this), so a crash leaves a visible INTENT row;
 *  - the backend identity is persisted on the target (`work-state.json`
 *    `activeJob`) so a restarted controller reopens the same journal and
 *    inspects by key instead of resubmitting;
 *  - writes from an obsolete owner generation are rejected by the lifecycle;
 *  - a short goal keeps its direct path: nothing here runs unless the caller opts
 *    in and the goal is long-horizon.
 *
 * Observation mode by default. This module records and reconciles. A remote
 * SUCCEEDED is a job observation, never an independent acceptance verdict. */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { digest } from '../../harness/foundry/kernel.ts';
import { JobLifecycle, type JobRunner, type LifecycleJob } from '../../harness/foundry/swarm/durable/jobLifecycle.ts';
import type { Json } from '../../harness/foundry/types.ts';

/** Opt-in until an A/B experiment shows a measured win over the direct path. */
export const GOAL_JOB_ENV = 'FUTURE_CODE_GOAL_JOB_WIRING';
/** Same bound the work-state reader enforces; a writer that exceeded it would
 * produce a record the anchor then refuses to show. */
const MAX_WORK_STATE_BYTES = 512 * 1024;

export function goalJobWiringEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[GOAL_JOB_ENV] === '1';
}

/** Stable logical job identity. One goal, one template and one input map to one
 * remote job; a replay of the same request therefore deduplicates at the target
 * rather than launching a second billable run. `digest` yields 64 lowercase hex
 * characters, which is what `JobLifecycle` requires of a key. */
export function goalJobKey(goal: string, template: string, input?: Json): string {
  return digest({ kind: 'goal-job', goal, template, input: input ?? null } as Json);
}

export interface ActiveJob {
  id: string;
  target: string;
  checkpoint: string;
  lastProgress: string;
  nextCheck: string;
}

type RecordValue = { [key: string]: unknown };

function object(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 &&
    Buffer.byteLength(value) <= 2048 && !value.includes('\0');
}

/** Path of the bounded operational record that lives beside this session's
 * report. Derived from the exported report path so the goal module stays the
 * single authority on session/directory layout. */
export function workStatePath(reportPath: string): string {
  return join(dirname(reportPath), 'work-state.json');
}

/** Same safety posture as the reader: no symlink, no oversized file, no partial
 * record. Returns undefined for "absent or unusable" rather than throwing, so a
 * corrupt hint file cannot block the goal. */
export function readWorkState(reportPath: string): RecordValue | undefined {
  const path = workStatePath(reportPath);
  let fd: number | undefined;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_WORK_STATE_BYTES) return undefined;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > MAX_WORK_STATE_BYTES || opened.dev !== stat.dev || opened.ino !== stat.ino) return undefined;
    const bytes = Buffer.alloc(MAX_WORK_STATE_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const n = readSync(fd, bytes, size, bytes.length - size, null);
      if (n === 0) break;
      size += n;
    }
    if (size > MAX_WORK_STATE_BYTES) return undefined;
    const value: unknown = JSON.parse(bytes.subarray(0, size).toString('utf8'));
    return object(value) ? value : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Merge `activeJob` into the bounded record and write it atomically. Fields that
 * belong to another objective/revision are dropped rather than carried, so a
 * superseded goal cannot inherit a stale job identity. `activeJob: null` clears
 * the field on a terminal or abandoned job. */
export function writeActiveJob(reportPath: string, fields: {
  goal: string;
  revision: number;
  nextAction: string;
  activeJob: ActiveJob | null;
}): void {
  if (typeof fields.goal !== 'string' || !fields.goal.trim() || Buffer.byteLength(fields.goal) > 65_536 || fields.goal.includes('\0'))
    throw new Error('invalid goal text for work state');
  if (!Number.isSafeInteger(fields.revision) || fields.revision < 1) throw new Error('invalid goal revision for work state');
  if (!text(fields.nextAction)) throw new Error('invalid next action for work state');
  const existing = readWorkState(reportPath);
  const sameObjective = existing !== undefined && existing.schema === 1 &&
    existing.goal === fields.goal && existing.revision === fields.revision;
  const base: RecordValue = sameObjective ? { ...existing! } : { schema: 1, goal: fields.goal, revision: fields.revision };
  base.schema = 1;
  base.goal = fields.goal;
  base.revision = fields.revision;
  base.nextAction = fields.nextAction;
  if (fields.activeJob === null) delete base.activeJob;
  else {
    const job = fields.activeJob;
    if (![job.id, job.target, job.checkpoint, job.lastProgress, job.nextCheck].every(text))
      throw new Error('invalid active job fields');
    base.activeJob = {
      id: job.id, target: job.target, checkpoint: job.checkpoint,
      lastProgress: job.lastProgress, nextCheck: job.nextCheck,
    };
  }
  const encoded = JSON.stringify(base) + '\n';
  if (Buffer.byteLength(encoded) > MAX_WORK_STATE_BYTES) throw new Error('work state exceeds its bounded size');
  const path = workStatePath(reportPath);
  const dir = dirname(path);
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('unsafe goal state directory');
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('unsafe work state file');
  const tmp = join(dir, `.work-state-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, encoded, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** Projection of a lifecycle record into the five bounded hint fields. The
 * checkpoint is a semantic milestone, never a wall-clock heartbeat, so the anchor
 * shows movement rather than liveness. */
export function activeJobFor(job: LifecycleJob, target: string): ActiveJob {
  const id = job.backendId ?? job.key;
  return {
    id,
    target,
    checkpoint: job.progressToken && job.progressToken.trim() ? job.progressToken.slice(0, 1024) : `attempt ${job.attempt} @ sequence ${job.sequence}`,
    lastProgress: `${job.status} (attempt ${job.attempt}, sequence ${job.sequence})`,
    nextCheck: job.status === 'SUCCEEDED' || job.status === 'FAILED' || job.status === 'CANCELLED'
      ? 'terminal; reconcile the accepted artifact before any replacement'
      : 'inspect by stable key before treating a quiet port as a dead job',
  };
}

export interface GoalJobOptions {
  /** Session goal report path; `work-state.json` is written beside it. */
  reportPath: string;
  /** Exact root objective text, byte-identical to the bound goal. */
  goal: string;
  revision: number;
  /** Pinned job template name; recorded in the journal and the hint record. */
  template: string;
  /** Human-readable target label persisted in `activeJob.target`. */
  target: string;
  input?: Json;
  /** The endpoint runner (pinned adapter over `defaultRPC` in production). */
  runner: JobRunner;
  /** Directory holding the lifecycle journal (`<store root>/durable`). */
  directory: string;
  /** Scheduler claim fence. A restarted controller reopens with a higher value. */
  owner?: number;
  /** Next executable action to keep in the record while the job is live. */
  nextAction: string;
  write?: (fields: { goal: string; revision: number; nextAction: string; activeJob: ActiveJob | null }) => void;
  signal: AbortSignal;
}

export interface GoalJobResult {
  key: string;
  job: LifecycleJob;
  /** True when a previously submitted journal entry was reopened instead of a
   * fresh submission. Callers must not treat this as a duplicate failure. */
  resumed: boolean;
}

/** Ensure-then-observe for a long goal.
 *
 * First call: writes the intent durably, dispatches once, and persists the
 * backend identity on the target. Later calls (same process or after a restart)
 * find `submitted` already set and only inspect — so a lost reply is resolved by
 * the stable key, not by a second launch. An ambiguous submit leaves the job
 * UNKNOWN, which is the plan's required state; the next `inspect` resolves it. */
export async function wireGoalJob(options: GoalJobOptions): Promise<GoalJobResult> {
  options.signal.throwIfAborted();
  const key = goalJobKey(options.goal, options.template, options.input);
  const lifecycle = new JobLifecycle(options.directory, options.runner,
    options.owner === undefined ? {} : { owner: options.owner });
  const write = options.write ?? ((fields) => writeActiveJob(options.reportPath, fields));
  const before = lifecycle.get(key);
  const resumed = before !== undefined && before.submitted;
  const job = resumed ? await lifecycle.inspect(key, options.signal) : await lifecycle.ensure(key, options.template, options.input, options.signal);
  if (!options.signal.aborted) {
    write({
      goal: options.goal, revision: options.revision, nextAction: options.nextAction,
      activeJob: activeJobFor(job, options.target),
    });
  }
  return { key, job, resumed };
}

/** Clear the hint record once a job's artifact has been reconciled and accepted
 * elsewhere. The lifecycle journal keeps the history; only the bounded hint is
 * removed so a completed goal does not point at a finished job forever. */
export function clearActiveJob(reportPath: string, goal: string, revision: number, nextAction: string,
  write: GoalJobOptions['write'] = (fields) => writeActiveJob(reportPath, fields)): void {
  write({ goal, revision, nextAction, activeJob: null });
}
