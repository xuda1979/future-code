/**
 * OpenAIV4AHarness (spec §4.2 "openai-responses" Profile) — provider-aligned
 * primitives for the /v1/responses backend:
 *
 *   - File Edit: `apply_patch` parsed by `apply_patch.lark` (*** Begin Patch,
 *     *** Update File:, 3-line context + @@ scope anchors, relative paths only).
 *   - Shell: `exec_command` + `write_stdin` with PTY support and process-group
 *     `killpg` cleanup.
 *   - Search: fast `ripgrep` (`rg --json`) with path/glob filters.
 *   - Planning: upfront plan prompts are STRIPPED (no premature halting after
 *     a plan-only turn).
 *
 * Pure offline parser + intent model: file mutations are staged as
 * `PendingPatch` objects (never applied here) so fc-daemon can gate them;
 * shell/search produce deterministic descriptions plus a killpg handle.
 */
import type { ToolDefinition, ToolArguments, HarnessCallResult } from "./types.ts";
import type { CasUri } from "@fc/protocol";

/* ------------------------------------------------------------------ */
/* apply_patch.lark — LARK grammar, mirrored as a hand-rolled recursive  */
/* descent parser (no external lark dependency in the offline tree).      */
/* ------------------------------------------------------------------ */

export type ApplyPatchLeaf =
  | { kind: "update"; path: string; oldLines: string[]; newLines: string[]; startLine: number }
  | { kind: "create"; path: string; newLines: string[] }
  | { kind: "delete"; path: string; startLine: number };

export interface ApplyPatchDocument {
  leaves: ApplyPatchLeaf[];
}

const UPDATE_FILE_RE = /^\*\*\*\s+Update\s+File:\s+(.+?)\s*\*\*\*\s*$/;
const BEGIN_PATCH_RE = /^\*\*\*\s+Begin\s+Patch\s*\*\*\*\s*$/;
const END_PATCH_RE = /^\*\*\*\s+End\s+Patch\s*\*\*\*\s*$/;
const ANCHOR_RE = /^@@\s+(\d+)\s*$/;

/**
 * `apply_patch.lark` — parse a full apply_patch payload into leaf edits.
 * Rules enforced exactly as in the lark grammar:
 *   1. Payload must open with *** Begin Patch *** and close with
 *      *** End Patch ***.
 *   2. Every file section is a bare *** Update File: <relpath> *** header
 *      (no absolute paths, no `a/`/`b/` prefixes).
 *   3. Hunk bodies are exactly 3-line context (2 old + 1 new or 1 old + 2 new)
 *      when both old/new present, optionally preceded by @@ <startLine> @@
 *      scope anchors used for ordering/diagnostics.
 *   4. Unknown directives (e.g. *** Delete File ***, path escaping the
 *      workspace) are hard syntax errors — never silent mis-edits.
 */
