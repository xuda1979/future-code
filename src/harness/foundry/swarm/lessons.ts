/** Scoped lesson ledger: append-only, deduplicated, injection by file scope
 * and error signature, and promotion of repeat lessons to hard pre-flight
 * gates. Domain-free: every lesson is project-authored data; this module
 * only provides the generic mechanics (glob matching, regex signatures,
 * hit counting, ledger compaction).
 *
 * No scheduler, no background LLM, no network, no acceptance authority. */
import { canonical, digest, invariant } from "../kernel.ts";
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export const LESSON_SCHEMA = 1;
/** A lesson whose hit_count reaches this value must graduate from prompt
 * reminder to a deterministic gate (nonzero exit code cannot be ignored). */
export const GATE_PROMOTION_HITS = 2;
const MAX_LEDGER_BYTES = 512 * 1024;
const MAX_LESSONS = 512;
const MAX_INJECT = 5;

export type LessonCategory = "failure" | "procedure" | "constraint" | "dead_end";

export interface Lesson {
  id: string;
  category: LessonCategory;
  /** Glob patterns matched against the file path being edited/read. */
  scopeGlobs: string[];
  /** Regex source matched against tool error output for targeted injection. */
  errorSignature?: string;
  rootCause: string;
  invariantRule: string;
  /** Executable check that must pass before the gated action runs. */
  verifyCmd?: string;
  hitCount: number;
  /** priority 0 = highest (human interventions); lessons sort by it. */
  priority: number;
  source: "distilled" | "intervention" | "human" | "experiment";
  createdAt: string;
}

export interface DistillInput {
  /** Failing command or error signature that started the episode. */
  failureSignature: string;
  /** Files touched between the failing run and the passing verification. */
  changedFiles: string[];
  /** The passing verification receipt (command + exit status). */
  passingReceipt: string;
  rootCause: string;
  invariantRule: string;
  verifyCmd?: string;
  scopeGlobs: string[];
  category?: LessonCategory;
}

export function globToRegExp(pattern: string): RegExp {
  invariant(typeof pattern === "string" && pattern.length > 0 && pattern.length <= 256,
    "invalid scope glob");
  invariant(!pattern.includes("\0") && !pattern.includes(".."), "unsafe scope glob");
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*") {
      // ** matches across separators; * within a segment.
      if (pattern[i + 1] === "*") { source += ".*"; i++; }
      else source += "[^/]*";
    } else if (c === "?") source += "[^/]";
    else if (c === ".") source += "\\.";
    else source += c.replace(/[\\^$+(){}[\]|]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

export function scopeMatches(globs: string[], path: string): boolean {
  invariant(Array.isArray(globs) && globs.length > 0 && globs.length <= 16, "invalid scope globs");
  invariant(typeof path === "string" && path.length > 0, "invalid path");
  return globs.some(g => globToRegExp(g).test(path));
}

export function signatureMatches(signature: string | undefined, errorText: string): boolean {
  if (signature === undefined) return false;
  try { return new RegExp(signature).test(errorText); }
  catch { return false; }
}

/** Distill a (failure, git diff, passing receipt) triple into a lesson.
 * The diff between the broken run and the passing run IS the ground truth. */
export function distillLesson(input: DistillInput, existing: Lesson[]): Lesson | null {
  const fields: [keyof DistillInput, boolean][] = [["failureSignature", true], ["changedFiles", true],
    ["passingReceipt", true], ["rootCause", true], ["invariantRule", true], ["scopeGlobs", true]];
  for (const [key, required] of fields) {
    const value = input[key];
    invariant(value !== undefined || !required, `distill input missing ${String(key)}`);
    if (required && typeof value === "string")
      invariant(value.trim().length > 0 && value.length <= 2048, `invalid distill ${String(key)}`);
  }
  invariant(Array.isArray(input.scopeGlobs) && input.scopeGlobs.length > 0 && input.scopeGlobs.length <= 16,
    "invalid distill scope");
  invariant(input.changedFiles.every(f => typeof f === "string" && f.length > 0 && f.length <= 512),
    "invalid changed files");
  invariant(input.category === undefined || ["failure", "procedure", "constraint", "dead_end"].includes(input.category),
    "invalid distill category");
  const identity = digest(canonical({
    s: input.failureSignature, r: input.rootCause, i: input.invariantRule, g: input.scopeGlobs,
  }));
  const id = `lesson-${identity.slice(0, 12)}`;
  const duplicate = existing.find(l => l.id === id);
  if (duplicate) {
    // Same failure+fix seen again: signal the caller to strengthen (recordHit),
    // never duplicate the entry and never mutate caller-owned objects here.
    return null;
  }
  const lesson: Lesson = {
    id,
    category: input.category ?? "failure",
    scopeGlobs: input.scopeGlobs,
    rootCause: input.rootCause,
    invariantRule: input.invariantRule,
    hitCount: 1,
    priority: 1,
    source: "distilled",
    createdAt: new Date().toISOString(),
  };
  if (input.failureSignature.length <= 256) lesson.errorSignature = input.failureSignature;
  if (input.verifyCmd !== undefined) lesson.verifyCmd = input.verifyCmd;
  return lesson;
}

/** Human interventions are priority-0: never give the same correction twice. */
export function interventionLesson(input: Omit<DistillInput, "category"> & { id?: string }, existing: Lesson[]): Lesson {
  const lesson = distillLesson({ ...input, category: "constraint" }, existing);
  if (lesson === null) {
    const identity = digest(canonical({ s: input.failureSignature, r: input.rootCause,
      i: input.invariantRule, g: input.scopeGlobs }));
    const existingLesson = existing.find(l => l.id === `lesson-${identity.slice(0, 12)}`)!;
    existingLesson.priority = 0;
    existingLesson.hitCount += 1;
    return existingLesson;
  }
  lesson.priority = 0;
  lesson.source = "intervention";
  return lesson;
}

export class LessonLedger {
  private lessons: Lesson[] = [];
  private readonly path: string;
  constructor(path: string) {
    this.path = path;
    if (existsSync(path)) {
      const raw = readFileSync(path, "utf8");
      invariant(Buffer.byteLength(raw) <= MAX_LEDGER_BYTES, "lesson ledger exceeds byte bound");
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        const parsed = JSON.parse(line) as Lesson;
        validateLesson(parsed);
        this.lessons.push(parsed);
      }
      invariant(this.lessons.length <= MAX_LESSONS, "lesson ledger exceeds entry bound");
    }
  }

  append(lesson: Lesson): void {
    validateLesson(lesson);
    invariant(!this.lessons.some(l => l.id === lesson.id), "duplicate lesson id");
    this.lessons.push(lesson);
    this.persist();
  }

  update(lesson: Lesson): void {
    validateLesson(lesson);
    const index = this.lessons.findIndex(l => l.id === lesson.id);
    invariant(index >= 0, "unknown lesson");
    this.lessons[index] = lesson;
    this.persist();
  }

  all(): readonly Lesson[] { return this.lessons; }

  /** Top 3-5 lessons matching a file scope and/or error text, by priority then hits. */
  inject(filePath?: string, errorText?: string, limit = MAX_INJECT): Lesson[] {
    invariant(limit > 0 && limit <= 8, "invalid inject limit");
    const scored = this.lessons
      .filter(l => (filePath !== undefined && scopeMatches(l.scopeGlobs, filePath))
        || (errorText !== undefined && signatureMatches(l.errorSignature, errorText)))
      .sort((a, b) => a.priority - b.priority || b.hitCount - a.hitCount)
      .slice(0, limit);
    return scored;
  }

  /** Lessons whose hit_count reached the promotion threshold become hard gates. */
  gateLessons(): Lesson[] {
    return this.lessons.filter(l => l.hitCount >= GATE_PROMOTION_HITS && l.verifyCmd !== undefined);
  }

  /** Dead-end registry: negative experimental verdicts to query before launch. */
  deadEnds(): Lesson[] { return this.lessons.filter(l => l.category === "dead_end"); }

  recordHit(id: string): Lesson | undefined {
    const lesson = this.lessons.find(l => l.id === id);
    if (lesson === undefined) return undefined;
    lesson.hitCount += 1;
    this.persist();
    return lesson;
  }

  private persist(): void {
    invariant(this.lessons.length <= MAX_LESSONS, "lesson ledger exceeds entry bound");
    const body = this.lessons.map(l => canonical(l)).join("\n") + "\n";
    invariant(Buffer.byteLength(body) <= MAX_LEDGER_BYTES, "lesson ledger exceeds byte bound");
    mkdirSync(dirname(this.path), { recursive: true });
    const temp = join(dirname(this.path), `.lessons-${process.pid}.tmp`);
    writeFileSync(temp, body, "utf8");
    renameSync(temp, this.path);
  }
}

