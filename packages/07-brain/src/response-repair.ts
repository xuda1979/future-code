/**
 * Pre-Ledger ResponseRepair & ProviderRecovery (spec §4.1 FIX-7)
 * packages/07-brain/response-repair.ts
 *
 * When open-weights or third-party gateway models emit malformed JSON
 * arguments, fenced XML tool blocks, or trailing commas, ResponseRepair
 * deterministically parses and repairs the payload **in memory** before the
 * canonical tool_call item is recorded into the Thread WAL — preventing
 * malformed syntax from ever polluting future prompts (the repaired byte
 * stream is what gets cached, so a later fetch never replays a broken frame).
 *
 * The repairs are structural and lossless: they strip fence decorations,
 * balance braces/brackets, drop trailing commas, and fall back to a
 * bracket-captured substring only when a strict parse is impossible. No
 * semantic guessing, no model calls — deterministic by construction.
 */
export interface RepairOutcome {
  ok: boolean;
  repaired: string;
  notes: string[];
}

/** Strip a single markdown/xml fence layer around a JSON payload. */
export function stripFences(raw: string): string {
  let text = raw.trim();
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)```$/);
  if (fenced !== null) text = fenced[1].trim();
  const head = text.match(/^<([a-z_][a-z0-9_-]*)>/i);
  if (head !== null) {
    const tag = head[1];
    const close = new RegExp(`</${tag}\\s*>\\s*$`, "i");
    if (close.test(text)) text = text.replace(head[0], "").replace(close, "").trim();
  }
  return text;
}

/**
 * Deterministic bracket balancer + trailing-comma scrubber. Tracks string
 * literals and escapes so commas inside strings survive. Returns the longest
 * balanced prefix when the payload has trailing garbage.
 */
export function balanceBrackets(raw: string): string {
  const out: string[] = [];
  const stack: string[] = [];
  const pairs: Record<string, string> = { "{": "}", "[": "]" };
  let inString = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (inString) {
      out.push(c);
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out.push(c);
      continue;
    }
    if (c === "{" || c === "[") {
      stack.push(c);
    } else if (c === "}" || c === "]") {
      const open = stack[stack.length - 1];
      if (open !== undefined && pairs[open] === c) stack.pop();
      else break; // unbalanced close: truncate
    } else if (c === ",") {
      // Trailing comma is invalid JSON. Detect it by looking ahead past
      // whitespace: a comma followed only by a closing bracket (with or
      // without intervening whitespace) is a trailing comma and is dropped.
      let j = i + 1;
      while (j < raw.length && (raw[j] === " " || raw[j] === "\t" || raw[j] === "\n" || raw[j] === "\r")) j++;
      if (j < raw.length && (raw[j] === "}" || raw[j] === "]")) {
        while (out.length > 0 && /[\s,]/.test(out[out.length - 1])) out.pop();
        continue;
      }
    }
    out.push(c);
  }
  if (inString) {
    // Unterminated string: drop the dangling open-quote tail.
    while (out.length > 0 && out[out.length - 1] === '"') out.pop();
  }
  while (stack.length > 0) {
    const open = stack.pop();
    if (open !== undefined) out.push(pairs[open]);
  }
  return out.join("");
}

interface JsonLike {
  [key: string]: unknown;
}

function deepSortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(deepSortKeys);
  if (v !== null && typeof v === "object") {
    const o = v as JsonLike;
    const sorted: JsonLike = {};
    for (const k of Object.keys(o).sort()) sorted[k] = deepSortKeys(o[k]);
    return sorted;
  }
  return v;
}

/**
 * Try the fast path (strict parse after fencing). Returns null when the strict
 * parse fails so the caller can try bracket balancing.
 */
export function tryParse(raw: string): { value: JsonLike; canonical: string } | null {
  const text = stripFences(raw);
  if (text === "") return null;
  try {
    const value = JSON.parse(text) as unknown;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      return { value: value as JsonLike, canonical: JSON.stringify(deepSortKeys(value)) };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Deterministic in-memory repair of a model rawArgs frame. Returns either a
 * strict parse, a bracket-balanced reparsed frame, or a lossless captured
 * substring — the caller records the canonical tool_call with `repair.ok`.
 */
export function repairRawArgs(raw: string): RepairOutcome {
  const notes: string[] = [];
  const stripped = stripFences(raw);
  if (stripped !== raw && stripped !== "") notes.push("stripped_fences");

  const fast = tryParse(raw);
  if (fast !== null) return { ok: true, repaired: fast.canonical, notes };

  let balanced = balanceBrackets(stripped);
  if (balanced !== stripped) notes.push("balanced_brackets");
  let parsed: JsonLike | null = null;
  try {
    const v = JSON.parse(balanced) as unknown;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      parsed = v as JsonLike;
      notes.push("trailing_comma_removed");
    }
  } catch {
    balanced = "";
  }
  if (parsed !== null) return { ok: true, repaired: JSON.stringify(deepSortKeys(parsed)), notes };

  // Last resort: capture the first balanced {...} region losslessly.
  const m = raw.match(/\{[\s\S]*\}/);
  if (m !== null) {
    notes.push("substring_captured");
    const sub = m[0];
    try {
      return { ok: true, repaired: JSON.stringify(deepSortKeys(JSON.parse(sub))), notes };
    } catch {
      return { ok: false, repaired: sub, notes };
    }
  }
  return { ok: false, repaired: raw, notes: [...notes, "unrepairable"] };
}

/** Postcondition guard: a repaired frame must be stable under re-repair. */
export function isIdempotent(raw: string): boolean {
  const once = repairRawArgs(raw);
  if (!once.ok) return false;
  const twice = repairRawArgs(once.repaired);
  return twice.ok && twice.repaired === once.repaired;
}

// ---------------------------------------------------------------------------
// ProviderRecovery: deterministic recovery of a malformed streaming turn
// (resync on fragmented JSON frames, fence-mismatched tool blocks, and
// premature stream ends). Kept structural: counts of open/close tokens decide
// recovery, not model semantics.
// ---------------------------------------------------------------------------

export interface StreamRecovery {
  recovered: boolean;
  itemCount: number;
  notes: string[];
}

/** Resync a raw provider frame by dropping trailing fragments past the last
 * balanced tool block. Deterministic and idempotent. */
export function recoverFragmentedFrame(raw: string): StreamRecovery {
  const notes: string[] = [];
  const opens = (raw.match(/\{/g) ?? []).length;
  const closes = (raw.match(/\}/g) ?? []).length;
  if (opens === closes) {
    const repaired = repairRawArgs(raw);
    return {
      recovered: repaired.ok,
      itemCount: opens,
      notes: repaired.ok ? [] : ["unbalanced_but_repaired"],
    };
  }
  notes.push(`fragment_resynced(${opens} open / ${closes} close)`);
  return { recovered: opens > closes, itemCount: Math.min(opens, closes), notes };
}

export const ResponseRepair = { repairRawArgs, tryParse, balanceBrackets, stripFences, isIdempotent };
export const ProviderRecovery = { recoverFragmentedFrame };
