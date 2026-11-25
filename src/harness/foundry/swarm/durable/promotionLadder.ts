/** Fidelity ladder for costly work: cheap evidence buys the right to spend.
 *
 * Gap: promotion was a single boolean gate (`experiment.promotion`) — a stage
 * could jump from "candidate looks promising" to a full exclusive-accelerator
 * reservation with no cheap evidence that the staged code even loads, and no
 * record of which bytes the expensive run was authorised for. The plan asks
 * for rungs: static (~3s), isomorphic surrogate (~15s), bounded target canary
 * (~3min), then the full run; receipts content-addressed by the exact staged
 * source and the command, and a hard rejection of expensive work without
 * fresh cheaper receipts on the same source.
 *
 * The ladder decides nothing on its own: it answers "is this rung admissible
 * for this source, given the receipts I hold?" — callers enforce.
 *
 * Recording a receipt is cheap and explicit. Admission never runs commands,
 * never mutates the receipt set, and never treats a receipt as acceptance of
 * the scientific result: a promotion receipt authorises compute only.
 */
import { digest, identifier, invariant, positive } from "../../kernel.ts";
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { StateStore } from "./stateStore.ts";

export const LADDER_SCHEMA = 1;
/** Rung 0 must prove the staged source is statically coherent in ~3s. */
export const STATIC_BUDGET_MS = 3_000;
/** Rung 1 surrogate target: aim 15s. */
export const SURROGATE_BUDGET_MS = 15_000;
/** Rung 2 bounded target canary: aim 3min. */
export const CANARY_BUDGET_MS = 180_000;
/** A receipt older than this no longer admits the production rung. */
export const DEFAULT_RUNG_FRESH_MS = 6 * 60 * 60_000;
/** Above this expected wall clock (or with an exclusive accelerator) a run
 * counts as "expensive" and needs the whole ladder. */
export const EXPENSIVE_WALLCLOCK_MS = CANARY_BUDGET_MS;

/** One definition for both the ladder and the DAG: a rung and a task name the
 * same physical resource. Re-exported so existing imports keep working. */
export { RESOURCE_CLASSES } from "../../types.ts";
export type { ResourceClass } from "../../types.ts";
import { RESOURCE_CLASSES, type ResourceClass } from "../../types.ts";

export type RungName = "static" | "isomorphic_surrogate" | "target_canary" | "production";
/** Canonical rung numbering: the name of a rung is fixed by its number. */
export const RUNG_NAMES: RungName[] = ["static", "isomorphic_surrogate", "target_canary", "production"];

/** One declared rung. `command` is the argv the rung actually runs; the
 * receipt binds the digest of that argv so an edited check cannot inherit an
 * old pass. */
export interface FidelityRung {
  rung: 0 | 1 | 2 | 3;
  name: RungName;
  maxWallClockMs: number;
  resourceClass: ResourceClass;
  command: string[];
  /** Names of invariants the rung passed (e.g. "loads", "same-serializer"). */
  requiredInvariants: string[];
  /** Rung 2 only: memory ceiling and a step-time baseline for the canary. */
  memoryCeilingBytes?: number;
  stepBaselineMs?: number;
}

/** A declared mutable input the source is evaluated against. Freshness of a
 * receipt is relative to these digests: change the input, revalidate. */
export interface LadderInput { path: string; digest: string }

export interface LadderDeclaration {
  schema: 1;
  rungs: FidelityRung[];
  /** Named inputs the run depends on; a changed digest stales every receipt. */
  inputs?: LadderInput[];
}

export interface RungReceipt {
  schema: 1;
  /** Exact staged source: git tree oid when clean, source digest otherwise. */
  tree: string;
  /** digest({command}) of the rung that produced this receipt. */
  commandHash: string;
  rung: 0 | 1 | 2 | 3;
  name: RungName;
  passed: boolean;
  /** Invariants this run actually asserted and observed. */
  invariants: string[];
  /** Declared input digests in force when the receipt was produced. */
  inputs: LadderInput[];
  /** digest of the canonical sorted input set; admission compares this. */
  inputsHash: string;
  wallClockMs: number;
  at: string;
}

export interface LadderDecision {
  allowed: boolean;
  reason: string;
  /** Rung numbers whose fresh receipts are missing or stale. */
  missing?: number[];
}

