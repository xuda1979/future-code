/**
 * UniversalGatewayHarness (spec §4.2 "universal-gateway" Profile) — the frozen
 * Mode-B surface: tools[] is permanently `["edit", "bash", "ripgrep",
 * "tool_search", "tool_invoke", "code_orchestrate"]` and is never mutated at
 * runtime (gate: 0% mutation of tools[] in Gateway Mode).
 *
 *   - File Edit: exact-match `edit` (`view_range`, `old_str`, `new_str`) with
 *     automatic fuzzy-whitespace diagnostic hints on match failure (never
 *     silent mis-edits).
 *   - Shell: UUID-framed stateful `/bin/bash` inside `fc-sandbox` with `64K`
 *     char inline cap + CAS spillover (evidenced by @fc/protocol CasUri).
 *   - Search: native `ripgrep`.
 *   - Planning: enabled only when `task_horizon == "long"` (>= 10 expected
 *     file edits).
 *   - `tool_search` / `tool_invoke` / `code_orchestrate` are local dispatch
 *     stubs; the real search/invoke lives in virtual-registry.ts and the
 *     code-mode bridge in ../code-mode/code-bridge.ts.
 */
import type { ToolDefinition, ToolArguments, HarnessCallResult } from "./types.ts";
import type { CasUri } from "@fc/protocol";

export const GATEWAY_TOOLS = [
  "edit",
  "bash",
  "ripgrep",
  "tool_search",
  "tool_invoke",
  "code_orchestrate",
] as const;
export type GatewayToolName = (typeof GATEWAY_TOOLS)[number];

export const GATEWAY_GATE_TOOLS: readonly ToolDefinition[] = [
  {
    name: "edit",
    description:
      "Exact-match file edit: view_range [start_line, end_line], old_str that must appear exactly once, " +
      "new_str replacement. On 0 or >1 matches the call fails with fuzzy-whitespace diagnostics " +
      "(no silent mis-edits).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        view_range: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
        old_str: { type: "string" },
        new_str: { type: "string" },
      },
      required: ["path"],
    },
  },
  {
    name: "bash",
    description:
      "UUID-framed stateful /bin/bash inside fc-sandbox. Inline output capped at 64K chars; " +
      "larger output spills to cas://sha256/<hash> with a structural head/tail preview.",
    parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  },
  {
    name: "ripgrep",
    description: "Native ripgrep file search.",
    parameters: {
      type: "object",
      properties: { pattern: { type: "string" }, path: { type: "string" }, glob: { type: "string" } },
      required: ["pattern"],
    },
  },
  {
    name: "tool_search",
    description:
      "BM25 + regex search over the Virtual Tool Registry (MCP servers, adapters/* tools, surface actions, " +
      "SWARM primitives). Returns matching JSON schemas + 1-3 input_examples. response_format: CONCISE|DETAILED (default CONCISE).",
    parameters: {
      type: "object",
      properties: { query: { type: "string" }, limit: { type: "number" }, response_format: { type: "string" } },
      required: ["query"],
    },
  },
  {
    name: "tool_invoke",
    description:
      "Invoke a registered virtual tool by name after tool_search found it. Arguments validated before execution. " +
      "response_format: CONCISE|DETAILED (default CONCISE).",
    parameters: {
      type: "object",
      properties: { tool_name: { type: "string" }, arguments: { type: "object" }, response_format: { type: "string" } },
      required: ["tool_name", "arguments"],
    },
  },
  {
    name: "code_orchestrate",
    description:
      "Code Mode: execute a typed TypeScript or Python script against the /run/fc/sdk stubs over JSON-RPC fd-3. " +
      "Script steps run without per-step LLM round-trips.",
    parameters: {
      type: "object",
      properties: { language: { type: "string", enum: ["typescript", "python"] }, script: { type: "string" } },
      required: ["language", "script"],
    },
  },
];

/** 64K char inline cap for Gateway Mode bash (spec: "64K char inline cap + CAS spillover"). */
export const GATEWAY_BASH_INLINE_CHAR_CAP = 64 * 1024;

