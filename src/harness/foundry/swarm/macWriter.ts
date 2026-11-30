import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { checkPins } from "../commands.ts";
import { FatalAttemptError } from "../errors.ts";
import type { PinnedCommand } from "../types.ts";

export interface MacWriterContainment {
  kind: "macos_exclusive";
  uid: number;
  ps: PinnedCommand;
  lsof: PinnedCommand;
}

export class WriterClosureError extends FatalAttemptError {}

const failure = (reason: string) => new WriterClosureError("CLOSURE_MACOS_WRITER_UNPROVEN: " + reason);

export function otherAccountProcesses(text: string, controller: number, census: number, uid: number): number[] {
  const rows = new Map<number, { parent: number; uid: number; realUid: number }>();
  for (const line of text.trim().split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 4 || fields.some(value => !/^\d+$/.test(value))) throw failure("incomplete process census");
    const [pid, parent, owner, realUid] = fields.map(Number);
    if (rows.has(pid)) throw failure("ambiguous process census");
    rows.set(pid, { parent, uid: owner, realUid });
  }
  if (rows.get(controller)?.uid !== uid || rows.get(controller)?.realUid !== uid) throw failure("controller account changed");
  const ancestry = new Set([census, controller]);
  let parent = rows.get(controller)?.parent;
  while (parent && !ancestry.has(parent)) {
    ancestry.add(parent);
    parent = rows.get(parent)?.parent;
  }
  return [...rows].filter(([pid, row]) => !ancestry.has(pid) && (row.uid === uid || row.realUid === uid)).map(([pid]) => pid);
}

function macCensus(policy: MacWriterContainment): number[] {
  if (process.platform !== "darwin" || !policy.uid || process.getuid?.() !== policy.uid ||
      process.geteuid?.() !== policy.uid) throw failure("a dedicated non-root account is required");
  checkPins(policy.ps);
  const result = spawnSync(policy.ps.argv[0], ["-ax", "-o", "pid=,ppid=,uid=,ruid="], {
    cwd: "/", encoding: "utf8", env: { LC_ALL: "C" }, timeout: 1500, maxBuffer: 1024 * 1024,
  });
  if (result.status !== 0 || result.error || result.stderr) throw failure("process census unavailable");
  return otherAccountProcesses(result.stdout, process.pid, result.pid, policy.uid);
}

export function assertMacAccountIdle(policy: MacWriterContainment): void {
  if (macCensus(policy).length) throw failure("other processes use the dedicated account");
}

export async function drainMacWriters(policy: MacWriterContainment, leader: number): Promise<void> {
  try { process.kill(-leader, "SIGKILL"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw failure("could not close the writer process group");
  }
  const deadline = performance.now() + 750;
  while (macCensus(policy).length) {
    if (performance.now() >= deadline) throw failure("a detached process still owns the writer account");
    await delay(20);
  }
}

let tail = Promise.resolve();
export async function serialMacWriter<T>(action: () => Promise<T> | T): Promise<T> {
  const previous = tail;
  let done!: () => void;
  tail = new Promise(resolve => { done = resolve; });
  await previous;
  try { return await action(); }
  finally { done(); }
}

/** The host owns the private root and trusts the administrator and controller
 * ancestry. Other account processes and unprovable handle coverage deny CAS. */
export function assertMacWorkspaceClosed(policy: MacWriterContainment, tree: string): void {
  try {
    assertMacAccountIdle(policy);
    const root = realpathSync(dirname(tree));
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.uid !== policy.uid || (stat.mode & 0o077) !== 0 ||
        lstatSync(tree).isSymbolicLink() || dirname(realpathSync(tree)) !== root) throw failure("worktree lacks private ownership");
    checkPins(policy.lsof);
    const result = spawnSync(policy.lsof.argv[0], ["-nP", "-Fp", "+D", root], {
      cwd: "/", env: { LC_ALL: "C" }, encoding: "utf8", timeout: 3000, maxBuffer: 1024 * 1024,
    });
    if (result.error || result.status !== 1 || result.stderr || result.stdout) throw failure("worktree handle census did not prove closure");
    assertMacAccountIdle(policy);
  } catch (error) {
    if (error instanceof WriterClosureError) throw error;
    throw failure("could not verify worktree closure");
  }
}