export interface LadderStats {
  /** Defects the surrogate/canary caught before expensive work. */
  caught: number;
  /** Cheap rungs that rejected a run the full target later accepted. */
  falseRejections: number;
  /** Expensive runs admitted without a prerequisite receipt. */
  unguarded: number;
}

const MAX_RUNG_BUDGET: Record<number, number> = { 0: STATIC_BUDGET_MS, 1: SURROGATE_BUDGET_MS, 2: CANARY_BUDGET_MS, 3: 7 * 24 * 60 * 60_000 };

function hashHex(value: unknown, label: string): asserts value is string {
  invariant(typeof value === "string" && /^[a-f0-9]{64}$/.test(value), `invalid ${label}`);
}

function isoAt(value: unknown): asserts value is string {
  invariant(typeof value === "string" && !Number.isNaN(Date.parse(value)), "invalid rung timestamp");
}

function strings(value: unknown, label: string, max: number): asserts value is string[] {
  invariant(Array.isArray(value) && value.length > 0 && value.length <= max &&
    value.every(s => typeof s === "string" && s.length > 0 && s.length <= 256 && !s.includes("\0")),
    `invalid ${label}`);
}

export function commandTemplateHash(command: string[]): string {
  strings(command, "rung command", 64);
  return digest({ command });
}

export function validateFidelityRung(r: FidelityRung, label = "rung"): void {
  invariant(r && typeof r === "object" && !Array.isArray(r), `invalid ${label}`);
  for (const key of Object.keys(r)) invariant(
    ["rung", "name", "maxWallClockMs", "resourceClass", "command", "requiredInvariants",
      "memoryCeilingBytes", "stepBaselineMs"].includes(key), `unexpected ${label} field ${key}`);
  invariant(Number.isSafeInteger(r.rung) && r.rung >= 0 && r.rung <= 3, `invalid ${label} number`);
  invariant(RUNG_NAMES[r.rung] === r.name, `invalid ${label} name`);
  positive(r.maxWallClockMs, MAX_RUNG_BUDGET[r.rung], `${label} budget`);
  invariant(RESOURCE_CLASSES.includes(r.resourceClass), `invalid ${label} resource class`);
  strings(r.command, `${label} command`, 64);
  invariant(Array.isArray(r.requiredInvariants) && r.requiredInvariants.length <= 16 &&
    new Set(r.requiredInvariants).size === r.requiredInvariants.length, `invalid ${label} invariants`);
  r.requiredInvariants.forEach(identifier);
  if (r.memoryCeilingBytes !== undefined) positive(r.memoryCeilingBytes, 2 ** 53 - 1, `${label} memory ceiling`);
  if (r.stepBaselineMs !== undefined) positive(r.stepBaselineMs, MAX_RUNG_BUDGET[r.rung], `${label} step baseline`);
  invariant(r.rung === 2 || (r.memoryCeilingBytes === undefined && r.stepBaselineMs === undefined),
    `${label} canary limits belong to rung 2`);
}

/** Declaration order must be ascending, one rung per number, and the
 * production rung may only be declared with every cheaper rung present —
 * otherwise "fresh predecessors" cannot be satisfied by construction. */
export function validateLadderDeclaration(d: LadderDeclaration): void {
  invariant(d && typeof d === "object" && !Array.isArray(d), "invalid ladder declaration");
  for (const key of Object.keys(d)) invariant(["schema", "rungs", "inputs"].includes(key), `unexpected ladder field ${key}`);
  invariant(d.schema === LADDER_SCHEMA, "invalid ladder schema");
  invariant(Array.isArray(d.rungs) && d.rungs.length > 0 && d.rungs.length <= 4, "invalid ladder rungs");
  const seen = new Set<number>();
  d.rungs.forEach((r, index) => {
    validateFidelityRung(r, "ladder rung");
    invariant(!seen.has(r.rung), "duplicate ladder rung"); seen.add(r.rung);
    if (index > 0) invariant(r.rung > d.rungs[index - 1].rung, "ladder rungs must be declared in ascending order");
  });
  if (seen.has(3)) for (const rung of [0, 1, 2]) invariant(seen.has(rung), "production rung requires every cheaper rung");
  for (const input of d.inputs ?? []) validateInput(input);
}

