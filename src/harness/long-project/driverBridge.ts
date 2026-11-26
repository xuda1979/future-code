/**
 * Driver bridge: classify one admitted tool result into a DriftGuard
 * observation. Pure and testable so the in-turn wiring stays a few lines and
 * the classification rules are unit-tested without a live model.
 */
import { digest, invariant } from "../foundry/kernel.ts";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Task } from "../foundry/types.ts";
import type { ToolKind, ToolObservation } from "./driftGuard.ts";
import { expandClosure } from "./importClosure.ts";

const MUTATE = new Set(["write_file", "edit_file", "delete_file"]);
const VERIFY = new Set(["run_check", "run_probe"]);
const READ = new Set(["read_file", "search_files", "list_files"]);
const SUBMIT = new Set(["run_job"]);

export function classifyTool(name: string): ToolKind {
  if (MUTATE.has(name)) return "mutate";
  if (VERIFY.has(name)) return "verify";
  if (READ.has(name)) return "read";
  if (SUBMIT.has(name)) return "job_submit";
  return "other";
}

function pathInScope(path: string | undefined, scopes: readonly string[]): boolean {
  if (!path) return false;
  return scopes.some(scope => path === scope || path.startsWith(`${scope}/`));
}

/** Build the drift observation for one tool group. `failureSignature` is the
 *  error text (or non-zero check detail); the stack cone is approximated by
 *  the workspace patch digest, so any source change counts as a new failure. */
export function observationForTool(input: {
  call: { name: string; arguments: Record<string, unknown> };
  result: unknown;
  activeMs: number;
  patchHash: string | null;
  scopes: readonly string[];
}): ToolObservation {
  const kind = classifyTool(input.call.name);
  const args = input.call.arguments as { path?: string; name?: string; pattern?: string };
  const result = input.result as { error?: unknown; code?: unknown; status?: unknown; detail?: unknown } | null;
  const observation: ToolObservation = { kind, activeMs: Math.max(0, input.activeMs) };

  if (kind === "mutate" && input.patchHash) observation.patchHash = input.patchHash;

  if (kind === "read") {
    const key = args.path ?? args.pattern ?? args.name;
    if (typeof key === "string" && key.length > 0) {
      observation.spanKey = digest({ tool: input.call.name, key: key.slice(0, 256) }).slice(0, 16);
      observation.evidenceRelevant = pathInScope(args.path, input.scopes) || input.call.name !== "read_file";
    }
  }
  if (kind === "verify") {
    observation.evidenceRelevant = true;
    const code = typeof result?.code === "number" ? result.code : undefined;
    observation.checkPassed = result?.error === undefined && (code === undefined || code === 0);
    const signature = typeof result?.error === "string" ? result.error
      : typeof result?.detail === "string" ? result.detail
      : observation.checkPassed ? undefined : `${input.call.name}:${args.name ?? "check"} failed`;
    if (signature) observation.failureSignature = signature;
    if (input.patchHash) observation.coneDigests = { "*": input.patchHash };
  }
  if (kind === "job_submit") {
    observation.evidenceRelevant = true;
  }
  return observation;
}

/** Bounded repo index (source/test files only) for reverse-import detection. */
export function indexProjectFiles(root: string, maxFiles = 4_000): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    if (out.length >= maxFiles) return;
    let names: string[];
    try { names = readdirSync(join(root, dir)); } catch { return; }
    for (const name of names.sort()) {
      if (out.length >= maxFiles) return;
      if (name === ".git" || name === ".future-code" || name === "node_modules" || name === "vendor") continue;
      const rel = prefix ? `${prefix}/${name}` : name;
      let stat;
      try { stat = statSync(join(root, dir, name)); } catch { continue; }
      if (stat.isDirectory()) { walk(join(dir, name), rel); continue; }
      if (/\.(?:tsx?|jsx?|mjs|cjs)$/.test(name)) out.push(rel);
    }
  };
  walk("", "");
  return out;
}

/**
 * Widen a spawned child's scopes with a deterministic 1-hop import closure.
 * Only write scopes are widened, only within the parent's write authority, and
 * the widened sets are recorded so the audit sees exactly what was granted.
 * A closure that overflows the cap is a structured refusal, never a silent
 * truncation: the child must submit a narrower plan.
 */
export function widenSpawnScopes(input: {
  projectRoot: string;
  parent: Task;
  child: Pick<Task, "id" | "writeScope" | "readScope">;
  protectedPaths: readonly string[];
  index?: readonly string[];
}): { writeScope: string[]; readScope: string[]; added: string[]; refused?: string } {
  invariant(input.child.writeScope.length > 0, "spawned child has no write scope");
  const index = input.index ? [...input.index] : indexProjectFiles(input.projectRoot);
  const readFile = (p: string): string | null => {
    try { return readFileSync(join(input.projectRoot, p), "utf8"); } catch { return null; }
  };
  const parentAuthority = new Set([...input.parent.writeScope, ...(input.parent.readScope ?? [])]);
  const within = (p: string): boolean =>
    parentAuthority.has(p) || [...parentAuthority].some(scope => p.startsWith(`${scope}/`));

  const closures = input.child.writeScope.map(seed => expandClosure({
    seeds: [seed], kind: "direct", knownFiles: index, readFile,
    protectedPaths: [...input.protectedPaths],
  }));
  const overflowing = closures.find(c => !c.fits);
  if (overflowing) return { writeScope: [...input.child.writeScope], readScope: [...(input.child.readScope ?? [])],
    added: [], refused: overflowing.reason };
  const added = [...new Set(closures.flatMap(c => c.expanded))].filter(p => within(p));
  const writeScope = [...new Set([...input.child.writeScope, ...added])].sort();
  const readScope = [...new Set([...(input.child.readScope ?? []), ...added])].sort();
  return { writeScope, readScope, added };
}