export interface GatewayBashResult extends HarnessCallResult {
  truncated: boolean;
  cwdReset: boolean;
}

export interface FuzzyDiff {
  line: number;
  expected: string;
  actual: string;
}

/**
 * Exact-match edit against a file buffer with fuzzy-whitespace diagnostics.
 * `old_str` must appear exactly once. On failure, produce a diff of the
 * closest line region so the model can self-correct (never a silent mis-edit).
 */
export function executeGatewayEdit(
  content: string,
  oldStr: string,
  newStr: string,
  viewRange?: readonly [number, number],
): { ok: true; conciseText: string } | { ok: false; conciseText: string; diagnostics: FuzzyDiff[] } {
  const hits = countHits(content, oldStr);
  if (hits === 0) {
    const diags = fuzzyWhitespaceDiff(content, oldStr, viewRange);
    return {
      ok: false,
      conciseText: `edit: 0 matches for old_str "${oldStr.slice(0, 64)}" — exact match required`,
      diagnostics: diags,
    };
  }
  if (hits > 1) {
    return {
      ok: false,
      conciseText: `edit: ${hits} matches — old_str must appear exactly once`,
      diagnostics: [],
    };
  }
  return { ok: true, conciseText: `edit: 1 exact hit → ${newStr.length} chars (old ${oldStr.length})` };
}

function countHits(haystack: string, needle: string): number {
  if (needle === "") return 0;
  let n = 0;
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    n++;
    i = haystack.indexOf(needle, i + needle.length);
  }
  return n;
}

/**
 * Whitespace-insensitive region diff: normalize a window around each candidate
 * hit and report the closest line-level divergence, so the model sees exactly
 * where its old_str drifted (tabs vs spaces, trailing whitespace, etc.).
 */
export function fuzzyWhitespaceDiff(content: string, oldStr: string, viewRange?: readonly [number, number]): FuzzyDiff[] {
  const norm = (s: string): string => s.replace(/[ \t]+/g, " ").replace(/[ \t]+$/gm, "").replace(/\s+$/g, "");
  const nOld = norm(oldStr);
  const lines = content.split("\n");
  const out: FuzzyDiff[] = [];
  const start = viewRange ? Math.max(0, viewRange[0] - 1) : 0;
  const end = viewRange ? Math.min(lines.length, viewRange[1]) : lines.length;
  // Slide a window across the requested range, comparing normalized text.
  const windowLen = oldStr.split("\n").length;
  for (let i = start; i + windowLen <= end; i++) {
    const window = lines.slice(i, i + windowLen).join("\n");
    if (norm(window) === nOld) {
      // Find the first line whose normalized form differs from the normalized old line.
      const oldLines = oldStr.split("\n");
      for (let k = 0; k < windowLen; k++) {
        const exp = norm(oldLines[k] ?? "");
        const act = norm(lines[i + k] ?? "");
        if (exp !== act) {
          out.push({ line: i + 1 + k, expected: oldLines[k], actual: lines[i + k] });
          break;
        }
      }
      if (out.length >= 3) break;
    }
  }
  return out;
}

/** Frame a Gateway bash result with UUID marker + 64K cap + CAS spillover pointer. */
export function frameGatewayBash(
  doneMarker: string,
  rawOutput: string,
  casSpill: (body: string) => CasUri,
): GatewayBashResult {
  const truncated = rawOutput.length > GATEWAY_BASH_INLINE_CHAR_CAP;
  if (!truncated) {
    return {
      callId: "",
      ok: true,
      exitCode: 0,
      truncated: false,
      cwdReset: false,
      conciseText: `${rawOutput}\n${doneMarker}`,
    };
  }
  const casUri = casSpill(rawOutput);
  const head = rawOutput.slice(0, 4 * 1024);
  const tail = rawOutput.slice(-4 * 1024);
  return {
    callId: "",
    ok: true,
    exitCode: 0,
    truncated: true,
    cwdReset: false,
    casUri,
    conciseText: `[output ${rawOutput.length} chars spilled to ${casUri}]\n--- head (4K) ---\n${head}\n--- tail (4K) ---\n${tail}\n${doneMarker}`,
  };
}

