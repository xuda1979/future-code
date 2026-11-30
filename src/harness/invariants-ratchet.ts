/**
 * invariant_ratchet — Executable invariant ratchet over context retirement.
 *
 * When a retiring epoch establishes an interface, state-ordering, schema or
 * resource invariant (CONTEXT_RETIREMENT_PROTOCOL v3 mode), a deterministic
 * <200ms check is appended to the kernel-guarded `.control/invariants.lock`.
 * The check list adds ZERO standing prompt tokens: invariant prose is never
 * injected into active prompts. When a worker edit trips a specific rule,
 * a compact (<=150-token) provenance trace naming only that rule and its
 * establishing epoch is injected, so the worker learns why without a
 * context-wide lecture.
 *
 * The ratchet is append-only within a run; checks are deterministic
 * (ast_regex / symbol_signature / json_schema / fast_assertion), and any
 * check whose execution exceeds its budget marks the run out-of-budget
 * (visible to the long-horizon benchmark, never silently ignored).
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { InvariantCheck, RatchetResult } from "./long-horizon-types.ts";

export const INVARIANTS_LOCK_PATH = ".control/invariants.lock";
export const CHECK_BUDGET_MS = 200;
/**
 * Shadow-canary mode (FUTURE_CODE_LH_SHADOW=1): the ratchet computes trip
 * decisions and journals them as telemetry but does NOT inject the trace
 * into agent history, so a shadow arm never mutates a real session.
 */
export const SHADOW_MODE = process.env.FUTURE_CODE_LH_SHADOW === "1";

/**
 * Derive ratchet checks from a completed patch's changed files (v3
 * retirement mode): exported symbol signatures for TS/JS sources and
 * top-level type schemas for JSON files. Each derived check is
 * deterministic and far below the 200ms budget (regex over one file).
 */
export function deriveInvariantChecks(
  changedFiles: readonly string[],
  epoch: number,
  readFile: (path: string) => string,
): InvariantCheck[] {
  const checks: InvariantCheck[] = [];
  for (const path of changedFiles.slice(0, 64)) {
    if (path.endsWith(".ts") || path.endsWith(".tsx") || path.endsWith(".js") || path.endsWith(".mjs")) {
      let src: string;
      try { src = readFile(path); } catch { continue; }
      const exports = [...src.matchAll(/export\s+(?:async\s+)?(?:function|const|class|interface)\s+([A-Za-z_$][\w$]*)/g)]
        .map(m => m[1]).slice(0, 8);
      if (!exports.length) continue;
      // symbol_signature: EVERY exported name must still be present (AND).
      const pattern = exports.map(name => `export\\s+(?:async\\s+)?(?:function|const|class|interface)\\s+${name}\\b`)
        .map(p => `(?=[\\s\\S]*${p})`).join("") + "(?=[\\s\\S])";
      checks.push({
        id: `iface:${path}:${exports.join(",")}`,
        kind: "symbol_signature",
        spec: pattern,
        establishedEpoch: epoch,
        budgetMs: 50,
      });
    } else if (path.endsWith(".json")) {
      let parsed: Record<string, unknown>;
      try { parsed = JSON.parse(readFile(path)); } catch { continue; }
      const schema: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed).slice(0, 12)) {
        schema[key] = value === null ? "object" : Array.isArray(value) ? "object" : typeof value;
      }
      if (!Object.keys(schema).length) continue;
      checks.push({
        id: `schema:${path}:top`,
        kind: "json_schema",
        spec: JSON.stringify(schema),
        establishedEpoch: epoch,
        budgetMs: 50,
      });
    }
  }
  return checks;
}

/** In-memory ratchet state loaded from the lock file. */
export class InvariantsRatchet {
  private checks = new Map<string, InvariantCheck>();
  private lockPath: string;
  private workdir: string;

  constructor(workdir: string) {
    this.workdir = workdir;
    this.lockPath = `${workdir}/${INVARIANTS_LOCK_PATH}`;
    if (existsSync(this.lockPath)) {
      try {
        const stored = JSON.parse(readFileSync(this.lockPath, "utf8")) as { checks: InvariantCheck[] };
        for (const c of stored.checks ?? []) this.checks.set(c.id, c);
      } catch { /* corrupt lock treated as empty; kernel re-appends */ }
    }
  }

  /** Append an invariant established by a retiring epoch (v3 retirement mode). */
  append(check: InvariantCheck): void {
    if (check.budgetMs > CHECK_BUDGET_MS) {
      throw new Error(`invariant ${check.id} exceeds ${CHECK_BUDGET_MS}ms budget`);
    }
    this.checks.set(check.id, check);
    this.persist();
  }

