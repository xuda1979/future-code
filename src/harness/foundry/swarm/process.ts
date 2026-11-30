import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPins } from "../commands.ts";
import { invariant } from "../kernel.ts";
import type { PinnedCommand } from "../types.ts";
import { assertMacAccountIdle, drainMacWriters, serialMacWriter, WriterClosureError, type MacWriterContainment } from "./macWriter.ts";
export interface ProcessResult { code: number; stdout: string; stderr: string }
export const writerNamespaceArgs = ["--user", "--map-root-user", "--mount", "--pid", "--fork",
  "--kill-child", "--propagation", "private", "--mount-proc", "--"];
export type WriterContainment =
  | { kind: "pid_namespace"; launcher: PinnedCommand }
  | { kind: "cgroup_v2"; launcher: PinnedCommand; root: string; guard?: PinnedCommand }
  | MacWriterContainment;

export function checkWriterPins(policy: WriterContainment): void {
  if (policy.kind === "macos_exclusive") {
    checkPins(policy.ps);
    checkPins(policy.lsof);
  } else {
    checkPins(policy.launcher);
    if (policy.kind === "cgroup_v2" && policy.guard) checkPins(policy.guard);
  }
}

interface WriterScope {
  hostGit?: boolean;
  scratch?: string;
}

function createWriterCgroup(root: string): string {
  invariant(statfsSync(root).type === 0x63677270, "writer cgroup root is not on cgroup v2");
  const group = join(root, "future-swarm-" + randomUUID());
  mkdirSync(group, { mode: 0o700 });
  return group;
}

async function closeWriterCgroup(group: string): Promise<void> {
  try {
    writeFileSync(join(group, "cgroup.kill"), "1");
    const deadline = performance.now() + 2000;
    while (!/^populated 0$/m.test(readFileSync(join(group, "cgroup.events"), "utf8"))) {
      if (performance.now() >= deadline) throw new Error("cgroup remained populated");
      await delay(10);
    }
    rmdirSync(group);
  } catch {
    throw new WriterClosureError("CLOSURE_WRITER_CGROUP_NOT_DRAINED");
  }
}

/** Local process lifetime containment for trusted commands. */
export async function runProcess(command: PinnedCommand, cwd: string, args: string[], signal: AbortSignal,
  timeoutMs: number, maxBytes: number, input?: string, containment?: WriterContainment,
  scope?: WriterScope): Promise<ProcessResult> {
  const invoke = () => runContainedProcess(command, cwd, args, signal, timeoutMs, maxBytes, input, containment, scope);
  return containment?.kind === "macos_exclusive" ? serialMacWriter(invoke) : invoke();
}

async function runContainedProcess(command: PinnedCommand, cwd: string, args: string[], signal: AbortSignal,
  timeoutMs: number, maxBytes: number, input?: string, containment?: WriterContainment,
  scope?: WriterScope): Promise<ProcessResult> {
  checkPins(command); signal.throwIfAborted();
  if (containment) checkWriterPins(containment);
  if (containment?.kind === "macos_exclusive") assertMacAccountIdle(containment);
  const needsGuard = containment?.kind === "cgroup_v2" && !scope?.hostGit;
  if (needsGuard && !containment.guard) throw new WriterClosureError("CLOSURE_WRITER_POLICY_REQUIRES_FRESH_CAPABILITY_PROBE");
  if (process.platform === "win32") throw new Error("Local worktree backend currently requires POSIX process groups");
  const home = mkdtempSync(join(tmpdir(), "future-swarm-home-"));
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: home, TMP: home, TEMP: home,
    GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  for (const name of command.envAllow ?? []) if (process.env[name] !== undefined) env[name] = process.env[name]!;
  let group: string | undefined;
  let closure: Promise<void> | undefined;
  const drain = () => {
    if (!group) return;
    if (!closure) {
      closure = closeWriterCgroup(group);
      void closure.catch(() => {});
    }
    return closure;
  };
  try {
    if (containment?.kind === "cgroup_v2") group = createWriterCgroup(containment.root);
    return await new Promise<ProcessResult>((resolve, reject) => {
    const target = [...(needsGuard ? [...containment.guard!.argv, group!, home, scope?.scratch ?? ""] : []), ...command.argv, ...args];
    const argv = containment?.kind === "pid_namespace" ? [...containment.launcher.argv, ...target] :
      containment?.kind === "cgroup_v2" ? [...containment.launcher.argv, "-c",
        'printf "%s\\n" "$$" > "$1/cgroup.procs" || exit 125; shift; exec "$@"', "swarm-cgroup", group!, ...target] :
      target;
    // unshare waits for namespace PID 1 and asks the kernel to kill that child
    // if the outer launcher dies. When PID 1 exits its descendants are drained,
    // including processes that changed their session or process group.
    const child = spawn(argv[0], argv.slice(1), { cwd, env, shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    let error: Error | null = null; let size = 0; const out: Buffer[] = []; const err: Buffer[] = [];
    const kill = () => { if (child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } };
    const abort = () => { error = new Error("process cancelled"); kill(); };
    const timer = setTimeout(() => { error = new Error("process deadline exceeded"); kill(); }, timeoutMs);
    const collect = (buf: Buffer, list: Buffer[]) => {
      size += buf.length;
      if (size > maxBytes) { error = new Error("process output exceeded budget"); kill(); }
      else list.push(Buffer.from(buf));
    };
    child.stdout.on("data", b => collect(b, out)); child.stderr.on("data", b => collect(b, err));
    signal.addEventListener("abort", abort, { once: true }); if (signal.aborted) abort();
    child.on("error", e => { error = e; });
    child.stdin.on("error", e => { if ((e as NodeJS.ErrnoException).code !== "EPIPE") { error = e; kill(); } });
    child.on("exit", () => {
      if (containment?.kind !== "macos_exclusive" || !child.pid) {
        drain();
        return;
      }
      closure = drainMacWriters(containment, child.pid);
      void closure.catch(failure => {
        // A detached writer can hold an inherited pipe open after its leader
        // exits. Reject even when Node has not delivered the close event.
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
        reject(failure);
      });
    });
    child.on("close", code => {
      clearTimeout(timer); signal.removeEventListener("abort", abort);
      if (error) return reject(error);
      try { invariant(Number.isInteger(code), "process exited without status");
        const stderr = Buffer.concat(err).toString("utf8");
        invariant(containment?.kind !== "pid_namespace" || code === 0 || !stderr.startsWith("unshare:"), "writer namespace failed to start");
        invariant(containment?.kind !== "cgroup_v2" || code !== 125, "writer could not enter the delegated cgroup");
        if (needsGuard && code === 126 && stderr.startsWith("CLOSURE_WRITER_POLICY_UNPROVEN:"))
          throw new WriterClosureError(stderr.slice(0, 300).trim());
        resolve({ code: code!, stdout: Buffer.concat(out).toString("utf8"), stderr });
      } catch (e) { reject(e); }
    });
    child.stdin.end(input);
    });
  } finally {
    try { await (closure ?? drain()); }
    finally { rmSync(home, { recursive: true, force: true }); }
  }
}
