import { posix } from "node:path";
import { digest } from "../kernel.ts";

export interface CheckTrace {
  schema: 1;
  coverage: "COMPLETE" | "INCOMPLETE";
  reason: string[];
  files: string[];
  misses: string[];
  lookupRoots: string[];
}
export interface TraceTriage {
  disposition: "candidate_dependency" | "suspected_flake" | "incomplete" | "unresolved";
  paths: string[];
  identity: string;
}
export const traceArgs = ["-f", "-qq", "-yy", "-s", "4096", "-e",
  "trace=%file,getdents64,clone,clone3,fork,vfork,exit,exit_group,fchdir,io_uring_setup,io_uring_enter,io_uring_register,unshare,setns,chroot,mount,recvmsg,recvmmsg"];
export const traceBudget = 4 * 1024 * 1024;
const hasPath = new Set(["open", "openat", "openat2", "access", "faccessat", "faccessat2", "stat", "stat64",
  "lstat", "lstat64", "newfstatat", "fstatat64", "statx", "statfs", "statfs64", "readlink", "readlinkat", "execve", "execveat"]);
const lifecycle = new Set(["clone", "clone3", "fork", "vfork", "exit", "exit_group", "getcwd"]);
const quoted = /"(?:[^"\\]|\\.)*"/;

export function incompleteTrace(reason: string): CheckTrace {
  return { schema: 1, coverage: "INCOMPLETE", reason: [reason], files: [], misses: [], lookupRoots: [] };
}

/** A strict parser for an isolated Linux strace process tree. Unsupported
 * operations and unresolved relative paths with changed cwd reduce coverage. */
export function parseCheckTrace(text: string, worktree: string): CheckTrace {
  const files = new Set<string>(), misses = new Set<string>(), lookup = new Set<string>();
  const reasons = new Set<string>(), pids = new Set<string>(), children = new Set<string>();
  const suspended = new Map<string, string>();
  let executed = false;
  let exited = false;

  const scoped = (value: string, cwd = worktree): string | null => {
    const path = posix.isAbsolute(value) ? posix.normalize(value) : posix.resolve(cwd, value);
    if (path === worktree) return ".";
    return path.startsWith(worktree + "/") ? path.slice(worktree.length + 1) : null;
  };
  for (const line of text.trimEnd().split("\n")) {
    const prefix = /^(\d+)\s+(.+)$/.exec(line);
    if (!prefix) { reasons.add("unframed trace record"); continue; }
    const pid = prefix[1];
    let call = prefix[2];
    pids.add(pid);
    if (call.endsWith(" <unfinished ...>")) {
      if (suspended.has(pid)) reasons.add("lost syscall continuation");
      suspended.set(pid, call.slice(0, -" <unfinished ...>".length));
      continue;
    }
    if (call.startsWith("<... ")) {
      const continuation = /^<\.\.\. \w+ resumed>(.*)$/.exec(call);
      const start = suspended.get(pid);
      suspended.delete(pid);
      if (!continuation || !start) { reasons.add("lost syscall continuation"); continue; }
      call = start + continuation[1];
    }
    if (/^--- SIG/.test(call)) continue;
    const entry = /^(\w+)\((.*)\)\s+=\s+(.+)$/.exec(call);
    if (!entry) { reasons.add("unparsed syscall record"); continue; }
    const [, name, args, outcome] = entry;
    const code = /^(-?\d+)\b/.exec(outcome)?.[1];
    if (name === "chdir" || name === "fchdir") {
      if (code === "0") reasons.add("changed working directory");
      continue;
    }
    if (lifecycle.has(name)) {
      if (["clone", "clone3", "fork", "vfork"].includes(name) && code && Number(code) > 0) children.add(code);
      if (name === "exit" || name === "exit_group") exited = true;
      continue;
    }
    if (name === "getdents64") {
      const dir = /^[0-9]+<([^>]+)>/.exec(args)?.[1];
      if (!dir || !posix.isAbsolute(dir)) { reasons.add("unresolved directory descriptor"); continue; }
      const path = scoped(dir);
      if (path) lookup.add(path);
      continue;
    }
    if (!hasPath.has(name)) { reasons.add("unsupported file syscall: " + name); continue; }
    const raw = quoted.exec(args);
    if (!raw || args.slice(raw.index + raw[0].length).startsWith("...")) {
      reasons.add("missing or clipped path"); continue;
    }
    let value: string;
    try { value = JSON.parse(raw[0]); }
    catch { reasons.add("unresolved path encoding"); continue; }
    const dir = /^[0-9]+<([^>]+)>,\s*$/.exec(args.slice(0, raw.index))?.[1];
    if (!posix.isAbsolute(value) && raw.index && !args.startsWith("AT_FDCWD") && !dir) {
      reasons.add("unresolved relative descriptor"); continue;
    }
    if ((name === "execve" || name === "execveat") && code === "0") executed = true;
    const path = scoped(value || dir || ".", dir && posix.isAbsolute(dir) ? dir : worktree);
    if (code && Number(code) >= 0) {
      if (path) files.add(path);
      const resolved = /^\d+<(\/[^>]+)>/.exec(outcome)?.[1];
      const target = resolved && scoped(resolved);
      if (target) files.add(target);
      continue;
    }
    if (!path) continue;
    if (code === "-1" && /\b(ENOENT|ENOTDIR)\b/.test(outcome)) {
      misses.add(path);
    } else if (code !== "-1" || !/\b(EACCES|EPERM)\b/.test(outcome)) reasons.add("unresolved path probe outcome");
  }
  if (!executed || !exited || suspended.size || [...children].some(pid => !pids.has(pid))) reasons.add("incomplete traced process tree");
  return { schema: 1, coverage: reasons.size ? "INCOMPLETE" : "COMPLETE", reason: [...reasons].sort(),
    files: [...files].sort(), misses: [...misses].sort(), lookupRoots: [...lookup].sort() };
}

export function classifyTrace(base: CheckTrace, candidate: CheckTrace, changes: string[], binding: unknown): TraceTriage {
  const explicit = new Set([...base.files, ...candidate.files, ...base.misses, ...candidate.misses]);
  const roots = [...base.lookupRoots, ...candidate.lookupRoots];
  const paths = [...new Set(changes)].filter(path => explicit.has(path) ||
    roots.some(root => root === "." || path === root || path.startsWith(root + "/"))).sort();
  const disposition = paths.length ? "candidate_dependency" :
    base.coverage !== "COMPLETE" || candidate.coverage !== "COMPLETE" ? "incomplete" : "suspected_flake";
  return { disposition, paths, identity: digest({ base, candidate, changes: [...changes].sort(), binding }) };
}
