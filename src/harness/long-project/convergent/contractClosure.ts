/**
 * contract_closure — Layer 1 hard kernel floor.
 *
 * Gap: without a machine-executed boolean Definition-of-Done, a worker that
 * passes its declared checks keeps burning turns "cleaning up", and a worker
 * that wanders into documentation, dashboards or an unrelated refactor keeps
 * spending a full lease on it. Role separation alone does not fix this: it only
 * turns solo yak-shaving into well-organized team yak-shaving.
 *
 * This module is the substrate for four boundaries, all pure and zero-LLM:
 *
 *   1. hard goal      — a host-executed boolean predicate id. The instant it
 *                       passes in clean verification, the lease stops. No
 *                       post-pass edits, no "one more cleanup".
 *   2. scope exclusion — structural blacklist of globs / tool classes / task
 *                       kinds, checked alongside writeScope before every call.
 *   3. deferred sink  — non-blocking improvements are *filed* (≤3 witnesses),
 *                       not executed; the Steward routes them to Tier-2.
 *   4. budget/depth   — the four-dimensional cap lives in lease.ts; this module
 *                       owns the closure-specific parts and the terminal state.
 *
 * The model never owns any of these limits: every predicate is a pure function
 * of host facts (a check verdict, a path, a tool name). No clocks, no tokens.
 */
import { invariant } from "../../foundry/kernel.ts";
import type { TaskClosure, WorkerReceiptV2 } from "../../foundry/types.ts";

export const CLOSURE_SCHEMA = 1;
export const MAX_DEFERRED_OPTIMIZATIONS = 3;

/** Stable low-cardinality classification of a tool call for exclusion checks.
 *  Exclusions may name a concrete tool ("write_file") or a coarse class. */
export type CallClass =
  | "mutate"       // write_file, edit_file, delete_file
  | "verify"       // run_check, run_probe
  | "read"         // read_file, search_files, list_files, recall, *_findings
  | "job_submit"   // run_job
  | "spawn"        // spawn_tasks
  | "control"      // save_progress, propose_claim, publish_finding, ...
  | "other";

export function callClass(tool: string): CallClass {
  switch (tool) {
    case "write_file":
    case "edit_file":
    case "delete_file":
      return "mutate";
    case "run_check":
    case "run_probe":
      return "verify";
    case "read_file":
    case "search_files":
    case "list_files":
    case "recall":
    case "read_findings":
    case "read_knowledge":
    case "read_operations":
    case "read_claims":
    case "read_job_artifact":
      return "read";
    case "run_job":
      return "job_submit";
    case "spawn_tasks":
      return "spawn";
    case "save_progress":
    case "propose_claim":
    case "propose_conflict":
    case "publish_finding":
    case "record_experience":
    case "invoke_capability":
      return "control";
    default:
      return "other";
  }
}

/** Match a repo-relative path against one exclusion pattern.
 *  Supported forms (deliberately small and auditable):
 *    - exact path or directory prefix        ("docs", "docs/**")
 *    - trailing glob prefix                  ("dashboard/**")
 *    - single leading-`*` suffix match       ("*.lock")
 *  Exclusions are matched case-sensitively on normalised forward-slash paths. */
