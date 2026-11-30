import { posix } from "node:path";
import { digest, invariant } from "../kernel.ts";
import type { Task } from "../types.ts";

export interface TreeFile { oid: string; size: number }
export type Inventory = Map<string, TreeFile>;
export type GitRead = (args: string[], maxBytes?: number) => Promise<string>;
export interface SourceEdge { from: string; to: string; kind: "import" | "include" }
export interface GraphGap { from: string; roots: string[]; reason: string }
export interface ScopeGraph { task: string; edges: SourceEdge[]; gaps: GraphGap[] }

const jsExt = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const rtlExt = new Set([".sv", ".svh", ".v", ".vh"]);
const maxFiles = 256;
const maxFileBytes = 64 * 1024;
const maxTotalBytes = 4 * 1024 * 1024;
const maxDepth = 12;
const within = (path: string, scope: string) => scope === "" || path === scope || path.startsWith(scope + "/");

type TS = typeof import("typescript");
export async function parser(): Promise<TS> {
  return (await import("typescript")).default;
}

export async function fileInventory(git: GitRead, tree: string): Promise<Inventory> {
  invariant(/^[a-f0-9]{40,64}$/.test(tree), "invalid source inventory anchor");
  const records = (await git(["ls-tree", "-lrz", tree], 16 * 1024 * 1024)).split("\0").filter(Boolean);
  const inventory: Inventory = new Map();
  for (const row of records) {
    const tab = row.indexOf("\t");
    const match = /^(100644|100755) blob ([a-f0-9]{40,64}) +([0-9]+)$/.exec(row.slice(0, tab));
    if (match) inventory.set(row.slice(tab + 1), { oid: match[2], size: Number(match[3]) });
  }
  return inventory;
}

type Reference = { value: string; kind: SourceEdge["kind"]; relative?: number };
interface Parsed { refs: Reference[]; unknown: boolean }
function jsReferences(ts: TS, path: string, text: string): Parsed {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const refs: Reference[] = [];
  let unknown = ((sf as typeof sf & { parseDiagnostics?: readonly unknown[] }).parseDiagnostics?.length ?? 0) > 0;
  function visit(n: import("typescript").Node): void {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier) {
      if (ts.isStringLiteralLike(n.moduleSpecifier)) refs.push({ value: n.moduleSpecifier.text, kind: "import" });
      else unknown = true;
    } else if (ts.isExternalModuleReference(n) && n.expression && ts.isStringLiteralLike(n.expression)) {
      refs.push({ value: n.expression.text, kind: "import" });
    } else if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(n.expression) && n.expression.text === "require"))) {
      const arg = n.arguments[0];
      if (arg && ts.isStringLiteralLike(arg)) refs.push({ value: arg.text, kind: "import" });
      else unknown = true;
    }
    ts.forEachChild(n, visit);
  }
  ts.forEachChild(sf, visit);
  return { refs, unknown };
}