function validateLesson(lesson: Lesson): void {
  invariant(lesson !== null && typeof lesson === "object", "invalid lesson");
  invariant(typeof lesson.id === "string" && /^lesson-[a-f0-9]{12}$/.test(lesson.id), "invalid lesson id");
  invariant(["failure", "procedure", "constraint", "dead_end"].includes(lesson.category), "invalid lesson category");
  invariant(Array.isArray(lesson.scopeGlobs) && lesson.scopeGlobs.length > 0 && lesson.scopeGlobs.length <= 16,
    "invalid lesson scope");
  invariant(typeof lesson.rootCause === "string" && lesson.rootCause.trim().length > 0
    && Buffer.byteLength(lesson.rootCause) <= 2048, "invalid lesson root cause");
  invariant(typeof lesson.invariantRule === "string" && lesson.invariantRule.trim().length > 0
    && Buffer.byteLength(lesson.invariantRule) <= 2048, "invalid lesson invariant");
  invariant(typeof lesson.hitCount === "number" && Number.isInteger(lesson.hitCount) && lesson.hitCount >= 0,
    "invalid lesson hit count");
  invariant(lesson.priority === 0 || lesson.priority === 1, "invalid lesson priority");
  invariant(["distilled", "intervention", "human", "experiment"].includes(lesson.source), "invalid lesson source");
  invariant(typeof lesson.createdAt === "string" && !Number.isNaN(Date.parse(lesson.createdAt)),
    "invalid lesson timestamp");
  if (lesson.verifyCmd !== undefined) {
    invariant(typeof lesson.verifyCmd === "string" && lesson.verifyCmd.length > 0
      && lesson.verifyCmd.length <= 512 && !lesson.verifyCmd.includes("\0"), "invalid lesson verify command");
  }
  if (lesson.errorSignature !== undefined) {
    invariant(typeof lesson.errorSignature === "string" && lesson.errorSignature.length <= 256,
      "invalid lesson signature");
    try { new RegExp(lesson.errorSignature); } catch { throw new Error("lesson signature is not a valid regex"); }
  }
}
