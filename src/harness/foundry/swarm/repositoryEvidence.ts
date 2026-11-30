import { createHash } from "node:crypto";
import { posix } from "node:path";
import { digest, invariant } from "../kernel.ts";
import type { Json, Task } from "../types.ts";
import type { Store } from "../store.ts";
import { ForkSourceGraph, parser, type GitRead } from "./sourceGraph.ts";

export interface RepositoryPolicy {
  roots: string[];
  maxIndexedSources: number;
  localSlices?: boolean;
  hygiene?: "observe" | "enforce";
  permittedNewPaths?: string[];
  cloneExceptions?: { paths: [string, string]; check: string }[];
}
interface Span {
  name: string;
  line: number;
  endLine: number;
}
interface CloneBlock extends Span {
  tokens: string[];
}
interface CloneMatch {
  version: "base" | "candidate";
  spans: (Span & { blob: string; tokenDigest: string })[];
  intersection: number;
  totalTokens: number;
}
interface IndexedFile {
  blob: string;
  reachable: boolean;
  symbols: Span[];
}
export interface RepositoryIndex {
  schema: 1;
  binding: string;
  parser: string;
  tree: string;
  complete: boolean;
  files: Record<string, IndexedFile>;
}
const jsPath = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const sourcePath = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|py|sv|svh|v|vh)$/;
type TS = Awaited<ReturnType<typeof parser>>;

function symbols(ts: TS, path: string, text: string): { spans: Span[]; blocks: CloneBlock[]; privateUnused: string[] } {
  if (!jsPath.test(path)) return { spans: [], blocks: [], privateUnused: [] };
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const names = new Map<string, number>();
  const spans: Span[] = [], blocks: CloneBlock[] = [];
  const privateFunctions: string[] = [];
  function span(node: import("typescript").Node, name: string): Span {
    return { name, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
      endLine: file.getLineAndCharacterOfPosition(node.end).line + 1 };
  }
  function cloneBlock(node: import("typescript").Node, name: string): void {
    if (blocks.length >= 60) return;
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, node.getText(file));
    const tokens: string[] = [];
    for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
      if (tokens.length >= 4096) return;
      tokens.push(token === ts.SyntaxKind.Identifier ? "identifier" : token.toString());
    }
    if (tokens.length >= 45) blocks.push({ ...span(node, name), tokens });
  }
  function visit(node: import("typescript").Node): void {
    if (ts.isIdentifier(node)) names.set(node.text, (names.get(node.text) ?? 0) + 1);
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isClassDeclaration(node)) &&
        node.name && ts.isIdentifier(node.name)) {
      spans.push(span(node, node.name.text));
      if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) cloneBlock(node, node.name.text);
      if (ts.isFunctionDeclaration(node) && node.parent === file && node.body &&
          !node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword))
        privateFunctions.push(node.name.text);
    }
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) ||
        (ts.isBlock(node) && !ts.isFunctionLike(node.parent))) cloneBlock(node, ts.SyntaxKind[node.kind]);
    ts.forEachChild(node, visit);
  }
  ts.forEachChild(file, visit);
  const diagnosed = (file as typeof file & { parseDiagnostics?: unknown[] }).parseDiagnostics;
  const closed = ts.isExternalModule(file) && !diagnosed?.length && !names.has("eval") && !names.has("Function");
  return { spans: spans.slice(0, 80), blocks: blocks.slice(0, 60),
    privateUnused: closed ? privateFunctions.filter(name => names.get(name) === 1) : [] };
}

function overlap(a: string[], b: string[]): number {
  if (10 * Math.min(a.length, b.length) < 4 * (a.length + b.length)) return 0;
  const counts = new Map<string, number>();
  for (const token of a) counts.set(token, (counts.get(token) ?? 0) + 1);
  let intersection = 0;
  for (const token of b) {
    const count = counts.get(token);
    if (count) { intersection++; counts.set(token, count - 1); }
  }
  return 10 * intersection >= 4 * (a.length + b.length) ? intersection : 0;
}

function matchClone(version: CloneMatch["version"], a: CloneBlock[], b: CloneBlock[], blobs: [string, string]): CloneMatch | undefined {
  for (const left of a) for (const right of b) {
    const intersection = overlap(left.tokens, right.tokens);
    if (!intersection) continue;
    return { version, intersection, totalTokens: left.tokens.length + right.tokens.length,
      spans: [left, right].map(({ tokens, ...span }, i) => ({ ...span, blob: blobs[i], tokenDigest: digest(tokens) })) };
  }
}