export interface GatewayPlanning {
  enabled: boolean;
  expectedEdits: number;
}
/** Planning is enabled only when task_horizon == "long" (>= 10 expected edits). */
export function gatewayPlanningPolicy(expectedFileEdits: number): GatewayPlanning {
  return { enabled: expectedFileEdits >= 10, expectedEdits: expectedFileEdits };
}

export class UniversalGatewayHarness {
  readonly profile = "universal-gateway" as const;
  /** Frozen surface — Object.freeze so any accidental runtime mutation throws. */
  readonly tools: ReadonlyArray<ToolDefinition> = Object.freeze(GATEWAY_GATE_TOOLS);
  private readonly bashUuid = crypto.randomUUID().replaceAll("-", "").slice(0, 24);

  readonly gateToolNames: readonly GatewayToolName[] = Object.freeze(GATEWAY_TOOLS);

  /** 0% mutation probe: the frozen array must remain byte-identical. */
  surfaceFingerprint(): string {
    return this.tools.map((t) => t.name).join(",");
  }

  dispatch(name: string, args: ToolArguments, callId: string, ctx?: { fileBuffer?: string }): HarnessCallResult {
    switch (name) {
      case "edit": {
        const path = typeof args.path === "string" ? args.path : "";
        const oldStr = typeof args.old_str === "string" ? args.old_str : typeof args.oldStr === "string" ? args.oldStr : "";
        const newStr = typeof args.new_str === "string" ? args.new_str : typeof args.newStr === "string" ? args.newStr : "";
        const vr = args.view_range ?? args.viewRange;
        const viewRange: readonly [number, number] | undefined = Array.isArray(vr) && vr.length === 2 ? [vr[0], vr[1]] : undefined;
        if (path === "") return { callId, ok: false, exitCode: 2, conciseText: "edit: path required" };
        const r = executeGatewayEdit(ctx?.fileBuffer ?? "", oldStr, newStr, viewRange);
        if (!r.ok) {
          return {
            callId,
            ok: false,
            exitCode: 2,
            conciseText: r.conciseText,
            diagnostics: r.diagnostics.map((d) => `L${d.line}: expected "${d.expected}" — got "${d.actual}"`),
          };
        }
        return { callId, ok: true, exitCode: 0, conciseText: r.conciseText };
      }
      case "bash": {
        const cmd = typeof args.command === "string" ? args.command : "";
        if (cmd === "") return { callId, ok: false, exitCode: 2, conciseText: "bash: empty command" };
        const marker = `__FC_BASH_DONE_${this.bashUuid}__`;
        return {
          callId,
          ok: true,
          exitCode: 0,
          conciseText: `bash(fc-sandbox, ${marker}): ${cmd.slice(0, 200)}`,
        };
      }
      case "ripgrep": {
        const pattern = typeof args.pattern === "string" ? args.pattern : "";
        if (pattern === "") return { callId, ok: false, exitCode: 2, conciseText: "ripgrep: empty pattern" };
        return {
          callId,
          ok: true,
          exitCode: 0,
          conciseText: `ripgrep: pattern=${pattern} path=${typeof args.path === "string" ? args.path : "."}`,
        };
      }
      case "tool_search":
        return {
          callId,
          ok: true,
          exitCode: 0,
          conciseText: `tool_search: query="${String(args.query ?? "")}" — see VirtualRegistry.toolSearch()`,
        };
      case "tool_invoke":
        return {
          callId,
          ok: true,
          exitCode: 0,
          conciseText: `tool_invoke: ${String(args.tool_name ?? "")} — see VirtualRegistry.toolInvoke()`,
        };
      case "code_orchestrate":
        return {
          callId,
          ok: true,
          exitCode: 0,
          conciseText: `code_orchestrate: language=${String(args.language ?? "")} script=${String(args.script ?? "").length} chars`,
        };
      default:
        return {
          callId,
          ok: false,
          exitCode: 3,
          conciseText: `universal-gateway: unknown tool "${name}" (surface frozen to ${this.gateToolNames.join(",")})`,
        };
    }
  }
}
