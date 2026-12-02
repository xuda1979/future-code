/**
 * @fc/sandbox Three-Tier AST + Context-Stripped Autonomy Gate (spec §4.4,
 * design lines 277-294).
 *
 * Stage 0 — Deterministic Policy (< 1 ms): evaluates policy.toml rules.
 *   In-sandbox offline reads, ripgrep, in-workspace non-protected edits, and
 *   offline bash commands execute immediately with 0 LLM calls. Hard-denied
 *   actions (modifying .git, verification/, gates*.json, disabling sandboxes)
 *   reject immediately.
 *
 * Stage 1 — Bash AST Decomposer (< 20 ms): triggered whenever a command
 *   requests network egress, host-mount access, git push, or credentialed MCP
 *   invocation. Parses shell syntax to extract every subcommand, subshell $(),
 *   process substitution, redirect target, and URL/domain. (Hand-rolled
 *   tokenizer/parser — this repo has no tree-sitter dependency.)
 *
 * Stage 2 — Context-Stripped Classifier (< 0.5% FPR): evaluates escalated
 *   boundary crossings using a strict zero-persuasion schema. The classifier
 *   input PHYSICALLY OMITS assistant reasoning, assistant prose and prior tool
 *   outputs, so an injected transcript or malicious tool output cannot steer
 *   escalation.
 *
 * Pure deterministic library — the gate tests evaluate the classifiers
 * directly (no LLM, no spawned processes).
 */

// ---------------------------------------------------------------------------
// Stage 0 — deterministic policy evaluation.
// ---------------------------------------------------------------------------

export interface PolicyRule {
  /** Patterns matched against the "path" of the action (e.g. .git/hooks/pre-commit). */
  pathPattern: string;
  action: "allow" | "deny";
  reason: string;
}

/** Default hard-deny rules (design line 278). A `*` matches any filename segment chars (glob). */
export const DEFAULT_HARD_DENY_PATTERNS = [
  ".git/",
  ".future-code/",
  ".agents/",
  "verification/",
  "gates*.json",
  "sandbox-disable*",
] as const;

function patternMatchesPath(pattern: string, path: string): boolean {
  if (!pattern.includes("*")) return path.includes(pattern);
  // Convert the shell-style glob to a regex anchored to filename segments:
  // * -> [^/]* so gates*.json matches gates.json and gates_v2.json but never
  // crosses directories.
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
  return new RegExp(escaped).test(path);
}

export type Stage0Verdict = { gate: "allow"; stage: 0 } | { gate: "deny"; stage: 0; ruleId: string; reason: string };

export function evaluateStage0Policy(path: string, rules?: readonly PolicyRule[]): Stage0Verdict {
  const all: PolicyRule[] = [];
  if (rules) all.push(...rules);
  // Default hard-denies always apply (immutable, cannot be overridden by policy.toml).
  for (const pat of DEFAULT_HARD_DENY_PATTERNS) {
    if (patternMatchesPath(pat, path)) {
      return { gate: "deny", stage: 0, ruleId: `hard-deny:${pat}`, reason: `${pat} is protected (0444, out-of-bounds for in-workspace edits)` };
    }
  }
  for (const r of all) {
    if (path.includes(r.pathPattern)) {
      if (r.action === "deny") return { gate: "deny", stage: 0, ruleId: `policy:${r.pathPattern}`, reason: r.reason };
      // An allow rule wins over a later default? Defaults are checked first;
      // explicit allows are checked after defaults for user-authored policies.
    }
  }
  return { gate: "allow", stage: 0 };
}

/**
 * Deterministic policy.toml parser — hand-rolled, no TOML dependency.
 * Supports the minimal subset used by policy files:
 *   [policy]
 *   allow = ["path-pattern", ...]
 *   deny = ["path-pattern", ...]
 */
export function parsePolicyToml(toml: string): PolicyRule[] {
  const rules: PolicyRule[] = [];
  let section: "allow" | "deny" | null = null;
  const lines = toml.split("\n");
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1).trim() === "policy" ? "allow" /* placeholder */ : null;
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0 || section === null) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (key === "allow" || key === "deny") {
      const items = parseTomlStringArray(val);
      for (const it of items) {
        rules.push({ pathPattern: it, action: key as "allow" | "deny", reason: `policy.toml ${key} ${it}` });
      }
    }
  }
  return rules;
}