export async function repositoryEvidence(git: GitRead, tree: string, policy: RepositoryPolicy) {
  const [graph, ts] = await Promise.all([ForkSourceGraph.open(git, tree), parser()]);
  const seeds = new Set(policy.roots);
  const manifest = graph.inventory.get("package.json");
  if (manifest && manifest.size <= 65536) {
    const data = JSON.parse(await git(["cat-file", "blob", manifest.oid], 65536));
    for (const field of ["main", "module", "bin", "exports"]) {
      const pending = [data[field]];
      for (let i = 0; i < pending.length && i < 128; i++) {
        const value = pending[i];
        if (typeof value === "string") {
          const path = posix.normalize(value);
          if (graph.inventory.has(path)) seeds.add(path);
        } else if (value && typeof value === "object") pending.push(...Object.values(value).slice(0, 64));
      }
    }
  }
  const roots = [...seeds].sort();
  const paths = roots.filter(path => graph.inventory.has(path) && sourcePath.test(path));
  const reach = await graph.scope({ id: "entrypoints", writeScope: [], readScope: [] }, paths);
  const reachable = new Set([...roots, ...reach.edges.map(edge => edge.to)]);
  const selected = [...new Set([...reachable, ...graph.inventory.keys()])].filter(path => sourcePath.test(path))
    .slice(0, policy.maxIndexedSources);
  const files: Record<string, IndexedFile> = {};
  const shapes: Record<string, ReturnType<typeof symbols>> = {};
  for (const path of selected) {
    const blob = graph.inventory.get(path);
    if (!blob || blob.size > 64 * 1024) continue;
    const shapesForPath = symbols(ts, path, await git(["cat-file", "blob", blob.oid], 64 * 1024));
    files[path] = { blob: blob.oid, reachable: reachable.has(path), symbols: shapesForPath.spans };
    shapes[path] = shapesForPath;
  }
  const index: RepositoryIndex = { schema: 1, tree, parser: ts.version, files,
    complete: paths.length > 0 && seeds.size === paths.length && !reach.gaps.length,
    binding: digest({ tree, parser: ts.version, policy, roots, scope: graph.fingerprint([...reachable]) }) };
  return { index, shapes, inventory: graph.inventory, reachable };
}

