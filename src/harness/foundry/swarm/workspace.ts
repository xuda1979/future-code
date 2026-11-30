import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { canonical, digest, invariant, validateEvidence } from "../kernel.ts";
import { FatalAttemptError } from "../errors.ts";
import type { Capsule, Json, PinnedCommand, Task, Verification } from "../types.ts";
import type { Store } from "../store.ts";
import { checkVisibility, inScope, isProtectedWorkspacePath, keys, workerChecks, safePath, type AgentProfile, type PinnedSwarm, type VerifierNegativeControl } from "./config.ts";
import type { Call } from "./context.ts";
import type { PatchArtifact } from "./session.ts";
import { provesGreen, redDiagnostic, sealsRed, witnessInput, type RedWitness } from "./failToPass.ts";
import { runProcess, type ProcessResult } from "./process.ts";
import { assertMacWorkspaceClosed, serialMacWriter, WriterClosureError } from "./macWriter.ts";
import { classifyTrace, incompleteTrace, parseCheckTrace, traceArgs, traceBudget } from "./traceEvidence.ts";
import { boundedChecks, checkPassed, type CheckReport } from "./verification.ts";
import { performance } from "node:perf_hooks";
import { recipeEdits } from "./milestoneRecipes.ts";
import { indexedFile, localValueSlice, repositoryIndexKey, type RepositoryIndex } from "./repositoryEvidence.ts";
import { discoveredPin, pinOwner } from "./sharedPins.ts";
import { readSearchFile, searchSource, validateSourceSearch } from "./sourceSearch.ts";

/** Scope checks are a correctness boundary, not containment for hostile code.
 * Use a VM/container backend before granting tools to untrusted projects. */