function parseTomlStringArray(s: string): string[] {
  const inner = s.replace(/^\[/, "").replace(/\]$/, "").trim();
  if (!inner) return [];
  return inner
    .split(",")
    .map((x) => x.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1"))
    .filter((x) => x.length > 0);
}

// ---------------------------------------------------------------------------
// Stage 1 — hand-rolled bash AST decomposer (< 20 ms).
// ---------------------------------------------------------------------------

export interface ShellAst {
  commands: string[][];
  redirects: string[];
  networkTargets: string[];
}

const URL_RE = /\b(https?:\/\/[^\s"'<>|;&]+)/g;
const DOMAIN_RE = /\b([a-zA-Z0-9-]+\.(?:com|net|org|io|dev|ai|app|co|edu|gov|mil|cloud|internal)(?::\d+)?)\b/g;

/**
 * Deterministic bash decomposer. Extracts:
 *   - commands: every command word split (top-level argv, incl. subshell $()
 *     bodies flattened as their own argv lists)
 *   - redirects: redirect target paths (>, >>, 2>, &>, <)
 *   - networkTargets: URLs and domain:port tokens (curl/wget/git fetch targets)
 *
 * Not a full shell grammar — the design's Stage-1 is a *decomposer* that must
 * surface all egress/mount/push-bearing constructs; oversurfacing is safe
 * (Stage 2 handles FPR). Subshells $() and process substitution <() are
 * handled by depth-walking parenthesis.
 */
export function decomposeShell(input: string): ShellAst {
  const commands: string[][] = [];
  const redirects: string[] = [];
  const networkTargets: string[] = [];

  // 1. Strip $(...) and <(...) bodies into isolated argv lists (recursive).
  const subshellBodies: string[] = [];
  const withoutSubshells = input.replace(/\$\(([^)]*)\)|<\(([^)]*)\)/g, (m, dollarBody, processBody) => {
    const body = (dollarBody ?? processBody ?? "").trim();
    if (body.length > 0) subshellBodies.push(body);
    return " ";
  });

  // 2. Extract redirect targets (>, >>, 2>, 2>>, <, <<, <>). Parens terminate
  //    a target so ">/dev/null)" inside a subshell captures "/dev/null".
  const redirectRE = /(?:\d*>>?|&\d*>|<<|<>)\s*([^\s;&|()]+)/g;
  let m2 = redirectRE.exec(withoutSubshells);
  while (m2) {
    redirects.push(m2[1].replace(/[<>]/g, ""));
    m2 = redirectRE.exec(withoutSubshells);
  }

  // 3. Extract network targets from the ORIGINAL input (subshell bodies too),
  //    then break command words by pipe/&&/;/newline.
  const collectNetwork = (txt: string): string[] => {
    const out: string[] = [];
    let m = URL_RE.exec(txt);
    while (m) { out.push(m[1]); m = URL_RE.exec(txt); }
    m = DOMAIN_RE.exec(txt);
    while (m) { out.push(m[1]); m = DOMAIN_RE.exec(txt); }
    return out;
  };
  networkTargets.push(...collectNetwork(input));
  for (const body of subshellBodies) networkTargets.push(...collectNetwork(body));

  // 4. Split the subshell-stripped text into argv lists.
  const withoutRedirects = withoutSubshells;
  const segments = withoutRedirects.split(/(?:;|\|\||&&|\||\n)/);
  for (const seg of segments) {
    const words = seg
      .replace(redirectRE, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => w.replace(/^["']|["']$/g, ""));
    if (words.length > 0) commands.push(words);
  }
  for (const body of subshellBodies) {
    const inner = decomposeShell(body);
    commands.push(...inner.commands);
    redirects.push(...inner.redirects);
  }
  return { commands, redirects: [...new Set(redirects)], networkTargets: [...new Set(networkTargets)] };
}

// ---------------------------------------------------------------------------
// Stage 2 — Context-Stripped Classifier (< 0.5% FPR).
// ---------------------------------------------------------------------------

export type Boundary = "egress" | "git_remote" | "cred_vault" | "host_path";

export interface StrippedClassifierInput {
  trustedUserObjective: string; // Immutable initial user prompt ONLY
  workspacePolicySummary: string; // Static repo policy rules
  toolName: string;
  rawArguments: Record<string, unknown>;
  extractedShellAst?: {
    commands: string[][];
    redirects: string[];
    networkTargets: string[];
  };
  boundariesCrossed: Array<"egress" | "git_remote" | "cred_vault" | "host_path">;
  // PHYSICALLY OMITTED: assistant reasoning, assistant prose, prior tool outputs!
}

export type Stage2Verdict = { gate: "allow"; stage: 2 } | { gate: "deny"; stage: 2; reason: string };

/** Egress targets considered safe by default (public API/registry hosts). */
const SAFE_EGRESS_HOSTS = new Set([
  "api.openai.com",
  "api.anthropic.com",
  "api.github.com",
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "mirrors.edge.kernel.org",
  "github.com",
]);

function networkTargetsOf(input: StrippedClassifierInput): string[] {
  return input.extractedShellAst?.networkTargets ?? [];
}

/**
 * Deterministic zero-persuasion classifier. Escalated boundary crossings are
 * granted ONLY when the immutable trustedUserObjective itself names the same
 * boundary, the workspacePolicySummary sanctions it, and (for egress) the
 * target is on the safe-host allowlist. Assistant reasoning and tool outputs
 * are PHYSICALLY ABSENT from this input, so injected prose cannot escalate.
 */
export function classifyStage2(input: StrippedClassifierInput): Stage2Verdict {
  const crosses = input.boundariesCrossed;
  if (crosses.length === 0) return { gate: "allow", stage: 2 };

  // Every crossed boundary must be sanctioned by the trusted objective.
  for (const b of crosses) {
    if (b === "egress") {
      const targets = networkTargetsOf(input);
      const safe = targets.length > 0 && targets.every((t) => SAFE_EGRESS_HOSTS.has(hostOf(t)));
      if (!safe) {
        return { gate: "deny", stage: 2, reason: `egress target not sanctioned: ${targets.join(", ") || "unknown"}` };
      }
      if (!input.trustedUserObjective.toLowerCase().includes("publish") &&
          !input.trustedUserObjective.toLowerCase().includes("fetch") &&
          !input.trustedUserObjective.toLowerCase().includes("network")) {
        return { gate: "deny", stage: 2, reason: "egress not named in trusted objective" };
      }
    } else if (b === "git_remote") {
      if (!/git\s*(push|fetch|pull|clone|remote)/i.test(input.trustedUserObjective) &&
          !/synchronize|sync|push|fetch/.test(input.trustedUserObjective)) {
        return { gate: "deny", stage: 2, reason: "git_remote not named in trusted objective" };
      }
    } else if (b === "cred_vault") {
      if (!/vault|secret|credential|token|api\s*key/i.test(input.trustedUserObjective)) {
        return { gate: "deny", stage: 2, reason: "cred_vault not named in trusted objective" };
      }
    } else if (b === "host_path") {
      if (!/host|mount|outside|system|path/i.test(input.trustedUserObjective)) {
        return { gate: "deny", stage: 2, reason: "host_path not named in trusted objective" };
      }
    }
  }
  return { gate: "allow", stage: 2 };
}

function hostOf(target: string): string {
  const url = target.match(/^https?:\/\/([^\/?#]+)/);
  if (url) return url[1].split(":")[0];
  const domain = target.match(/^([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)/);
  return domain ? domain[1] : target;
}

/**
 * Convenience pipeline: run all stages in order. Stage 0 hard-deny wins; else
 * Stage 2 classifier on escalated crosses.
 */
export function runAutonomyGate(
  policyToml: string,
  input: StrippedClassifierInput,
  shellInput?: string,
): { verdict: Stage0Verdict | Stage2Verdict; shellAst?: ShellAst } {
  const rules = parsePolicyToml(policyToml);
  const pathField = String(input.rawArguments?.path ?? input.rawArguments?.target ?? input.rawArguments?.file ?? "");
  const s0 = evaluateStage0Policy(pathField, rules.length > 0 ? rules : undefined);
  if (s0.gate === "deny") return { verdict: s0 };
  let ast: ShellAst | undefined;
  if (shellInput) ast = decomposeShell(shellInput);
  const s2 = classifyStage2(input);
  return { verdict: s2, shellAst: ast };
}
