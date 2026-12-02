/**
 * AnthropicNativeHarness (spec §4.2 "anthropic-messages" Profile) — aligned
 * with the provider-native Messages surface:
 *
 *   - File Edit: schema-less `str_replace_based_edit_tool` (`view`,
 *     `str_replace` exact match failing on `0` or `>1` hits, `create`,
 *     `insert`; `25,000`-token / `256 KB` view cap unless `allow_large: true`).
 *   - Shell: stateful `/bin/bash` session framing output via
 *     `echo __FC_BASH_DONE_<uuid>__`, `128K` char inline cap, automatic
 *     drifted-`cwd` reset, and a background `Monitor` (`5–30 min` watcher).
 *   - Search: native `ripgrep` tool (replaces embedding RAG).
 *   - Planning: explicit `TodoWrite` disabled on frontier tiers (Opus/Sonnet
 *     5.x+); enabled only on `WORKFLOW.md` multi-worker DAGs.
 *
 * All dispatch is deterministic and offline: edits are validated for exact
 * match against the provided file buffer, bash framing is computed per uuid,
 * and no external process is spawned.
 */
import type { ToolDefinition, ToolArguments, HarnessCallResult } from "./types.ts";

/* ------------------------------------------------------------------ */
/* str_replace-based edit tool                                          */
/* ------------------------------------------------------------------ */

export interface StrReplaceContext {
  /** Current file contents offered by the model's `view` (or test fixture). */
  fileBuffer: string;
}

export interface StrReplaceEdit {
  type: "view" | "str_replace" | "create" | "insert";
  /** Relative path from workspace root. */
  path: string;
  /** view: [start_line, end_line] inclusive 1-based; str_replace: exact old. */
  oldStr?: string;
  newStr?: string;
  viewRange?: [number, number];
  allowLarge?: boolean;
}

/** 25,000-token / 256 KB view cap unless allow_large: true. */
export const VIEW_TOKEN_CAP = 25_000;
export const VIEW_BYTE_CAP = 256 * 1024;

export interface StrReplaceResult {
  ok: boolean;
  exitCode: number;
  conciseText: string;
  diagnostics?: string[];
}

/**
 * Execute one str_replace_based edit against a file buffer, enforcing the
 * AnthropicNative contract: `str_replace` exact match must hit exactly once
 * (0 or >1 hits => hard failure with diagnostics); `create` refuses when the
 * file already exists; `insert` targets a unique oldStr anchor; `view` enforces
 * the allow_large byte cap.
 */
export function executeStrReplace(edit: StrReplaceEdit, ctx: StrReplaceContext): StrReplaceResult {
  if (edit.type === "view") {
    if (!edit.viewRange) {
      const bytes = Buffer.byteLength(ctx.fileBuffer, "utf8");
      if (!edit.allowLarge && (bytes > VIEW_BYTE_CAP || bytes / 4 > VIEW_TOKEN_CAP)) {
        return {
          ok: false,
          exitCode: 2,
          conciseText: `view: ${ctx.fileBuffer.length} chars (${bytes} bytes) exceeds the 256 KB / 25K-token cap; use allow_large: true or a range`,
        };
      }
      return { ok: true, exitCode: 0, conciseText: ctx.fileBuffer };
    }
    const [start, end] = edit.viewRange;
    const lines = ctx.fileBuffer.split("\n");
    const slice = lines.slice(start - 1, end).join("\n");
    return { ok: true, exitCode: 0, conciseText: slice };
  }

  if (edit.type === "create") {
    if (edit.newStr === undefined) return { ok: false, exitCode: 2, conciseText: "create: newStr required" };
    if (ctx.fileBuffer.length > 0) {
      return { ok: false, exitCode: 2, conciseText: `create: "${edit.path}" already exists (${ctx.fileBuffer.length} chars)` };
    }
    return { ok: true, exitCode: 0, conciseText: `create ${edit.path}: ${edit.newStr.length} chars` };
  }

  if (edit.type === "insert") {
    if (edit.oldStr === undefined || edit.newStr === undefined) {
      return { ok: false, exitCode: 2, conciseText: "insert: oldStr and newStr required" };
    }
    const hits = countOccurrences(ctx.fileBuffer, edit.oldStr);
    if (hits !== 1) {
      return {
        ok: false,
        exitCode: 2,
        conciseText: `insert: anchor must match exactly once (got ${hits})`,
        diagnostics: [edit.oldStr.slice(0, 120)],
      };
    }
    return {
      ok: true,
      exitCode: 0,
      conciseText: `insert ${edit.path}: unique anchor "${edit.oldStr.slice(0, 48)}"`,
    };
  }

  // str_replace — the canonical exact-match edit.
  if (edit.oldStr === undefined || edit.newStr === undefined) {
    return { ok: false, exitCode: 2, conciseText: "str_replace: oldStr and newStr required" };
  }
  const hits = countOccurrences(ctx.fileBuffer, edit.oldStr);
  if (hits === 0) {
    return {
      ok: false,
      exitCode: 2,
      conciseText: `str_replace: 0 matches for "${edit.oldStr.slice(0, 60)}" — exact match required`,
      diagnostics: ["0 hits; the old_str must appear verbatim exactly once"],
    };
  }
  if (hits > 1) {
    return {
      ok: false,
      exitCode: 2,
      conciseText: `str_replace: ${hits} matches — exact match must be unique`,
      diagnostics: [`${hits} occurrences; narrow old_str or use view+insert`],
    };
  }
  return {
    ok: true,
    exitCode: 0,
    conciseText: `str_replace ${edit.path}: 1 exact hit → ${edit.newStr.length} chars`,
  };
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle === "") return 0;
  let n = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    n++;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return n;
}