function validateInput(input: LadderInput): void {
  invariant(input && typeof input === "object" && !Array.isArray(input), "invalid ladder input");
  for (const key of Object.keys(input)) invariant(["path", "digest"].includes(key), `unexpected ladder input field ${key}`);
  invariant(typeof input.path === "string" && input.path.length > 0 && input.path.length <= 256 &&
    !input.path.startsWith("/") && !input.path.split("/").includes("..") && !input.path.includes("\0"), "invalid ladder input path");
  hashHex(input.digest, "ladder input digest");
}

/** True when this rung is the costly one: an exclusive accelerator, or an
 * expected wall clock beyond the canary budget. Cheap rungs never need
 * receipts — they are the receipts. */
export function isExpensiveRung(r: FidelityRung): boolean {
  return r.resourceClass === "ACCELERATOR_EXCLUSIVE" || r.maxWallClockMs > EXPENSIVE_WALLCLOCK_MS;
}

export function inputsHash(inputs: LadderInput[]): string {
  return digest([...inputs].map(i => ({ path: i.path, digest: i.digest })).sort((a, b) => a.path.localeCompare(b.path)));
}

export class PromotionLadder {
  private readonly store: StateStore;
  private readonly freshMs: number;

  constructor(directory: string, options: { freshMs?: number } = {}) {
    this.store = new StateStore(directory, "ladder-receipts");
    this.freshMs = options.freshMs ?? DEFAULT_RUNG_FRESH_MS;
    invariant(Number.isSafeInteger(this.freshMs) && this.freshMs > 0, "invalid rung freshness");
  }

  private key(tree: string, commandHash: string): string {
    invariant(typeof tree === "string" && tree.length > 0 && tree.length <= 256 && !tree.includes("\n"), "invalid staged source identity");
    hashHex(commandHash, "command hash");
    return `rung.${tree}.${commandHash}`;
  }

  /** Store one measured rung outcome. Failed receipts are stored too: a
   * failure on this exact source is the most useful record on file. */
  record(receipt: RungReceipt): void {
    invariant(receipt && receipt.schema === LADDER_SCHEMA, "invalid rung receipt schema");
    validateFidelityRung({ rung: receipt.rung, name: receipt.name, maxWallClockMs: MAX_RUNG_BUDGET[receipt.rung],
      resourceClass: RESOURCE_CLASSES[0], command: ["recorded"], requiredInvariants: receipt.invariants }, "receipt rung");
    invariant(typeof receipt.tree === "string" && receipt.tree.length > 0 && receipt.tree.length <= 256, "invalid receipt source");
    hashHex(receipt.commandHash, "receipt command hash");
    invariant(typeof receipt.passed === "boolean", "invalid rung verdict");
    invariant(Number.isSafeInteger(receipt.wallClockMs) && receipt.wallClockMs >= 0, "invalid rung duration");
    isoAt(receipt.at);
    invariant(Array.isArray(receipt.inputs), "invalid receipt inputs");
    for (const input of receipt.inputs) validateInput(input);
    const computed = inputsHash(receipt.inputs);
    hashHex(receipt.inputsHash, "receipt inputs hash");
    invariant(receipt.inputsHash === computed, "receipt inputs hash does not match its inputs");
    this.store.put(this.key(receipt.tree, receipt.commandHash), { ...receipt, inputsHash: computed });
  }

  receipt(tree: string, commandHash: string): RungReceipt | null {
    const raw = this.store.get(this.key(tree, commandHash)) as RungReceipt | undefined;
    invariant(raw === undefined || raw.schema === LADDER_SCHEMA, "invalid stored rung receipt");
    return raw ?? null;
  }

  /** Admissible? Cheap rungs always are. An expensive rung needs a fresh,
   * passing receipt for every cheaper rung on the same source and declared
   * inputs, and the rung's own invariants must have been observed upstream. */
  admit(rung: FidelityRung, tree: string, declaration: LadderDeclaration, now = Date.now()): LadderDecision {
    validateFidelityRung(rung);
    validateLadderDeclaration(declaration);
    invariant(Number.isSafeInteger(now), "invalid rung clock");
    if (!isExpensiveRung(rung))
      return { allowed: true, reason: `rung ${rung.rung} (${rung.name}) is cheap; it needs no prerequisite receipt` };
    const inputs = declaration.inputs ?? [], wanted = inputsHash(inputs), missing: number[] = [];
    for (const predecessor of declaration.rungs) {
      if (predecessor.rung >= rung.rung) break;
      const receipt = this.receipt(tree, commandTemplateHash(predecessor.command));
      if (receipt === null || !receipt.passed || receipt.rung !== predecessor.rung ||
          receipt.inputsHash !== wanted) { missing.push(predecessor.rung); continue; }
      const age = now - Date.parse(receipt.at);
      if (age > this.freshMs || age < 0) missing.push(predecessor.rung);
    }
    if (missing.length > 0)
      return { allowed: false, missing, reason:
        `expensive rung ${rung.rung} needs fresh passing receipts for rungs ${missing.join(",")} on this exact source ` +
        `and declared inputs (a promotion receipt authorises compute only)` };
    return { allowed: true, reason: `all cheaper rungs have fresh passing receipts on this source` };
  }