export interface Hands {
  /** Host capability, never model advice. Reads have no effects; write batches
   * must be replayable from the preceding durable snapshot after a crash. */
  readonly batchPolicy?: { reads: number; writes: boolean; maxCalls?: number };
  /** Optional backend transaction: all admitted calls replay together on
   * failover. A write result must include its exact scoped patch. */
  batch?(kind: "read" | "workspace-write", calls: Call[], sourceScopes?: (string[] | undefined)[]): Promise<WorkspaceBatchResult>;
  tool(call: Call, sourceScopes?: string[]): Promise<Json>;
  snapshot(): Promise<string>;
  /** The trusted backend can certify a candidate after all writer calls settle. */
  certify?(): Promise<{ patchHash: string; tree: string }>;
  /** Optional replay-safe workspace preparation; called concurrently with a provider request. */
  warmup?(): Promise<void>;
  forkTree?(): Promise<string>;
  /** Optional authoritative changed-path inventory relative to accepted dependencies. */
  changedPaths?(): Promise<string[]>;
  dispose(): Promise<void>;
}
export interface WorkspaceBatchResult { results: Json[]; patchHash?: string }
export async function git(cfg: PinnedSwarm, cwd: string, args: string[], signal: AbortSignal, input?: string, maxBytes?: number): Promise<string> {
  const result = await runProcess(cfg.git, cwd, ["--no-pager", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    "-c", "core.autocrlf=false", ...args], signal, cfg.spec.budget.toolTimeoutMs, maxBytes ?? Math.max(cfg.spec.budget.maxPatchBytes * 2, cfg.spec.budget.maxToolOutputBytes), input, cfg.writerContainment, { hostGit: true });
  invariant(result.code === 0, `git ${args[0]} failed: ${result.stderr.slice(-1000)}`);
  return result.stdout;
}
function directSpawned(store: Store, run: string, parent: string): string[] {
  return store.db.prepare("SELECT child FROM spawn_edges WHERE run=? AND parent=? ORDER BY child")
    .all(run, parent).map(r => String(r.child));
}
export function orderedTasks(store: Store, run: string, roots?: string[]): Task[] {
  if (roots?.length === 0) return [];
  const spawned = new Map<string, string[]>();
  for (const edge of roots === undefined ? store.db.prepare(
    "SELECT parent,child FROM spawn_edges WHERE run=? ORDER BY parent,child"
  ).all(run) : []) {
    const list = spawned.get(edge.parent) ?? [];
    list.push(edge.child); spawned.set(edge.parent, list);
  }
  // Independent workers must not scan a 100k-node graph to discover zero parents.
  // Ancestor queries scale with the needed closure, not the whole run.
  const rows = roots === undefined ? store.db.prepare("SELECT id,spec,status,artifact FROM tasks WHERE run=?").all(run) : [];
  const one = store.db.prepare("SELECT id,spec,status,artifact FROM tasks WHERE run=? AND id=?");
  const childrenOf = roots === undefined ? null : store.db.prepare(
    "SELECT child FROM spawn_edges WHERE run=? AND parent=? ORDER BY child");
  const all = new Map(rows.map(r => [r.id, r])); const needed = new Set<string>(); const todo = roots ? [...roots] : rows.map(r => r.id);
  for (let i = 0; i < todo.length; i++) {
    const id = todo[i]; if (needed.has(id)) continue;
    const row = all.get(id) ?? one.get(run, id); invariant(row?.status === "PASS" && row.artifact, `unverified patch dependency ${id}`);
    all.set(id, row); needed.add(id);
    if (childrenOf) spawned.set(id, childrenOf.all(run, id).map(edge => String(edge.child)));
    const task = JSON.parse(row.spec) as Task;
    todo.push(...task.dependencies, ...(spawned.get(id) ?? []));
  }
  const degrees = new Map<string, number>(); const children = new Map<string, string[]>();
  for (const id of needed) {
    const task: Task = JSON.parse(all.get(id)!.spec);
    const dependencies = [...task.dependencies, ...(spawned.get(id) ?? [])];
    degrees.set(id, dependencies.length);
    for (const dep of dependencies) {
      const list = children.get(dep) ?? []; list.push(id); children.set(dep, list);
    }
  }
  const ready = [...needed].filter(id => degrees.get(id) === 0).sort(); const result: Task[] = [];
  for (let i = 0; i < ready.length; i++) {
    const id = ready[i]; result.push(JSON.parse(all.get(id)!.spec));
    for (const child of children.get(id) ?? []) { const n = degrees.get(child)! - 1; degrees.set(child, n); if (!n) ready.push(child); }
  }
  invariant(result.length === needed.size, "invalid patch dependency graph"); return result;
}
export function patchText(store: Store, hash: string, limit: number): string {
  const patch = store.readArtifact(hash); invariant(typeof patch === "string" && Buffer.byteLength(patch) <= limit, "invalid/oversized patch receipt"); return patch;
}
export function readPatchArtifact(store: Store, run: string, id: string): PatchArtifact {
  const row = store.db.prepare("SELECT status,artifact,evidence,spec FROM tasks WHERE run=? AND id=?").get(run, id);
  invariant(row?.status === "PASS", "dependency not accepted");
  invariant(typeof row.evidence === "string" && row.evidence.length > 0, "missing dependency acceptance evidence");
  const execution = store.db.prepare("SELECT recipe,contract FROM runs WHERE id=?").get(run);
  const contract = store.contract();
  invariant(execution?.contract === digest(contract), "dependency run contract drift");
  const task: Task = JSON.parse(row.spec);
  invariant(task.id === id, "dependency task identity mismatch");
  const value = store.readArtifact(row.artifact);
  // Content integrity is not acceptance. Re-bind the artifact to the current
  // task, pinned recipe, verifier, and required checks whenever it is reused.
  validateEvidence(contract, execution.recipe, task, value, store.readArtifact(row.evidence));
  const artifact = value as unknown as PatchArtifact;
  invariant(artifact?.schema === 1 && typeof artifact.patchHash === "string", "dependency is not a swarm patch");
  // A valid wrapper cannot hide a missing/corrupt referenced patch on the
  // cached-integration path, which deliberately does not rebuild a worktree.
  invariant(typeof store.readArtifact(artifact.patchHash) === "string", "dependency patch is not text");
  return artifact;
}
export class LocalGitHands implements Hands {
  readonly batchPolicy = { reads: 4, writes: true };
  private opening: Promise<string> | null = null;
  private temp: string | null = null;
  private path: string | null = null;
  private baseTree: string | null = null;
  private writerUncertain = false;
  private readonly ownedPin?: string;
  readonly store: Store; readonly cfg: PinnedSwarm; readonly c: Capsule; readonly profile: AgentProfile;
  readonly signal: AbortSignal; readonly restore: string | null; readonly roots: string[];
  constructor(store: Store, cfg: PinnedSwarm, c: Capsule, profile: AgentProfile,
    signal: AbortSignal, restore: string | null = null,
    roots: string[] = [...c.task.dependencies, ...directSpawned(store, c.runId, c.task.id)]) {
    this.store = store; this.cfg = cfg; this.c = c; this.profile = profile; this.signal = signal; this.restore = restore; this.roots = roots;
    if (cfg.spec.sharedContractPins) this.ownedPin = pinOwner(store, c.runId, c.task.id);
  }
  async ready(): Promise<string> {
    this.signal.throwIfAborted();
    // Concurrent first reads must share initialization, including dependency
    // patches and restore. A partially prepared path is never readable.
    return this.opening ??= this.prepare();
  }
  async warmup(): Promise<void> { await this.ready(); }
  private get writerContainment() {
    if (this.cfg.spec.sharedContractPins || this.cfg.redWitnesses ||
        this.profile.completionPolicy === "hard-goal-handoff") {
      invariant(this.cfg.writerContainment, "writer containment capability unavailable");
      return this.cfg.writerContainment;
    }
  }
  private recordQuarantine(path: string): void {
    this.store.event("swarm.writer.quarantine", { path, fence: this.c.fence }, this.c.runId, this.c.task.id);
  }
  private async executeInWorktree(command: PinnedCommand, timeout: number): Promise<ProcessResult> {
    try {
      return await runProcess(command, await this.ready(), [], this.signal, timeout,
        this.cfg.spec.budget.maxToolOutputBytes, undefined, this.writerContainment);
    } catch (error) {
      if (error instanceof WriterClosureError) this.writerUncertain = true;
      throw error;
    }
  }
  private async prepare(): Promise<string> {
    const temp = mkdtempSync(join(tmpdir(), "future-swarm-worktree-")); this.temp = temp;
    const path = join(temp, "tree");
    await git(this.cfg, this.cfg.spec.project, ["worktree", "add", "--detach", path, this.cfg.baseCommit], this.signal);
    this.path = path;
    for (const task of orderedTasks(this.store, this.c.runId, this.roots)) {
      const artifact = readPatchArtifact(this.store, this.c.runId, task.id);
      const patch = patchText(this.store, artifact.patchHash, this.cfg.spec.budget.maxPatchBytes);
      if (patch) await git(this.cfg, path, ["apply", "--index", "--whitespace=nowarn", "-"], this.signal, patch);
    }
    this.baseTree = (await git(this.cfg, path, ["write-tree"], this.signal)).trim();
    if (this.restore) {
      const patch = patchText(this.store, this.restore, this.cfg.spec.budget.maxPatchBytes);
      const rebind = this.cfg.spec.sharedContractPins && this.store.db.prepare(
        "SELECT 1 FROM shared_pin_rebind WHERE run=? AND task=? AND delta=?").get(this.c.runId, this.c.task.id, this.restore);
      if (patch) await git(this.cfg, path, ["apply", "--index", ...(rebind ? ["--3way"] : []),
        "--whitespace=nowarn", "-"], this.signal, patch);
    }
    return path;
  }
  async forkTree(): Promise<string> {
    await this.ready();
    return this.baseTree!;
  }
  private protected(path: string): boolean {
    if (this.ownedPin === path && this.c.task.writeScope.length === 1 && this.c.task.writeScope[0] === path &&
        !inScope(path, this.cfg.spec.protectedPaths)) return false;
    return isProtectedWorkspacePath(this.cfg.spec, path) ||
      (!!this.cfg.spec.sharedContractPins && discoveredPin(this.store, this.c, path));
  }
  private async pathFor(path: string, write: boolean): Promise<string> {
    safePath(path);
    const scopes = write ? this.c.task.writeScope : [...this.c.task.writeScope, ...(this.c.task.readScope ?? [])];
    invariant(inScope(path, scopes), "path outside task scope");
    if (write) invariant(!this.protected(path), "protected path");
    const root = await this.ready(); const parts = path.split("/"); let current = root;
    for (const part of parts) {
      current = join(current, part);
      try { invariant(!lstatSync(current).isSymbolicLink(), "symlink access forbidden"); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    }
    return join(root, path);
  }
  private read(path: string): string {
    const stat = lstatSync(path); invariant(stat.isFile() && stat.size <= this.cfg.spec.budget.maxToolOutputBytes, "file too large or not regular");
    const buffer = readFileSync(path); invariant(!buffer.includes(0), "binary file not supported by text tools");
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  }
  private async inventory(scopes: string[], prefix?: string): Promise<string[]> {
    // A parent prefix narrows the authorized scopes without making Git enumerate siblings.
    const paths = prefix === undefined ? scopes : inScope(prefix, scopes) ? [prefix] : scopes.filter(scope => inScope(scope, [prefix]));
    if (paths.length === 0) return [];
    const root = await this.ready();
    return (await git(this.cfg, root, ["--literal-pathspecs", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--",
      ...new Set(paths)], this.signal, undefined, 16 * 1024 * 1024)).split("\0").filter(Boolean);
  }
  async tool(call: Call, sourceScopes?: string[]): Promise<Json> {
    this.signal.throwIfAborted(); invariant(this.profile.tools.includes(call.name as any), "tool not permitted for this agent");
    const a = call.arguments;
    const authority = [...this.c.task.writeScope, ...(this.c.task.readScope ?? [])];
    const scopes = sourceScopes ?? authority;
    if (sourceScopes) for (const path of sourceScopes) {
      safePath(path); invariant(inScope(path, authority), "source scope outside task authority");
    }
    switch (call.name) {
      case "search_files": {
        const args = validateSourceSearch(a, scopes);
        const names = await this.inventory(scopes, args.path);
        const index = this.cfg.spec.retrieval?.index;
        const lookup = index ? this.store.getMeta<RepositoryIndex>(repositoryIndexKey(this.cfg.baseCommit, index)) : null;
        const hints = new Map<string, ReturnType<typeof indexedFile>>();
        let sliceBytes: Buffer | undefined;
        const result = await searchSource(args, names, scopes, this.cfg.spec.budget.maxToolOutputBytes, async (name, maxBytes) => {
          const path = await this.pathFor(name, false), stat = lstatSync(path);
          invariant(stat.isFile() && stat.size <= maxBytes, "search file too large or not regular");
          const content = readSearchFile(path, maxBytes);
          const hint = indexedFile(lookup ?? null, name, content);
          if (hint) hints.set(name, hint);
          if (index?.localSlices && args.path === name && content.length <= 65536) sliceBytes = content;
          return content;
        }, this.signal, this.cfg.spec.budget.toolTimeoutMs, this.cfg.spec.retrieval?.exactPathHints);
        if ((hints.size || sliceBytes) && result && typeof result === "object" && !Array.isArray(result) && Array.isArray(result.matches)) {
          const seen = new Set<string>();
          const symbols: Json[] = [];
          for (const match of result.matches) {
            if (!match || typeof match !== "object" || Array.isArray(match) || typeof match.path !== "string" || seen.has(match.path)) continue;
            const hint = hints.get(match.path);
            if (!hint) continue;
            seen.add(match.path);
            const spans = hint.symbols.filter(span => span.name.toLowerCase().includes(args.query.toLowerCase())).slice(0, 4);
            symbols.push({ path: match.path, provenance: hint.reachable ? "rooted" : "unconfirmed", spans });
            if (symbols.length >= 5) break;
          }
          const match = result.matches.at(-1) as { line?: number } | null;
          const slice = sliceBytes && args.path && Number.isSafeInteger(match?.line) ?
            await localValueSlice(args.path, sliceBytes, args.query, match!.line!) : null;
          const projected = { ...result, ...(symbols.length ? { localization: symbols } : {}), ...(slice ? { slice } : {}) };
          if ((symbols.length || slice) && Buffer.byteLength(canonical(projected)) <= this.cfg.spec.budget.maxToolOutputBytes)
            return projected;
        }
        return result;
      }
      case "list_files": {
        keys(a, [], ["offset", "limit"]); const offset = a.offset ?? 0; const limit = a.limit ?? 100;
        invariant(Number.isSafeInteger(offset) && (offset as number) >= 0 && Number.isSafeInteger(limit) && (limit as number) > 0 && (limit as number) <= 200, "invalid listing range");
        const names = await this.inventory(scopes);
        const files = [...new Set(names)].filter(p => inScope(p, scopes)).sort();
        return { files: files.slice(offset as number, (offset as number) + (limit as number)), total: files.length };
      }
      case "read_file": {
        keys(a, ["path"], ["start", "lines"]); const start = a.start ?? 1; const count = a.lines ?? 100;
        invariant(inScope(a.path as string, scopes), "path outside active source scope");
        invariant(Number.isSafeInteger(start) && (start as number) > 0 && Number.isSafeInteger(count) && (count as number) > 0 && (count as number) <= 300, "invalid line range");
        const text = this.read(await this.pathFor(a.path as string, false)); const lines = text.split("\n");
        return { path: a.path, start, totalLines: lines.length, content: lines.slice((start as number) - 1, (start as number) - 1 + (count as number)).join("\n") };
      }
      case "write_file": case "edit_file": {
        keys(a, call.name === "write_file" ? ["path", "content"] : ["path", "oldText", "newText"]);
        const path = await this.pathFor(a.path as string, true); let content: string;
        if (call.name === "write_file") { invariant(typeof a.content === "string", "content must be text"); content = a.content; }
        else {
          invariant(typeof a.oldText === "string" && a.oldText.length > 0 && typeof a.newText === "string", "invalid literal edit");
          content = this.read(path); const at = content.indexOf(a.oldText);
          invariant(at >= 0 && content.indexOf(a.oldText, at + 1) === -1, "edit requires exactly one match");
          content = content.slice(0, at) + a.newText + content.slice(at + a.oldText.length);
        }
        invariant(!content.includes("\0") && Buffer.byteLength(content) <= this.cfg.spec.budget.maxToolOutputBytes, "file exceeds text budget");
        mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content, "utf8");
        // Explicitly include permitted files even if .gitignore would hide them.
        await git(this.cfg, await this.ready(), ["add", "-f", "--", a.path as string], this.signal);
        return { path: a.path, bytes: Buffer.byteLength(content), changed: true };
      }
      case "delete_file": {
        keys(a, ["path"]); const path = await this.pathFor(a.path as string, true); invariant(lstatSync(path).isFile(), "not a regular file"); unlinkSync(path); return { path: a.path, deleted: true };
      }
      case "run_check": {
        keys(a, ["name"]); invariant(typeof a.name === "string" && workerChecks(this.cfg.spec, this.profile).includes(a.name), "check not permitted");
        return JSON.parse(canonical(await this.check(a.name)));
      }
      case "run_probe": {
        keys(a, ["name", "hypothesis", "falsifyWhen", "negativeControl"]);
        invariant(typeof a.name === "string" && this.profile.probes?.includes(a.name), "probe not permitted");
        const timeout = this.cfg.spec.checks[a.name]?.probeTimeoutMs;
        invariant(timeout !== undefined && timeout <= 2000, "probe deadline missing");
        return JSON.parse(canonical(await this.executeInWorktree(this.cfg.checks[a.name], Math.min(timeout, this.cfg.spec.budget.toolTimeoutMs))));
      }
      default: throw new Error("unknown filesystem tool");
    }
  }
  async check(name: string): Promise<ProcessResult> {
    if (this.cfg.testOverlays?.[name]) {
      const tree = await this.tree();
      const report = await this.isolatedCheck(name, await this.verificationCommit(tree), tree);
      invariant(report.code !== null && !report.error, "test-only check could not execute on the scoped candidate");
      return { code: report.code, stdout: report.stdout, stderr: report.stderr };
    }
    const command = this.cfg.checks[name]; invariant(command, "unknown check");
    return this.executeInWorktree(command, this.cfg.spec.budget.toolTimeoutMs);
  }
  /** Verification only: exploratory run_check remains an ordered tool barrier. */
  async verificationChecks(names: string[], failFast = false): Promise<CheckReport[]> {
    const width = this.cfg.spec.verification?.parallelism ?? 1, reports: CheckReport[] = [];
    for (let i = 0; i < names.length;) {
      this.signal.throwIfAborted(); let end = i;
      if (width > 1) while (end < names.length && this.cfg.spec.checks[names[end]]?.parallelSafe) end++;
      if (end - i < 2) {
        // Preserve the existing single-check path and prerequisite build outputs.
        const name = names[i++]; let report: CheckReport;
        if (this.cfg.spec.checks[name]?.negativeControls || this.cfg.spec.checks[name]?.traceTriage) {
          const tree = await this.tree(), commit = await this.verificationCommit(tree);
          report = await this.auditCheck(await this.isolatedCheck(name, commit, tree), commit, tree);
        } else report = { name, ...await this.check(name) };
        reports.push(report);
        if (failFast && !checkPassed(report)) break;
        continue;
      }
      const tree = await this.tree();
      const commit = await this.verificationCommit(tree);
      const group = await boundedChecks(names.slice(i, end), width, this.signal,
        async name => this.auditCheck(await this.isolatedCheck(name, commit, tree), commit, tree), failFast);
      reports.push(...group); i = end;
      if (failFast && group.some(r => !checkPassed(r))) break;
    }
    return reports;
  }
  async certify(): Promise<{ patchHash: string; tree: string }> {
    const containment = this.writerContainment;
    invariant(containment && !this.writerUncertain, "candidate writer closure was not established");
    try {
      if (containment.kind === "macos_exclusive") {
        const path = await this.ready();
        await serialMacWriter(() => assertMacWorkspaceClosed(containment, path));
      }
      const { patchHash, tree } = await this.snapshotMaterial();
      if (containment.kind === "macos_exclusive") {
        this.store.event("swarm.writer.closed", { tree, patchHash, fence: this.c.fence, policy: digest(containment) },
          this.c.runId, this.c.task.id);
      }
      return { patchHash, tree };
    } catch (error) {
      if (error instanceof WriterClosureError) this.writerUncertain = true;
      throw error;
    }
  }
  async certifiedChecks(tree: string, names: string[], patchHash?: string): Promise<CheckReport[]> {
    if (patchHash !== undefined) {
      const rebuilt = await this.snapshotMaterial();
      invariant(rebuilt.patchHash === patchHash && rebuilt.tree === tree, "candidate is not a canonical scoped delta");
    } else invariant(await this.tree() === tree, "certified candidate tree changed");
    if (!names.length) return [];
    const commit = await this.verificationCommit(tree);
    const check = this.cfg.spec.checks[names[0]];
    if (patchHash !== undefined && names.length === 1 && checkVisibility(this.cfg.spec, names[0]) === "worker_visible" &&
        check.replaySafe && !check.failToPass && !check.negativeControls?.length && !check.traceTriage)
      return [await this.verifyRebuiltWorktree(names[0], commit, tree)];
    return boundedChecks(names, 1, this.signal,
      async name => this.auditCheck(await this.isolatedCheck(name, commit, tree), commit, tree), false);
  }
  /** This entry is limited to the verifier's fresh CAS reconstruction. Give
   * the check the same detached HEAD as a separate verifier worktree. */
  private async verifyRebuiltWorktree(name: string, commit: string, tree: string): Promise<CheckReport> {
    const started = performance.now(), path = await this.ready();
    const report: CheckReport = { name, code: null, stdout: "", stderr: "", isolation: "worktree", tree };
    try {
      await git(this.cfg, path, ["checkout", "--quiet", "--detach", commit], this.signal);
      Object.assign(report, await this.executeInWorktree(this.cfg.checks[name], this.cfg.spec.budget.toolTimeoutMs));
      report.sourceUnchanged = (await this.tree()) === tree;
      const containment = this.writerContainment;
      if (containment?.kind === "macos_exclusive")
        await serialMacWriter(() => assertMacWorkspaceClosed(containment, path));
      if (!report.sourceUnchanged) report.error = "verifier mutated tracked source";
    } catch (error) {
      if (error instanceof WriterClosureError) this.writerUncertain = true;
      if (error instanceof FatalAttemptError) throw error;
      report.error = error instanceof Error ? error.message.slice(0, 2000) : "verification worker error";
    }
    report.elapsedMs = Math.max(0, performance.now() - started);
    return report;
  }
  private async verificationCommit(tree: string): Promise<string> {
    return (await git(this.cfg, await this.ready(), ["-c", "user.name=Future Code Verifier",
      "-c", "user.email=verifier@localhost", "commit-tree", tree, "-p", this.cfg.baseCommit,
      "-m", "Isolated verification snapshot"], this.signal)).trim();
  }
  async reproduceRed(name: string): Promise<RedWitness> {
    const spec = this.cfg.spec.checks[name].failToPass!;
    const base = this.cfg.baseCommit;
    const tree = (await git(this.cfg, this.cfg.spec.project, ["rev-parse", base + "^{tree}"], this.signal)).trim();
    const input = witnessInput(spec, this.cfg.checks[name]);
    const result = await this.isolatedCheck(name, base, tree);
    const diagnostic = redDiagnostic(spec, result);
    invariant(diagnostic !== undefined && input === witnessInput(spec, this.cfg.checks[name]),
      `unresolved fail-to-pass reproduction: ${name}`);
    return { schema: 1, base, input, diagnostic, exitCode: result.code!,
      ...(this.cfg.testOverlays?.[name] ? { overlay: digest(this.cfg.testOverlays[name]) } : {}),
      report: this.store.artifact(JSON.parse(canonical(result))) };
  }
  private async auditCheck(report: CheckReport, commit: string, tree: string): Promise<CheckReport> {
    const check = this.cfg.spec.checks[report.name];
    const spec = check?.failToPass;
    const controlLock = this.cfg.redWitnesses?.[report.name];
    if (spec) {
      report.witnessVerdict = controlLock?.base === this.cfg.baseCommit &&
        controlLock?.input === witnessInput(spec, this.cfg.checks[report.name]) &&
        controlLock?.overlay === (this.cfg.testOverlays?.[report.name] ? digest(this.cfg.testOverlays[report.name]) : undefined) &&
        provesGreen(spec, report) ? "PASS" : "FAIL";
    }
    if (check?.traceTriage && !checkPassed(report)) {
      if (report.trace?.coverage === "COMPLETE") {
        const baseTree = (await git(this.cfg, this.cfg.spec.project, ["rev-parse", this.cfg.baseCommit + "^{tree}"], this.signal)).trim();
        const base = await this.isolatedCheck(report.name, this.cfg.baseCommit, baseTree);
        if (checkPassed(base) && base.trace) {
          const paths = (await git(this.cfg, this.cfg.spec.project, ["diff", "--name-only", "--no-renames", "-z",
            baseTree, tree], this.signal)).split("\0").filter(Boolean);
          report.traceTriage = classifyTrace(base.trace, report.trace, paths,
            { baseTree, tree, command: this.cfg.checks[report.name], tracer: this.cfg.traceRunner,
              env: Object.fromEntries((this.cfg.checks[report.name].envAllow ?? []).map(name => [name, process.env[name] ?? null])) });
        } else {
          report.traceTriage = { disposition: "unresolved", paths: [], identity: digest({ baseTree, tree, check: report.name }) };
        }
      } else {
        report.traceTriage = { disposition: "incomplete", paths: [], identity: digest({ tree, check: report.name, trace: report.trace ?? null }) };
      }
    }
    const controls = check?.negativeControls;
    if (!controls || !checkPassed(report)) return report;
    report.verifierAudit = { verdict: "FAIL", required: controls.length, controls: [] };
    for (const control of controls) {
      this.signal.throwIfAborted();
      const result = await this.isolatedCheck(report.name, commit, tree, control);
      report.verifierAudit.controls.push({ id: control.id, expectedExitCode: control.expectedExitCode, report: result });
      if (result.error || result.code !== control.expectedExitCode || result.sourceUnchanged !== true ||
          (spec && (!controlLock || !sealsRed(spec, result, controlLock)))) return report;
    }
    report.verifierAudit.verdict = "PASS";
    return report;
  }
  private async isolatedCheck(name: string, commit: string, tree: string, control?: VerifierNegativeControl): Promise<CheckReport> {
    const started = performance.now(), temp = mkdtempSync(join(tmpdir(), "future-swarm-verifier-")), path = join(temp, "tree");
    const report: CheckReport = { name, code: null, stdout: "", stderr: "", isolation: "worktree", tree };
    let writerUncertain = false;
    try {
      await git(this.cfg, this.cfg.spec.project, ["worktree", "add", "--detach", path, commit], this.signal);
      const command = this.cfg.checks[name]; invariant(command, "unknown check");
      let expectedTree = tree;
      if (control) {
        for (const edit of control.edits) {
          safePath(edit.path); invariant(!isProtectedWorkspacePath(this.cfg.spec, edit.path), "protected control path");
          let target = path;
          for (const part of edit.path.split("/")) {
            target = join(target, part); invariant(!lstatSync(target).isSymbolicLink(), "symlink control path forbidden");
          }
          invariant(lstatSync(target).isFile(), "control requires a regular tracked file");
          await git(this.cfg, path, ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", edit.path], this.signal);
          writeFileSync(target, edit.content, "utf8");
        }
        await git(this.cfg, path, ["add", "-A", "--", "."], this.signal);
        expectedTree = (await git(this.cfg, path, ["write-tree"], this.signal)).trim();
        invariant(expectedTree !== tree, "negative control did not mutate candidate");
        report.tree = expectedTree;
      }
      const overlay = this.cfg.testOverlays?.[name] ?? [];
      if (overlay.length) {
        for (const edit of overlay) {
          let target = path;
          for (const part of edit.target.split("/")) {
            target = join(target, part);
            try { invariant(!lstatSync(target).isSymbolicLink(), "symlink in verifier overlay"); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
          }
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, edit.content, "utf8");
          await git(this.cfg, path, ["--literal-pathspecs", "add", "-f", "--", edit.target], this.signal);
        }
        expectedTree = (await git(this.cfg, path, ["write-tree"], this.signal)).trim();
      }
      const trace = !control && this.cfg.spec.checks[name].traceTriage;
      const runner = trace && this.cfg.traceRunner;
      const output = join(temp, "check.strace");
      const checked = runner ? { ...command, argv: [...runner.argv, ...traceArgs, "-o", output, "--", ...command.argv],
        pins: [...runner.pins, ...command.pins] } : command;
      Object.assign(report, await runProcess(checked, path, [], this.signal,
        this.cfg.spec.budget.toolTimeoutMs, this.cfg.spec.budget.maxToolOutputBytes, undefined, this.writerContainment,
        runner ? { scratch: temp } : undefined));
      if (trace) {
        try {
          report.trace = runner && lstatSync(output).size <= traceBudget ? parseCheckTrace(readFileSync(output, "utf8"), path) :
            incompleteTrace(runner ? "trace output budget" : "trace runner unavailable");
        } catch { report.trace = incompleteTrace("trace output unavailable"); }
      }
      await git(this.cfg, path, ["add", "-A", "--", "."], this.signal);
      report.sourceUnchanged = (await git(this.cfg, path, ["write-tree"], this.signal)).trim() === expectedTree;
      const containment = this.writerContainment;
      if (containment?.kind === "macos_exclusive")
        await serialMacWriter(() => assertMacWorkspaceClosed(containment, path));
      if (!report.sourceUnchanged) report.error = "verifier mutated tracked source";
    } catch (e) {
      if (e instanceof WriterClosureError) writerUncertain = true;
      if (e instanceof FatalAttemptError) throw e;
      report.error = e instanceof Error ? e.message.slice(0, 2000) : "verification worker error";
    } finally {
      // A check has settled (and its process group has been killed on abort)
      // before cleanup. Use an independent deadline even after parent abort.
      if (writerUncertain) this.recordQuarantine(path);
      else try {
        await git(this.cfg, this.cfg.spec.project, ["worktree", "remove", "--force", path], AbortSignal.timeout(10000));
        rmSync(temp, { recursive: true, force: true });
      } catch {
        // Preserve an orphan for inspection; never touch the user's checkout.
        report.error ??= "verification worktree cleanup failed";
      }
      report.elapsedMs = Math.max(0, performance.now() - started);
    }
    return report;
  }
  async tree(): Promise<string> {
    const path = await this.ready(); await git(this.cfg, path, ["add", "-A", "--", "."], this.signal);
    return (await git(this.cfg, path, ["write-tree"], this.signal)).trim();
  }
  /** Never infer affected source paths from human-readable Git diff headers. */
  async changedPaths(): Promise<string[]> {
    const path = await this.ready(); await this.tree();
    const names = (await git(this.cfg, path, ["diff", "--cached", "--no-renames", "--name-only", "-z", this.baseTree!], this.signal))
      .split("\0").filter(Boolean);
    for (const name of names) safePath(name);
    return names;
  }
  /** Host staging from the last durable patch. Rename endpoints stay together. */
  async partition(protectedPaths: string[]): Promise<{ fork: string; kept: string; evicted: { paths: string[]; patch: string }[] }> {
    const path = await this.ready();
    await this.tree();
    const raw = (await git(this.cfg, path, ["diff", "--cached", "--name-status", "-M", "-z", this.baseTree!], this.signal))
      .split("\0").filter(Boolean);
    const keptPaths: string[] = [];
    const evicted = [];
    const difference = async (names: string[]) => this.store.artifact(names.length ?
      await git(this.cfg, path, ["--literal-pathspecs", "diff", "--cached", "--no-ext-diff", "--no-renames",
        "--binary", this.baseTree!, "--", ...names], this.signal) : "");
    for (let i = 0; i < raw.length;) {
      const action = raw[i++]!;
      const end = i + (action.startsWith("R") ? 2 : 1);
      const changed = raw.slice(i, end);
      i = end;
      invariant(changed.length > 0 && /^[AMDRT]/.test(action), "unrecognized staged pin delta");
      for (const file of changed) {
        safePath(file);
        invariant(inScope(file, this.c.task.writeScope), "pin recovery patch exceeds recorded scope");
      }
      if (changed.some(file => protectedPaths.includes(file)))
        evicted.push({ paths: changed, patch: await difference(changed) });
      else keptPaths.push(...changed);
    }
    return { fork: this.baseTree!, kept: await difference(keptPaths), evicted };
  }
  async snapshot(): Promise<string> {
    return (await this.snapshotMaterial()).patchHash;
  }
  private async snapshotMaterial(): Promise<CertifiedCandidate> {
    const path = await this.ready(), tree = await this.tree();
    const names = (await git(this.cfg, path, ["diff", "--cached", "--no-renames", "--name-only", "-z", this.baseTree!], this.signal)).split("\0").filter(Boolean);
    for (const name of names) {
      safePath(name); invariant(inScope(name, this.c.task.writeScope) && !this.protected(name), `patch scope violation: ${name}`);
      // A trusted check could have created a symlink; never accept it silently.
      try { invariant(!lstatSync(join(path, name)).isSymbolicLink(), "symlink patch forbidden"); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    }
    const fixed = recipeEdits(this.store, this.cfg, this.c.task);
    if (fixed?.length) {
      invariant(names.every(name => fixed.some(edit => edit.path === name)), "recipe effect exceeds the declared slot paths");
      for (const edit of fixed) {
        const name = await this.pathFor(edit.path, false);
        invariant(readFileSync(name).equals(Buffer.from(edit.text)), "recipe slot differs from its approved typed variant");
      }
    }
    const patch = await git(this.cfg, path, ["diff", "--cached", "--no-ext-diff", "--no-renames", "--binary", this.baseTree!], this.signal);
    invariant(Buffer.byteLength(patch) <= this.cfg.spec.budget.maxPatchBytes, "patch exceeds budget");
    return { tree, patchHash: this.store.artifact(patch) };
  }
  async dispose(): Promise<void> {
    if (this.opening) try { await this.opening; } catch { /* Clean a failed preparation too. */ }
    if (!this.temp) return;
    const temp = this.temp; const path = this.path; this.temp = null; this.path = null;
    if (this.writerUncertain) {
      this.recordQuarantine(path ?? temp);
      return;
    }
    if (path) try { await git(this.cfg, this.cfg.spec.project, ["worktree", "remove", "--force", path], AbortSignal.timeout(10000)); }
    catch { /* Preserve an orphan for inspection; never clean the user's checkout. */ return; }
    rmSync(temp, { recursive: true, force: true });
  }
}
export async function verifyPatch(store: Store, cfg: PinnedSwarm, c: Capsule, artifact: Json, signal: AbortSignal): Promise<Verification> {
  const result = artifact as unknown as PatchArtifact;
  invariant(result?.schema === 1 && typeof result.patchHash === "string", "invalid patch artifact");
  const profile = cfg.spec.agents[c.task.agent ?? cfg.spec.defaultAgent];
  const hands = new LocalGitHands(store, cfg, c, profile, signal, result.patchHash);
  const checks: Verification["checks"] = []; const details: unknown[] = [];
  try {
    // Reconstruct independently, then compare the exact delta and its scope.
    invariant(await hands.snapshot() === result.patchHash, "candidate patch is not a canonical scoped delta");
    checks.push({ id: "scope", verdict: "PASS" }); const before = await hands.tree(); let good = true;
    const reports = await hands.verificationChecks(profile.checks); details.push(...reports);
    if (reports.some(report => !checkPassed(report))) good = false;
    if (await hands.tree() !== before) { good = false; details.push({ error: "verifier mutated tracked source" }); }
    const receipt = store.artifact(JSON.parse(canonical(details)));
    checks.push({ id: "behavior", verdict: good ? "PASS" : "FAIL", detail: receipt });
  } catch (e) {
    signal.throwIfAborted(); checks.push({ id: checks.length ? "behavior" : "scope", verdict: "FAIL", detail: e instanceof Error ? e.message.slice(0, 2000) : "verification error" });
  } finally { await hands.dispose(); }
  return { artifactHash: digest(artifact), checks, measurement: { tokens: 0, costUsd: 0 } };
}

/** Trusted host injection point. Remote/container backends must implement BOTH
 * execution and independent verification, with their identity pinned in cfg. */
export interface HandsBackend {
  id: string;
  open(store: Store, cfg: PinnedSwarm, c: Capsule, profile: AgentProfile, signal: AbortSignal, restore: string | null): Hands;
  verify(store: Store, cfg: PinnedSwarm, c: Capsule, artifact: Json, signal: AbortSignal): Promise<Verification>;
  verifyCertified?(store: Store, cfg: PinnedSwarm, c: Capsule, candidate: CertifiedCandidate,
    names: string[], signal: AbortSignal): Promise<CheckReport[]>;
}
export interface CertifiedCandidate { patchHash: string; tree: string }
export const localGitBackend: HandsBackend = {
  id: "local-git-posix-v1",
  open: (store, cfg, c, profile, signal, restore) => new LocalGitHands(store, cfg, c, profile, signal, restore),
  verify: verifyPatch,
  async verifyCertified(store, cfg, c, candidate, names, signal) {
    const profile = cfg.spec.agents[c.task.agent ?? cfg.spec.defaultAgent];
    const hands = new LocalGitHands(store, cfg, c, profile, signal, candidate.patchHash);
    try {
      return await hands.certifiedChecks(candidate.tree, names, candidate.patchHash);
    } finally { await hands.dispose(); }
  },
};