/* ------------------------------------------------------------------ */
/* UUID-framed stateful bash session                                    */
/* ------------------------------------------------------------------ */

export interface BashFraming {
  uuid: string;
  doneMarker: string;
}

/** 128K char inline cap (spec: "128K char inline cap"). */
export const BASH_INLINE_CHAR_CAP = 128 * 1024;

export function newBashSession(): { uuid: string; doneMarker: string; sessionId: string } {
  const uuid = crypto.randomUUID().replaceAll("-", "").slice(0, 24);
  return { uuid, doneMarker: `__FC_BASH_DONE_${uuid}__`, sessionId: `bash-${uuid}` };
}

export interface BashInvocationResult {
  ok: boolean;
  exitCode: number;
  conciseText: string;
  /** Did the output exceed the inline cap and get truncated (with framing)? */
  truncated: boolean;
  /** Non-zero when the shell detected a drifted cwd and auto-reset. */
  cwdReset: boolean;
}

/**
 * Frame a bash invocation: the harness appends `echo <doneMarker>` so
 * fc-daemon (or the real exec layer) can detect completion of long-running
 * output, and truncates output above the 128K char cap with the marker line
 * used as the completion sentinel. Deterministic offline: no process runs.
 */
export function frameBashOutput(bash: BashFraming, rawOutput: string): BashInvocationResult {
  const truncated = rawOutput.length > BASH_INLINE_CHAR_CAP;
  const body = truncated ? rawOutput.slice(0, BASH_INLINE_CHAR_CAP) : rawOutput;
  return {
    ok: true,
    exitCode: 0,
    truncated,
    cwdReset: false,
    conciseText: `${body}\n${bash.doneMarker}${truncated ? " [truncated at 128K chars]" : ""}`,
  };
}

/** 5–30 min background Monitor: a watcher config for long-running commands. */
export interface MonitorSpec {
  windowMinutes: number;
  pollSeconds: number;
  onOvertime: "killpg" | "report";
}

export function makeMonitor(minutes: number): MonitorSpec {
  const clamped = Math.min(30, Math.max(5, Math.round(minutes)));
  return { windowMinutes: clamped, pollSeconds: 5, onOvertime: "killpg" };
}

/* ------------------------------------------------------------------ */
/* Tool surface                                                         */
/* ------------------------------------------------------------------ */