  /** Number of ratcheted checks. */
  get size(): number {
    return this.checks.size;
  }

  /** All checks (ids only for callers building trip traces). */
  ids(): string[] {
    return [...this.checks.keys()];
  }

  /**
   * Run every ratcheted check against current file state.
   * Deterministic, zero-LLM; total wall time is reported so the <200ms
   * per-check budget is verifiable out-of-process.
   */
  run(changedFiles: Set<string>): RatchetResult {
    const t0 = Date.now();
    const tripped: string[] = [];
    let ran = 0;
    let withinBudget = true;
    for (const check of this.checks.values()) {
      // Only checks bound to changed files run; the ratchet is an
      // incremental gate, not a full-suite re-run.
      if (!this.affects(check, changedFiles)) continue;
      const c0 = Date.now();
      const ok = this.evaluate(check);
      const cMs = Date.now() - c0;
      if (cMs > check.budgetMs) withinBudget = false;
      ran++;
      if (!ok) tripped.push(check.id);
    }
    return { ran, elapsedMs: Date.now() - t0, tripped, withinBudget };
  }

  /**
   * Compact provenance trace injected ONLY when an edit trips a rule.
   * Bounded to <=150 tokens: rule id, kind, establishing epoch, spec digest.
   */
  provenanceTrace(trippedIds: string[]): string {
    const parts: string[] = [];
    for (const id of trippedIds.slice(0, 4)) {
      const c = this.checks.get(id);
      if (!c) continue;
      const digest = createHash("sha256").update(c.spec).digest("hex").slice(0, 8);
      parts.push(`[${id}] ${c.kind} invariant (epoch ${c.establishedEpoch}, spec ${digest}) violated by your edit; restore the established contract or explicitly migrate it with a new ratchet append.`);
    }
    if (!parts.length) return "";
    return `INVARIANT_RATCHET_TRIP ${parts.join(" ")}`;
  }

  private affects(check: InvariantCheck, changedFiles: Set<string>): boolean {
    // Check ids embed their file binding: "iface:<path>:<symbol>".
    const seg = check.id.split(":");
    if (seg.length >= 2 && seg[0] !== "assert") {
      const path = seg[1];
      if (changedFiles.has(path)) return true;
      // fast_assertion checks apply globally.
      return seg[0] === "assert";
    }
    return true;
  }

  private evaluate(check: InvariantCheck): boolean {
    try {
      const seg = check.id.split(":");
      const rel = seg[1] ?? "";
      const path = rel && !rel.startsWith("/") ? join(this.workdir, rel) : rel;
      switch (check.kind) {
        case "ast_regex":
        case "symbol_signature": {
          if (!existsSync(path)) return false;
          const src = readFileSync(path, "utf8");
          return new RegExp(check.spec).test(src);
        }
        case "json_schema": {
          if (!existsSync(path)) return false;
          const data = JSON.parse(readFileSync(path, "utf8"));
          // spec is a compact schema: {"field": "number" | "string" | ...}
          const schema = JSON.parse(check.spec) as Record<string, string>;
          return Object.entries(schema).every(([k, t]) => typeof (data as any)[k] === t);
        }
        case "fast_assertion": {
          // spec: "<js-expression over value>" with `value` bound to the
          // last persisted metric; deterministic, no I/O beyond the lock.
          const value = this.lastMetric();
          // eslint-disable-next-line no-new-func
          const fn = new Function("value", `"use strict"; return (${check.spec});`);
          return Boolean(fn(value));
        }
        default:
          return false;
      }
    } catch {
      return false;
    }
  }

  private lastMetric(): number {
    try {
      const stored = JSON.parse(readFileSync(this.lockPath, "utf8")) as { checks: InvariantCheck[]; lastMetric?: number };
      return stored.lastMetric ?? 0;
    } catch {
      return 0;
    }
  }

  private persist(): void {
    mkdirSync(this.lockPath.slice(0, this.lockPath.lastIndexOf("/")), { recursive: true });
    const existing = existsSync(this.lockPath)
      ? (JSON.parse(readFileSync(this.lockPath, "utf8")) as { lastMetric?: number })
      : {};
    writeFileSync(this.lockPath, JSON.stringify({
      schema: 1,
      checks: [...this.checks.values()],
      lastMetric: existing.lastMetric ?? 0,
    }, null, 2));
  }
}