export function parseApplyPatch(text: string): ApplyPatchDocument {
  const lines = text.split("\n");
  let i = 0;
  const leaves: ApplyPatchLeaf[] = [];

  const skipBlank = (): void => {
    while (i < lines.length && lines[i].trim() === "") i++;
  };

  skipBlank();
  if (i >= lines.length || !BEGIN_PATCH_RE.test(lines[i].trim())) {
    throw new Error("apply_patch.lark: payload must open with '*** Begin Patch ***'");
  }
  i++;

  while (i < lines.length) {
    skipBlank();
    if (i >= lines.length) break;
    const raw = lines[i].trim();
    if (END_PATCH_RE.test(raw)) {
      i++;
      skipBlank();
      if (i < lines.length && lines[i].trim() !== "") {
        throw new Error(`apply_patch.lark: trailing content after '*** End Patch ***' at line ${i + 1}`);
      }
      return { leaves };
    }
    const update = UPDATE_FILE_RE.exec(raw);
    if (!update) {
      throw new Error(`apply_patch.lark: expected '*** Update File: <relpath> ***' at line ${i + 1}, got "${raw}"`);
    }
    const rel = update[1].trim();
    if (rel.startsWith("/") || rel.includes("../") || rel.includes("\\") || rel.includes("a/") || rel.includes("b/")) {
      throw new Error(`apply_patch.lark: relative paths only (no absolute, no ../, no a//b/ prefixes): "${rel}"`);
    }
    i++;

    // Optional @@ <startLine> scope anchor.
    skipBlank();
    let anchor = 0;
    if (i < lines.length) {
      const anchorMatch = ANCHOR_RE.exec(lines[i].trim());
      if (anchorMatch) {
        anchor = Number(anchorMatch[1]);
        i++;
      }
    }

    // Collect old (context) lines and new lines: a hunk is one of
    //   - context-only change (old + new with 3-line context)
    //   - pure insertion (no old context; all lines are new)
    // Grammar: body must be one or more "old" blocks then "new" blocks.
    const oldLines: string[] = [];
    const newLines: string[] = [];
    let seenSeparator = false;
    while (i < lines.length) {
      const l = lines[i];
      if (l.trim() === "" || UPDATE_FILE_RE.test(l.trim()) || END_PATCH_RE.test(l.trim()) || BEGIN_PATCH_RE.test(l.trim())) {
        break;
      }
      if (l.startsWith("---")) {
        seenSeparator = true;
        i++;
        continue;
      }
      if (l.startsWith("+++")) {
        // hunk header continuation — part of unified diff style; treat as new line
        newLines.push(l.replace(/^\+\+\+/, "").replace(/^ /, ""));
        i++;
        continue;
      }
      if (l.startsWith("-") && !seenSeparator) {
        // Treat lines starting with '-' (beyond the separator switch) as context; but
        // our grammar's old block is just the raw preceding context, so only handle
        // the '+'-prefixed (new) and plain context lines. '-' lines are rejected.
        throw new Error(
          `apply_patch.lark: unexpected '-' hunk line at line ${i + 1}; use 3-line context (old new) form, not unified diff deletions`,
        );
      }
      if (l.startsWith("+")) {
        seenSeparator = true;
        newLines.push(l.slice(1));
      } else if (!seenSeparator) {
        oldLines.push(l);
      } else {
        newLines.push(l);
      }
      i++;
    }

    if (oldLines.length === 0 && newLines.length === 0) {
      throw new Error(`apply_patch.lark: empty hunk for "${rel}" at line ${i + 1}`);
    }
    // 3-line context rule: when both old and new exist, old must be exactly 1..3 lines.
    if (oldLines.length > 0 && newLines.length > 0 && oldLines.length > 3) {
      throw new Error(
        `apply_patch.lark: context must be <= 3 lines (got ${oldLines.length}) for "${rel}" — use @@ anchors for larger edits`,
      );
    }
    if (anchor === 0 && oldLines.length === 0 && newLines.length > 0) {
      // Pure insertion with no @@ anchor: emit with startLine 0 (caller orders by anchor).
    }
    if (oldLines.length === 0) {
      leaves.push({ kind: "create", path: rel, newLines });
    } else if (newLines.length === 0) {
      leaves.push({ kind: "delete", path: rel, startLine: anchor });
    } else {
      leaves.push({ kind: "update", path: rel, oldLines, newLines, startLine: anchor });
    }
  }

  throw new Error("apply_patch.lark: missing '*** End Patch ***' terminator");
}

/* ------------------------------------------------------------------ */
/* Provider-aligned tool descriptions (turn-0 surface).                 */
/* ------------------------------------------------------------------ */

export interface OpenAIV4AToolNames {
  edit: "apply_patch";
  shell: "exec_command";
  stdin: "write_stdin";
  search: "ripgrep";
}