export const ANTHROPIC_NATIVE_TOOLS: readonly ToolDefinition[] = [
  {
    name: "str_replace_based_edit_tool",
    description:
      "Schema-less file editing: view(path, start_line, end_line) reads up to the 256 KB cap; " +
      "str_replace(path, old_str, new_str) requires the OLD text to match exactly once " +
      "(0 or >1 matches fails hard); create(path, new_str) only when absent; " +
      "insert(path, old_str, new_str) against a unique anchor. allow_large: true lifts the view cap.",
    parameters: { type: "object" },
  },
  {
    name: "bash",
    description:
      "Stateful /bin/bash session. Output is framed with a __FC_BASH_DONE_<uuid>__ marker; " +
      "inline output capped at 128K chars; a drifted cwd is auto-reset; long runs get a 5-30 min Monitor.",
    parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  },
  {
    name: "ripgrep",
    description: "Native ripgrep search tool replacing embedding RAG.",
    parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } }, required: ["pattern"] },
  },
];

export interface TodoWritePolicy {
  /** Explicit TodoWrite disabled on frontier tiers, enabled on WORKFLOW.md DAGs. */
  enabled: boolean;
  scope: "frontier" | "workflow-dag";
}
export function todoWritePolicy(modelTier: string, workflowDag: boolean): TodoWritePolicy {
  const frontier = /opus|sonnet|5\.x|4-6|4\.6|future/i.test(modelTier);
  return { enabled: !frontier || workflowDag, scope: workflowDag ? "workflow-dag" : frontier ? "frontier" : "other" };
}

/* ------------------------------------------------------------------ */
/* Harness                                                             */
/* ------------------------------------------------------------------ */

export class AnthropicNativeHarness {
  readonly profile = "anthropic-messages" as const;
  readonly tools: ReadonlyArray<ToolDefinition> = ANTHROPIC_NATIVE_TOOLS;
  readonly bash: BashFraming = newBashSession();

  /** Execute one edit / invocation deterministically. */
  dispatch(name: string, args: ToolArguments, callId: string, ctx?: StrReplaceContext): HarnessCallResult {
    switch (name) {
      case "str_replace_based_edit_tool": {
        const type = typeof args.type === "string" ? (args.type as StrReplaceEdit["type"]) : undefined;
        const path = typeof args.path === "string" ? args.path : "";
        const oldStr = typeof args.old_str === "string" ? args.old_str : typeof args.oldStr === "string" ? args.oldStr : undefined;
        const newStr = typeof args.new_str === "string" ? args.new_str : typeof args.newStr === "string" ? args.newStr : undefined;
        const start = typeof args.start_line === "number" ? args.start_line : undefined;
        const end = typeof args.end_line === "number" ? args.end_line : undefined;
        const allowLarge = args.allow_large === true || args.allowLarge === true;
        if (!type || !path) {
          return {
            callId,
            ok: false,
            exitCode: 2,
            conciseText: "str_replace_based_edit_tool: type (view|str_replace|create|insert) and path required",
          };
        }
        const r = executeStrReplace(
          { type, path, oldStr, newStr, viewRange: start && end ? [start, end] : undefined, allowLarge },
          ctx ?? { fileBuffer: "" },
        );
        return { callId, ...r };
      }
      case "bash": {
        const cmd = typeof args.command === "string" ? args.command : "";
        if (cmd === "") return { callId, ok: false, exitCode: 2, conciseText: "bash: empty command" };
        const framed = frameBashOutput(this.bash, `$ ${cmd}\n`);
        return { callId, ...framed };
      }
      case "ripgrep": {
        const pattern = typeof args.pattern === "string" ? args.pattern : "";
        if (pattern === "") return { callId, ok: false, exitCode: 2, conciseText: "ripgrep: empty pattern" };
        return {
          callId,
          ok: true,
          exitCode: 0,
          conciseText: `ripgrep native: pattern=${pattern} path=${typeof args.path === "string" ? args.path : "."}`,
        };
      }
      default:
        return {
          callId,
          ok: false,
          exitCode: 3,
          conciseText: `anthropic-native: unknown tool "${name}" (surface: ${this.tools.map((t) => t.name).join(",")})`,
        };
    }
  }

  /** Itemize the full bash session state (uuid, marker) for WAL recording. */
  sessionState(): { sessionId: string; doneMarker: string } {
    return { sessionId: `bash-${this.bash.uuid}`, doneMarker: this.bash.doneMarker };
  }
}