export function exclusionMatches(path: string, pattern: string): boolean {
  if (typeof path !== "string" || typeof pattern !== "string") return false;
  const p = path.replace(/\\/g, "/").replace(/^\.\//, "");
  const raw = pattern.trim();
  if (!raw) return false;
  // Glob directory prefix: "docs/**" or "docs/*"
  if (raw.endsWith("/**")) {
    const base = raw.slice(0, -3);
    return p === base || p.startsWith(`${base}/`);
  }
  if (raw.endsWith("/*")) {
    const base = raw.slice(0, -2);
    return p === base || p.startsWith(`${base}/`);
  }
  if (raw.startsWith("*.")) {
    return p.endsWith(raw.slice(1)); // "*" + ".ext"
  }
  if (raw.endsWith("/*.ts")) {
    const base = raw.slice(0, -4);
    const leaf = p.slice(p.lastIndexOf("/") + 1);
    return p.startsWith(`${base}/`) && /\.tsx?$/.test(leaf);
  }
  // Exact file or directory prefix (a directory name excludes its subtree).
  return p === raw || p.startsWith(`${raw}/`);
}

/** Does a path fall under any exclusion? */
export function pathExcluded(path: string | undefined, exclusions: readonly string[]): string | null {
  if (!path) return null;
  for (const pattern of exclusions) if (exclusionMatches(path, pattern)) return pattern;
  return null;
}

/** Classify a single exclusion entry into its vocabulary, so an exclusion list
 *  can legitimately contain globs, tool names and coarse classes side by side. */
export type ExclusionKind = "path" | "tool" | "class" | "task_kind";

const TASK_KINDS = new Set(["refactor_only", "docs_only", "dashboard_only", "format_only", "lint_only"]);
const CLASSES = new Set<CallClass>(["mutate", "verify", "read", "job_submit", "spawn", "control", "other"]);

export function classifyExclusion(entry: string): ExclusionKind {
  const e = entry.trim();
  if (TASK_KINDS.has(e)) return "task_kind";
  if (CLASSES.has(e as CallClass)) return "class";
  if (/^[a-z_]+$/.test(e) && e.includes("_") && !e.includes("/") && !e.includes("*")) return "tool";
  return "path";
}

export interface ExclusionVerdict {
  blocked: boolean;
  /** Why it was blocked, for the journal and the worker notice. */
  reason: string;
  kind?: ExclusionKind;
  matched?: string;
}

/** The pre-call exclusion gate. Pure: a function of tool name, its args and the
 *  exclusion list. Returns a structured verdict; the caller aborts the call. */
export function checkExclusions(input: {
  tool: string;
  args: Record<string, unknown>;
  exclusions: readonly string[];
}): ExclusionVerdict {
  const cls = callClass(input.tool);
  for (const entry of input.exclusions) {
    const kind = classifyExclusion(entry);
    if (kind === "tool" && entry.trim() === input.tool) {
      return { blocked: true, kind, matched: entry, reason: `tool ${input.tool} is excluded` };
    }
    if (kind === "class" && entry.trim() === cls) {
      return { blocked: true, kind, matched: entry, reason: `tool class ${cls} is excluded` };
    }
    if (kind === "path") {
      const path = typeof input.args.path === "string" ? input.args.path : undefined;
      const hit = pathExcluded(path, [entry]);
      if (hit) return { blocked: true, kind, matched: hit, reason: `path ${path} is excluded by ${hit}` };
    }
    // task_kind entries are enforced at mission admission, not per-call; they
    // are recorded but never block an individual tool call here.
  }
  return { blocked: false, reason: "no exclusion matched" };
}

/** The hard-goal predicate: a clean-passing check whose id equals the declared
 *  predicate. `clean` means the verifier reported PASS with no FAIL/UNKNOWN in
 *  the same verification round; a PASS alongside a FAIL is not closure. */
export interface CheckOutcome {
  id: string;
  verdict: "PASS" | "FAIL" | "UNKNOWN" | "INVALID";
}

export function hardGoalSatisfied(input: {
  hardGoalPredicateId: string | undefined;
  checks: readonly CheckOutcome[];
}): boolean {
  const id = input.hardGoalPredicateId;
  if (!id) return false;
  const predicate = input.checks.find(c => c.id === id);
  if (!predicate || predicate.verdict !== "PASS") return false;
  // Closure requires no lingering failure in the *same* round.
  return !input.checks.some(c => c.verdict === "FAIL" || c.verdict === "UNKNOWN");
}

export interface ClosureLimits {
  maxDeferredOptimizations: number;
}

export function closureLimits(closure: TaskClosure | undefined): ClosureLimits {
  const raw = closure?.maxDeferredOptimizations ?? MAX_DEFERRED_OPTIMIZATIONS;
  invariant(Number.isSafeInteger(raw) && raw >= 0 && raw <= MAX_DEFERRED_OPTIMIZATIONS,
    "deferred-optimization cap must be within the kernel maximum");
  return { maxDeferredOptimizations: raw };
}

/** Validate a receipt's deferred-optimization list against the kernel cap and
 *  normalise it into the Tier-2 backlog shape. Overflow is refused, not
 *  truncated: a worker cannot smuggle a 4th improvement through. */
export function validateDeferredOptimizations(
  items: readonly { summary: string; path: string; witnessHash?: string }[],
  limits: ClosureLimits,
): Array<{ summary: string; path: string; witnessHash?: string }> {
  invariant(Array.isArray(items), "deferred optimizations must be an array");
  invariant(items.length <= limits.maxDeferredOptimizations,
    `at most ${limits.maxDeferredOptimizations} deferred optimizations per receipt`);
  return items.map(item => {
    invariant(typeof item.summary === "string" && item.summary.length > 0 && item.summary.length <= 512,
      "deferred optimization needs a bounded summary");
    invariant(typeof item.path === "string" && item.path.length > 0 && item.path.length <= 512,
      "deferred optimization needs a path");
    return { summary: item.summary, path: item.path, ...(item.witnessHash ? { witnessHash: item.witnessHash } : {}) };
  });
}

/** Terminal classification of a worker receipt. PASS is only legal once the
 *  hard goal is satisfied; a PASS with an unmet hard goal is downgraded so the
 *  lease cannot close early. */
export function finalizeReceipt(
  receipt: WorkerReceiptV2,
  hardGoalMet: boolean,
  limits: ClosureLimits,
): WorkerReceiptV2 {
  const deferredOptimizations = validateDeferredOptimizations(receipt.deferredOptimizations, limits);
  let outcome = receipt.outcome;
  if (outcome === "PASS" && !hardGoalMet) outcome = "PARTIAL_RETIRED";
  return { ...receipt, outcome, deferredOptimizations };
}

/** Short, bounded notice injected after a blocked call so the worker learns the
 *  boundary without a planner round-trip. */
export function exclusionNotice(verdict: ExclusionVerdict): string {
  invariant(verdict.blocked, "no exclusion notice for an admitted call");
  return `EXCLUDED: ${verdict.reason}. This category is out of scope for the current mission; ` +
    `file it as a deferred optimization instead of executing it.`;
}