export function indexedFile(index: RepositoryIndex | null, path: string, bytes: Buffer): IndexedFile | undefined {
  const entry = index?.files[path];
  if (!entry) return;
  const hash = createHash(entry.blob.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  return hash === entry.blob ? entry : undefined;
}

export async function integratedHygiene(git: GitRead, base: string, candidate: string, policy: RepositoryPolicy,
  tasks: { task: Task; changed: string[] }[], passedChecks: string[]) {
  const [old, assembled] = await Promise.all([repositoryEvidence(git, base, policy), repositoryEvidence(git, candidate, policy)]);
  const changed = new Set([...old.inventory.keys(), ...assembled.inventory.keys()].filter(path =>
    old.inventory.get(path)?.oid !== assembled.inventory.get(path)?.oid));
  const findings: { kind: string; paths: string[]; blocking: boolean; detail?: string; matches?: CloneMatch[] }[] = [];
  for (const path of changed) {
    if (!assembled.inventory.has(path) || !sourcePath.test(path)) continue;
    if (!old.inventory.has(path) && !assembled.reachable.has(path) && !policy.permittedNewPaths?.includes(path)) {
      findings.push({ kind: assembled.index.complete ? "unrooted_file" : "unconfirmed_new_file", paths: [path],
        blocking: assembled.index.complete });
    }
    for (const name of assembled.shapes[path]?.privateUnused ?? []) {
      if (old.shapes[path]?.privateUnused.includes(name)) continue;
      findings.push({ kind: "dead_private_symbol", paths: [path], detail: name, blocking: true });
    }
  }
  const pairs = new Map<string, CloneMatch[]>();
  for (const [label, version] of [["base", old], ["candidate", assembled]] as const) {
    const inspected = new Set<string>();
    for (const path of changed) {
      if (!version.shapes[path]?.blocks.length) continue;
      for (const [peer, shape] of Object.entries(version.shapes)) {
        if (peer === path || !shape.blocks.length) continue;
        const [a, b] = [path, peer].sort();
        const key = JSON.stringify([a, b]);
        if (inspected.has(key)) continue;
        inspected.add(key);
        const match = matchClone(label, version.shapes[a].blocks, version.shapes[b].blocks,
          [version.index.files[a].blob, version.index.files[b].blob]);
        if (match) pairs.set(key, [...(pairs.get(key) ?? []), match]);
      }
    }
  }
  for (const pair of [...pairs.keys()].sort()) {
    const paths = JSON.parse(pair) as [string, string];
    const pinned = policy.cloneExceptions?.some(rule => [...rule.paths].sort().join("\0") === paths.join("\0") &&
      passedChecks.includes(rule.check));
    const coUpdated = paths.every(path => changed.has(path));
    const authorized = tasks.some(({ task, changed }) => changed.some(path => paths.includes(path)) &&
      paths.every(path => task.writeScope.some(scope => path === scope || path.startsWith(scope + "/"))));
    const consolidated = paths.some(path => !assembled.inventory.has(path)) &&
      paths.some(path => assembled.inventory.has(path) && assembled.reachable.has(path));
    const kind = pinned ? "intentional_divergence" : consolidated ? "consolidated" : coUpdated ? "co_updated" :
      authorized ? "clone_disposition_required" : "out_of_scope_clone_peer";
    findings.push({ kind, paths, blocking: kind === "clone_disposition_required", matches: pairs.get(pair) });
  }
  return { schema: 1, base, candidate, policy: digest(policy), baseIndex: old.index.binding,
    candidateIndex: assembled.index.binding, complete: assembled.index.complete, findings };
}

export const repositoryIndexKey = (base: string, policy: RepositoryPolicy) => "extension.swarm.source-index." + digest({ base, policy });
export function persistHygiene(store: Store, project: string, report: Awaited<ReturnType<typeof integratedHygiene>>): string {
  const receipt = store.artifact(report as unknown as Json);
  store.db.exec(`CREATE TABLE IF NOT EXISTS swarm_hygiene_candidates(id TEXT PRIMARY KEY,
    first_seen INTEGER NOT NULL,last_seen INTEGER NOT NULL,report TEXT NOT NULL)`);
  const now = Date.now();
  const write = store.db.prepare(`INSERT INTO swarm_hygiene_candidates VALUES(?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET last_seen=excluded.last_seen,report=excluded.report`);
  for (const item of report.findings) write.run(digest({ project, tree: report.candidate, policy: report.policy, item }), now, now, receipt);
  return receipt;
}

/** A bounded producer-first projection for simple local constant definitions.
 * The caller already read the exact scoped bytes and observed the use line. */
export async function localValueSlice(path: string, bytes: Buffer, name: string, useLine: number): Promise<Json | null> {
  if (!jsPath.test(path) || !/^[a-zA-Z_$][\w$]{0,63}$/.test(name) || bytes.length > 65536) return null;
  const ts = await parser();
  const text = bytes.toString("utf8");
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  if ((file as typeof file & { parseDiagnostics?: unknown[] }).parseDiagnostics?.length) return null;
  let scope: import("typescript").SourceFile | import("typescript").Block = file;
  const line = (node: import("typescript").Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  const endLine = (node: import("typescript").Node) => file.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
  function enclose(node: import("typescript").Node): void {
    if (line(node) > useLine || endLine(node) < useLine) return;
    if (ts.isBlock(node)) scope = node;
    ts.forEachChild(node, enclose);
  }
  enclose(file);
  const definitions = new Map<string, import("typescript").VariableDeclaration>();
  const ambiguous = new Set<string>();
  for (const statement of scope.statements) {
    if (line(statement) >= useLine) break;
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const variable of statement.declarationList.declarations) if (ts.isIdentifier(variable.name) && variable.initializer) {
      if (definitions.has(variable.name.text)) ambiguous.add(variable.name.text);
      definitions.set(variable.name.text, variable);
    }
  }
  if (!definitions.has(name)) return null;
  const seen = new Set<string>();
  const spans: { symbol: string; line: number; endLine: number }[] = [];
  const unresolved = new Set<string>();
  function collect(symbol: string, depth: number): void {
    if (seen.has(symbol)) return;
    seen.add(symbol);
    const declaration = definitions.get(symbol);
    if (!declaration || ambiguous.has(symbol) || depth > 4 || spans.length >= 8) { unresolved.add(symbol); return; }
    function visit(node: import("typescript").Node): void {
      if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isPropertyAccessExpression(node) ||
          ts.isElementAccessExpression(node) || ts.isFunctionLike(node)) { unresolved.add(symbol); return; }
      if (ts.isIdentifier(node)) collect(node.text, depth + 1);
      ts.forEachChild(node, visit);
    }
    visit(declaration.initializer!);
    if (spans.length < 8) spans.push({ symbol, line: line(declaration), endLine: endLine(declaration) });
  }
  collect(name, 0);
  return { path, symbol: name, useLine, spans, unresolved: [...unresolved].sort().slice(0, 8) };
}