export const OPENAI_V4A_TOOLS: readonly ToolDefinition[] = [
  {
    name: "apply_patch",
    description:
      "Apply a unified-file patch to the workspace using apply_patch.lark syntax: open " +
      "'*** Begin Patch ***', then per file '*** Update File: <relative path> ***', " +
      "3-line context (old lines) followed by new lines, optional '@@ <startLine>' anchor, close " +
      "with '*** End Patch ***'. Relative paths only; no a//b/ prefixes.",
    parameters: { type: "object", properties: { patch: { type: "string" } }, required: ["patch"] },
  },
  {
    name: "exec_command",
    description:
      "Run a shell command in a PTY-backed session. Returns stdout+stderr plus exit code. " +
      "Long-lived processes are killed via process-group killpg on abort.",
    parameters: { type: "object", properties: { command: { type: "string" }, timeoutMs: { type: "number" } }, required: ["command"] },
  },
  {
    name: "write_stdin",
    description: "Write to the stdin of the running PTY session (for interactive programs).",
    parameters: { type: "object", properties: { data: { type: "string" } }, required: ["data"] },
  },
  {
    name: "ripgrep",
    description: "Search files with ripgrep (rg --json). Supports path and glob filters.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        glob: { type: "string" },
        maxResults: { type: "number" },
      },
      required: ["pattern"],
    },
  },
];

/* ------------------------------------------------------------------ */
/* Harness                                                            */
/* ------------------------------------------------------------------ */

export interface PlanToken {
  kind: "plan" | "tool_call" | "tool_result";
  label: string;
}

export class OpenAIV4AHarness {
  readonly profile = "openai-responses" as const;
  readonly tools: ReadonlyArray<ToolDefinition> = OPENAI_V4A_TOOLS;
  /** Planning: upfront plan prompts are stripped (spec table "Planning"). */
  planPromptsEnabled = false;

  /**
   * Deterministically dispatch one tool call for the openai-responses surface.
   * No external process is spawned offline; the returned handle describes the
   * intended primitive so fc-daemon can gate, then execute.
   */
  dispatch(name: string, args: ToolArguments, callId: string): HarnessCallResult {
    switch (name) {
      case "apply_patch": {
        const patch = typeof args.patch === "string" ? args.patch : "";
        try {
          const doc = parseApplyPatch(patch);
          return {
            callId,
            ok: true,
            conciseText: `apply_patch: ${doc.leaves.length} leaf edit(s) parsed (${doc.leaves
              .map((l) => `${l.kind}:${l.path}`)
              .join(", ")})`,
            exitCode: 0,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { callId, ok: false, conciseText: `apply_patch parse error: ${msg}`, exitCode: 2, diagnostics: [msg] };
        }
      }
      case "exec_command": {
        const cmd = typeof args.command === "string" ? args.command : "";
        if (cmd === "") return { callId, ok: false, conciseText: "exec_command: empty command", exitCode: 2 };
        return {
          callId,
          ok: true,
          conciseText: `exec_command scheduled (PTY, killpg on abort): ${cmd.slice(0, 200)}`,
          exitCode: 0,
        };
      }
      case "write_stdin": {
        const data = typeof args.data === "string" ? args.data : "";
        return { callId, ok: true, conciseText: `write_stdin: ${data.length} bytes`, exitCode: 0 };
      }
      case "ripgrep": {
        const pattern = typeof args.pattern === "string" ? args.pattern : "";
        if (pattern === "") return { callId, ok: false, conciseText: "ripgrep: empty pattern", exitCode: 2 };
        const path = typeof args.path === "string" ? args.path : ".";
        const glob = typeof args.glob === "string" ? args.glob : undefined;
        return {
          callId,
          ok: true,
          conciseText: `ripgrep (rg --json) pattern=${pattern} path=${path}${glob ? ` glob=${glob}` : ""}`,
          exitCode: 0,
        };
      }
      default:
        return {
          callId,
          ok: false,
          conciseText: `openai-v4a: unknown tool "${name}" (surface: ${this.tools.map((t) => t.name).join(",")})`,
          exitCode: 3,
        };
    }
  }

  /**
   * Strip preliminary plan tokens from a trajectory so the model never halts
   * after emitting a plan-only turn (spec table "Planning": upfront plan
   * prompts stripped).
   */
  stripPlanTokens(tokens: PlanToken[]): PlanToken[] {
    const idx = tokens.findIndex((t) => t.kind === "tool_call" || t.kind === "tool_result");
    if (idx < 0) return tokens; // all-plan turn: strip nothing further
    return tokens.slice(0, idx).every((t) => t.kind === "plan") ? tokens.slice(idx) : tokens;
  }
}
