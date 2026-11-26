/**
 * import_closure — deterministic 1-hop scope expansion for mission bindings.
 *
 * Gap: the planner sees projections and handles, never raw imports, so it
 * routinely omits 1–2 coupled files (a config schema, a registry export, a
 * test fixture). The worker then hits a scope block, spends turns emitting a
 * witness, wakes the planner for a revision and re-dispatches — a 5-minute edit
 * becomes three round-trip handoffs.
 *
 * This module lets the planner name seed handles and lets the host compute the
 * transitive *1-hop* local closure over the TS/JS import graph plus co-located
 * tests. It is pure: it reads what the caller supplies, adds nothing, and
 * refuses (never silently truncates) when the closure overflows the cap.
 *
 * Bounds and guards mirror `safePath`: no absolute paths, no `..`, no
 * `.future-code`, no `.git`, and never a caller-declared protected path.
 */
import { invariant } from "../foundry/kernel.ts";

export const CLOSURE_SCHEMA = 1;
export const DIRECT_SCOPE_CAP = 12;
export const PREREQUISITE_SCOPE_CAP = 5;

export type ScopeKind = "direct" | "prerequisite";

export interface ClosureInput {
  /** Seed handles the planner named (repo-relative paths). */
  seeds: string[];
  kind: ScopeKind;
  /** Directory listing used only to locate co-located tests; optional. */
  knownFiles?: string[];
  /** Caller-declared protected paths that must never be added. */
  protectedPaths?: string[];
  /** Reads file text for import scanning; returns null when absent. */
  readFile: (path: string) => string | null;
}

export interface ClosureResult {
  schema: 1;
  seeds: string[];
  /** Files added by the host, sorted; disjoint from seeds. */
  expanded: string[];
  /** Total = seeds ∪ expanded, in canonical order. */
  scope: string[];
  cap: number;
  /** True when the closure fits the cap. */
  fits: boolean;
  reason: string;
}

const IMPORT_PATTERNS = [
  /\bfrom\s+["'](\.[^"']+)["']/g,               // import ... from "./x"
  /\bimport\s+["'](\.[^"']+)["']/g,             // import "./x"
  /\brequire\(\s*["'](\.[^"']+)["']\s*\)/g,     // require("./x")
  /\bimport\(\s*["'](\.[^"']+)["']\s*\)/g,      // dynamic import("./x")
] as const;

function normalise(p: string): string {
  const joined = p.replace(/\\/g, "/").replace(/\/+/g, "/");
  const out: string[] = [];
  for (const seg of joined.split("/")) {
    if (seg === "" || seg === ".") continue;
    out.push(seg);
  }
  return out.join("/");
}

function unsafe(p: string): boolean {
  if (typeof p !== "string" || !p.length || p.startsWith("/") || /[\\:\x00-\x1f]/.test(p)) return true;
  return p.split("/").some(seg => seg === ".." || seg === "." || seg === ".git" || seg === ".future-code");
}

/** Resolve a relative import to a repo-relative module path, without assuming
 *  the extension. Returns candidate paths in preference order. */
export function resolveImport(fromPath: string, specifier: string): string[] {
  const dir = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/")) : "";
  const base = normalise(dir ? `${dir}/${specifier}` : specifier);
  const stem = base.replace(/\.(?:tsx?|jsx?|mjs|cjs)$/, "");
  return [
    `${stem}.ts`, `${stem}.tsx`, `${stem}.js`, `${stem}.mjs`, `${stem}.cjs`,
    `${stem}/index.ts`, `${stem}/index.tsx`, `${stem}/index.js`,
  ].map(normalise).filter(p => !unsafe(p));
}

function importsOf(text: string): string[] {
  const specs = new Set<string>();
  for (const pattern of IMPORT_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const spec = match[1];
      if (spec.startsWith(".")) specs.add(spec);
    }
  }
  return [...specs];
}

/** Co-located test candidates for a source path. */
export function colocatedTests(path: string, knownFiles: readonly string[] = []): string[] {
  const stem = path.replace(/\.(?:tsx?|jsx?|mjs|cjs)$/, "");
  const base = stem.slice(stem.lastIndexOf("/") + 1);
  const dir = stem.includes("/") ? stem.slice(0, stem.lastIndexOf("/")) : "";
  const candidates = new Set([
    `${stem}.test.ts`, `${stem}.test.tsx`, `${stem}.spec.ts`,
    dir ? `${dir}/tests/${base}.test.ts` : `tests/${base}.test.ts`,
    `tests/${path.replace(/\.(?:tsx?|jsx?|mjs|cjs)$/, "")}.test.ts`,
  ].map(normalise));
  const known = new Set(knownFiles.map(normalise));
  return [...candidates].filter(p => !unsafe(p) && (known.size === 0 || known.has(p)));
}

/**
 * Expanding a seed adds: its local imports, the files that import it, and its
 * co-located tests — one hop only. The reverse-importer direction requires the
 * caller to pass `knownFiles` (the host index).
 */
export function expandClosure(input: ClosureInput): ClosureResult {
  invariant(input && Array.isArray(input.seeds) && input.seeds.length > 0, "closure needs at least one seed");
  invariant(input.kind === "direct" || input.kind === "prerequisite", "invalid scope kind");
  const cap = input.kind === "direct" ? DIRECT_SCOPE_CAP : PREREQUISITE_SCOPE_CAP;
  const protectedPaths = input.protectedPaths ?? [];
  const knownFiles = (input.knownFiles ?? []).map(normalise);

  const seeds = [...new Set(input.seeds.map(normalise))];
  for (const seed of seeds) {
    invariant(!unsafe(seed), `unsafe seed path: ${seed}`);
    invariant(!protectedPaths.some(p => normalise(p) === seed), `seed is a protected path: ${seed}`);
  }

  const expanded = new Set<string>();
  const tryAdd = (p: string): void => {
    if (unsafe(p)) return;
    if (protectedPaths.some(pp => normalise(pp) === p)) return;
    if (seeds.includes(p)) return;
    expanded.add(p);
  };

  for (const seed of seeds) {
    const text = input.readFile(seed);
    if (text !== null) {
      for (const spec of importsOf(text)) {
        for (const candidate of resolveImport(seed, spec)) {
          if (knownFiles.length && !knownFiles.includes(candidate)) continue;
          if (input.readFile(candidate) === null && !knownFiles.includes(candidate)) continue;
          tryAdd(candidate);
          break; // first resolvable candidate only
        }
      }
    }
    // reverse importers among known files (host index), one hop
    for (const other of knownFiles) {
      if (other === seed) continue;
      const otherText = input.readFile(other);
      if (otherText === null) continue;
      const hitsSeed = importsOf(otherText).some(spec =>
        resolveImport(other, spec).some(candidate => candidate === seed));
      if (hitsSeed) tryAdd(other);
    }
    for (const test of colocatedTests(seed, knownFiles)) tryAdd(test);
  }

  const scope = [...seeds, ...[...expanded].sort()];
  const fits = scope.length <= cap;
  return {
    schema: CLOSURE_SCHEMA,
    seeds,
    expanded: [...expanded].sort(),
    scope: fits ? scope : scope.slice(0, cap),
    cap,
    fits,
    reason: fits
      ? `${scope.length}/${cap} files after 1-hop closure`
      : `1-hop closure needs ${scope.length} files, over the ${cap}-file ${input.kind} cap; submit a plan revision naming fewer seeds`,
  };
}