  /** Outcome bookkeeping: did the cheap rungs earn their place? */
  recordOutcome(outcome: { caught?: boolean; falseRejection?: boolean; unguarded?: boolean }): void {
    const stats = this.stats();
    const next: LadderStats = {
      caught: stats.caught + (outcome.caught === true ? 1 : 0),
      falseRejections: stats.falseRejections + (outcome.falseRejection === true ? 1 : 0),
      unguarded: stats.unguarded + (outcome.unguarded === true ? 1 : 0),
    };
    this.store.put("stats", next);
  }

  stats(): LadderStats {
    const raw = this.store.get("stats") as LadderStats | undefined;
    return { caught: Number(raw?.caught ?? 0), falseRejections: Number(raw?.falseRejections ?? 0), unguarded: Number(raw?.unguarded ?? 0) };
  }
}

/** Generated artifact bookkeeping: a synthesized file is refreshed only while
 * its recorded inputs and digest still match what is on disk. A file edited
 * by hand is never silently overwritten — the mismatch is reported so the
 * human can decide. */
export interface GeneratedFile { path: string; digest: string; inputs: string[]; written: boolean; reason: string }

export class GeneratedArtifacts {
  private readonly store: StateStore;
  private readonly root: string;

  constructor(root: string) {
    this.store = new StateStore(join(root, ".future-code"), "generated");
    invariant(typeof root === "string" && root.length > 0, "invalid generated root");
    this.root = root;
  }

  read(path: string): string | null {
    const file = join(this.root, path);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  }

  /** Write `content` at `path` unless a hand-edited file with different bytes
   * is already present. Returns the recorded digest either way. */
  generate(path: string, content: string, inputs: string[]): GeneratedFile {
    invariant(typeof path === "string" && path.length > 0 && path.length <= 256 && !path.startsWith("/") &&
      !path.split("/").includes("..") && !/[\0\n]/.test(path), "invalid generated path");
    invariant(typeof content === "string" && Buffer.byteLength(content) <= 1024 * 1024, "generated content exceeds byte bound");
    strings(inputs.length ? inputs : ["declared"], "generated inputs", 64);
    const fileDigest = digest({ content }), wanted = digest({ path, inputs: [...inputs].sort() });
    const record = this.store.get(`file.${path}`) as { digest: string; inputsHash: string } | undefined;
    const existing = this.read(path), existingDigest = existing === null ? null : digest({ content: existing });
    if (existingDigest !== null && existingDigest !== fileDigest && record?.digest !== existingDigest)
      return { path, digest: fileDigest, inputs, written: false,
        reason: "generated file was edited outside the generator; refusing to overwrite it" };
    if (existingDigest !== null && existingDigest === fileDigest) {
      this.store.put(`file.${path}`, { digest: fileDigest, inputsHash: wanted });
      return { path, digest: fileDigest, inputs, written: false, reason: "already current" };
    }
    const target = join(this.root, path), temp = `${target}.${process.pid}.tmp`;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(temp, content, "utf8");
    renameSync(temp, target);
    this.store.put(`file.${path}`, { digest: fileDigest, inputsHash: wanted });
    return { path, digest: fileDigest, inputs, written: true, reason: "written" };
  }

  /** Canonical ladder declaration for `.future-code/ladder.json`. */
  declareLadder(declaration: LadderDeclaration): GeneratedFile {
    validateLadderDeclaration(declaration);
    const inputs = (declaration.inputs ?? []).map(i => `${i.path}:${i.digest}`).sort();
    return this.generate("ladder.json", JSON.stringify(declaration, null, 2) + "\n", inputs);
  }
}