function pythonReferences(text: string): Parsed {
  const refs: Reference[] = [];
  let unknown = /\b(__import__|importlib\.(import_module|load_module))\b/.test(text);
  for (const line of text.split(/\r?\n/)) {
    const from = /^\s*from\s+(\.*)([\w.]*)\s+import\s+([^#]+?)(?:\s*#.*)?$/.exec(line);
    if (from && (from[1] || from[2])) {
      refs.push({ value: from[2], kind: "import", relative: from[1].length });
      // A package import may select a child module as well as a symbol.
      for (const name of from[3].replace(/[()]/g, "").split(",")) {
        const field = /^\s*(\w+)/.exec(name)?.[1];
        if (field) refs.push({ value: [from[2], field].filter(Boolean).join("."), kind: "import", relative: from[1].length });
      }
      if (!from[3].includes(")") && from[3].includes("(")) unknown = true;
      continue;
    }
    const importing = /^\s*import\s+([^#;]+)(?:\s*#.*)?$/.exec(line);
    if (importing) for (const item of importing[1].split(",")) {
      const module = /^\s*([\w.]+)(?:\s+as\s+\w+)?\s*$/.exec(item)?.[1];
      if (module) refs.push({ value: module, kind: "import", relative: 0 });
      else unknown = true;
    }
  }
  return { refs, unknown };
}

function hdlReferences(text: string): Parsed {
  const refs: Reference[] = [];
  let unknown = false;
  for (const line of text.replace(/\/\*[\s\S]*?\*\//g, "").split(/\r?\n/)) {
    if (!/^\s*`include\b/.test(line)) continue;
    const name = /^\s*`include\s+"([^"]+)"/.exec(line)?.[1];
    if (name) refs.push({ value: name, kind: "include" });
    else unknown = true;
  }
  return { refs, unknown };
}

interface Aliases { base: string; paths: [string, string[]][]; uncertain: boolean }
function aliasConfig(ts: TS, path: string, text: string): Aliases {
  const parsed = ts.parseConfigFileTextToJson(path, text);
  const value = parsed.config?.compilerOptions;
  const base = typeof value?.baseUrl === "string" ? posix.join(posix.dirname(path), value.baseUrl) : posix.dirname(path);
  const paths: [string, string[]][] = [];
  for (const [key, values] of Object.entries(value?.paths ?? {})) {
    if (Array.isArray(values) && values.every(v => typeof v === "string")) paths.push([key, values]);
  }
  return { base, paths, uncertain: !!parsed.error || !!parsed.config?.extends };
}
function tsCandidates(path: string): string[] {
  const ext = posix.extname(path);
  const jsRemaps = ext === ".js" ? [path.slice(0, -3) + ".ts", path.slice(0, -3) + ".tsx"] :
    ext === ".mjs" ? [path.slice(0, -4) + ".mts"] : ext === ".cjs" ? [path.slice(0, -4) + ".cts"] : [];
  return [path, ...jsRemaps, ...[...jsExt].flatMap(ext => [path + ext, path + "/index" + ext])];
}
function sources(path: string): boolean {
  const ext = posix.extname(path);
  return jsExt.has(ext) || rtlExt.has(ext) || ext === ".py";
}

export class ForkSourceGraph {
  readonly inventory: Inventory;
  private readonly git: GitRead;
  private readonly ts: TS;
  private readonly includeRoots: string[];
  private readonly config: Aliases;
  private readonly packages: string[];
  private readonly parsed = new Map<string, Parsed>();
  private bytes = 0;
  private constructor(inventory: Inventory, git: GitRead, ts: TS, includeRoots: string[], config: Aliases, packages: string[]) {
    this.inventory = inventory; this.git = git; this.ts = ts; this.includeRoots = includeRoots;
    this.config = config; this.packages = packages;
  }

  static async open(git: GitRead, tree: string, includeRoots: string[] = []): Promise<ForkSourceGraph> {
    const [inventory, ts] = await Promise.all([fileInventory(git, tree), parser()]);
    const tc = inventory.get("tsconfig.json");
    const aliases = tc && tc.size <= maxFileBytes
      ? aliasConfig(ts, "tsconfig.json", await git(["cat-file", "blob", tc.oid], maxFileBytes))
      : { base: ".", paths: [], uncertain: !!tc };
    const manifest = inventory.get("package.json");
    let packages: string[] = [];
    if (manifest && manifest.size <= maxFileBytes) {
      try {
        const spec = JSON.parse(await git(["cat-file", "blob", manifest.oid], maxFileBytes));
        packages = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]
          .flatMap(key => Object.keys(spec[key] ?? {}));
      } catch { aliases.uncertain = true; }
    }
    return new ForkSourceGraph(inventory, git, ts, includeRoots, aliases, packages);
  }

  private async load(path: string): Promise<Parsed | null> {
    const known = this.parsed.get(path);
    if (known) return known;
    const blob = this.inventory.get(path);
    if (!blob || blob.size > maxFileBytes || this.parsed.size >= maxFiles || this.bytes + blob.size > maxTotalBytes) return null;
    this.bytes += blob.size;
    const text = await this.git(["cat-file", "blob", blob.oid], maxFileBytes);
    const parsed = path.endsWith(".py") ? pythonReferences(text) :
      rtlExt.has(posix.extname(path)) ? hdlReferences(text) : jsReferences(this.ts, path, text);
    this.parsed.set(path, parsed);
    return parsed;
  }

  private locate(from: string, ref: Reference): { matches: string[]; roots: string[]; local: boolean } {
    const beside = posix.dirname(from);
    let roots: string[];
    let candidates: string[];
    let local = true;
    if (ref.kind === "include") {
      roots = [beside, ...this.includeRoots, ""];
      candidates = roots.map(path => posix.join(path, ref.value));
    } else if (ref.relative !== undefined) {
      const module = ref.value.replaceAll(".", "/");
      roots = ref.relative ? [posix.join(beside, ...Array(ref.relative - 1).fill(".."))] : ["", "src"];
      candidates = roots.flatMap(root => [posix.join(root, module + ".py"), posix.join(root, module, "__init__.py")]);
      // Unqualified external packages or package attributes are not project edges.
      local = ref.relative > 0 && !ref.value.includes(".");
    } else if (ref.value.startsWith(".")) {
      const leaf = posix.normalize(posix.join(beside, ref.value));
      roots = [posix.dirname(leaf)];
      candidates = tsCandidates(leaf);
    } else {
      if (ref.value.startsWith("node:") || this.packages.some(p => ref.value === p || ref.value.startsWith(p + "/")))
        return { roots: [], matches: [], local: false };
      roots = [];
      for (const [key, values] of this.config.paths) {
        const star = key.indexOf("*");
        let rest = "";
        if (star < 0 ? ref.value !== key : !ref.value.startsWith(key.slice(0, star)) || !ref.value.endsWith(key.slice(star + 1)))
          continue;
        if (star >= 0) rest = ref.value.slice(star, ref.value.length - (key.length - star - 1));
        roots.push(...values.map(value => posix.join(this.config.base, value.replace("*", rest))));
      }
      local = roots.length > 0 || this.config.uncertain;
      if (!roots.length) roots.push(posix.join(this.config.base, ref.value));
      candidates = roots.flatMap(tsCandidates);
      roots = roots.map(path => posix.dirname(path));
    }
    const matches = [...new Set(candidates.filter(path => this.inventory.has(path)))];
    return { matches, roots: [...new Set(roots.map(root => root === "." ? "" : root))], local };
  }

  async scope(task: Pick<Task, "id" | "readScope" | "writeScope">, startPaths?: string[]): Promise<ScopeGraph> {
    const edges: SourceEdge[] = [];
    const gaps: GraphGap[] = [];
    const roots = task.writeScope.length ? task.writeScope : (task.readScope ?? []);
    const scoped = startPaths ?? [...this.inventory.keys()].filter(path => sources(path) && roots.some(root => within(path, root)));
    const pending = scoped.slice(0, maxFiles).sort().map(path => ({ path, depth: 0 }));
    const visited = new Set<string>();
    if (scoped.length > maxFiles) gaps.push({ from: "", roots, reason: "source inventory budget" });
    for (let i = 0; i < pending.length; i++) {
      const { path, depth } = pending[i];
      if (visited.has(path)) continue;
      visited.add(path);
      const node = depth > maxDepth ? null : await this.load(path);
      if (!node) { gaps.push({ from: path, roots: [posix.dirname(path)], reason: "source scan budget" }); continue; }
      if (node.unknown) gaps.push({ from: path, roots: [...(task.readScope ?? []), ...roots], reason: "dynamic or unsupported reference" });
      for (const ref of node.refs) {
        const { matches, roots, local } = this.locate(path, ref);
        if (matches.length === 1) {
          edges.push({ from: path, to: matches[0], kind: ref.kind });
          if (sources(matches[0])) pending.push({ path: matches[0], depth: depth + 1 });
        } else if (local || matches.length > 1) {
          gaps.push({ from: path, roots, reason: matches.length ? "ambiguous target" : "unresolved local reference" });
        }
      }
    }
    return { task: task.id, edges, gaps };
  }

  fingerprint(paths: string[]): string {
    return digest([...new Set(paths)].sort().map(path => [path, this.inventory.get(path)?.oid ?? null]));
  }
}
