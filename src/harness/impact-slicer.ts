/**
 * impact-slicer — Static + dynamic coverage edges for transitive test slicing.
 *
 * .control/impact-graph.json maps every source file to the tests that cover
 * it, built from (a) static import edges and (b) dynamic coverage receipts.
 * The merge train's inner verification loop runs only the transitive slice
 * of a change instead of the full cumulative suite, collapsing rho_verify
 * in the late epochs where the suite has grown quadratically.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname, relative } from "node:path";

export const IMPACT_GRAPH_PATH = ".control/impact-graph.json";

export interface ImpactGraph {
  schema: 1;
  /** file -> test files importing it (static edges). */
  staticEdges: Record<string, string[]>;
  /** file -> tests observed covering it (dynamic receipts). */
  dynamicEdges: Record<string, string[]>;
  builtAt: string;
}

export class ImpactSlicer {
  readonly workdir: string;
  private graph: ImpactGraph;
  private graphPath: string;

  constructor(workdir: string) {
    this.workdir = workdir;
    this.graphPath = join(workdir, IMPACT_GRAPH_PATH);
    this.graph = existsSync(this.graphPath)
      ? JSON.parse(readFileSync(this.graphPath, "utf8"))
      : { schema: 1, staticEdges: {}, dynamicEdges: {}, builtAt: new Date().toISOString() };
  }

  /** Scan source+test files for static import edges (no LLM, no execution). */
  buildStaticEdges(readFile: (p: string) => string, listFiles: () => string[]): void {
    const files = listFiles();
    const edges: Record<string, string[]> = {};
    for (const test of files.filter(f => /\.(test|spec)\.[cm]?[jt]sx?$/.test(f))) {
      let src: string;
      try { src = readFile(test); } catch { continue; }
      for (const imp of [...src.matchAll(/from\s+["']([^"']+)["']/g)].map(m => m[1])) {
        if (!imp.startsWith(".")) continue; // external packages have no repo file
        const target = relative(this.workdir, join(dirname(join(this.workdir, test)), imp));
        const normalized = target.startsWith("..") ? target : target.replace(/^\.\//, "");
        for (const candidate of resolveCandidates(files, normalized)) {
          (edges[candidate] ??= []).push(test);
        }
      }
    }
    this.graph.staticEdges = dedupe(edges);
    this.persist();
  }

  /** Record a dynamic coverage receipt (test executed and touched the file). */
  recordDynamic(test: string, file: string): void {
    (this.graph.dynamicEdges[file] ??= []).push(test);
    this.persist();
  }

  /** Transitive slice: tests covering the changed files or their importers. */
  slice(changedFiles: readonly string[], allTests: readonly string[]): string[] {
    const selected = new Set<string>();
    const queue = [...changedFiles];
    const seen = new Set(changedFiles);
    while (queue.length) {
      const file = queue.shift()!;
      for (const test of [...(this.graph.staticEdges[file] ?? []), ...(this.graph.dynamicEdges[file] ?? [])]) {
        selected.add(test);
      }
      // follow reverse static edges transitively (importer chains)
      for (const [source, tests] of Object.entries(this.graph.staticEdges)) {
        if (tests.some(t => t.includes(file)) && !seen.has(source)) {
          seen.add(source);
          queue.push(source);
        }
      }
    }
    // Only return tests that actually exist in the current suite.
    const existing = new Set(allTests);
    const slice = [...selected].filter(t => existing.has(t));
    // Fallback: an empty slice for an uncovered change runs the smoke set
    // (the merge train still refuses a zero-test merge of touched files).
    return slice.length ? slice : allTests.slice(0, Math.min(4, allTests.length));
  }

  private persist(): void {
    mkdirSync(dirname(this.graphPath), { recursive: true });
    writeFileSync(this.graphPath, JSON.stringify({ ...this.graph, builtAt: new Date().toISOString() }, null, 2));
  }
}

function resolveCandidates(files: string[], target: string): string[] {
  const out: string[] = [];
  for (const ext of ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts"]) {
    const candidate = `${target}${ext}`;
    if (files.includes(candidate)) out.push(candidate);
  }
  return out;
}

function dedupe(edges: Record<string, string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(edges)) out[k] = [...new Set(v)].sort();
  return out;
}
