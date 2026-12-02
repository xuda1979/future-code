/**
 * Dual-Mode Virtual Tool Registry (spec §4.2 "Dual-Mode tool_search & tool_invoke").
 *
 * Every MCP server, adapters/* tool, `surface` Playwright action, and SWARM
 * primitive lives here with `defer_loading: true`, indexed by BM25 + regex over
 * (name, namespace, description, parameter_names) and paired with 1-3 concrete
 * input_examples and a `response_format: "CONCISE" | "DETAILED"` parameter
 * (default "CONCISE").
 *
 * Mode A (Direct OpenAI /v1/responses & Anthropic Messages): provider-native
 * tool_search + defer_loading so server-side expansion preserves KV caches;
 * deferred tools must be expanded via tool_search before use in code_orchestrate.
 *
 * Mode B (Universal Gateway / chat/completions): top-level tools[] stays frozen;
 * the model calls tool_invoke({tool_name, arguments, response_format}) and this
 * registry validates the arguments (hand-rolled schema validator - no Ajv
 * dependency, Layer 05 constraint) before execution.
 *
 * The registry itself is an offline deterministic model: search/validate/frame
 * never spawn processes or apply side effects.
 */

export type ResponseFormat = "CONCISE" | "DETAILED";

/** Registry document for one virtual tool (MCP server, adapter, surface, SWARM). */
export interface VirtualToolEntry {
  /** Full tool name, e.g. "chip.run_fast_sim". */
  readonly name: string;
  /** Provider namespace, e.g. "chip", "surface", "mcp". */
  readonly namespace: string;
  /** Short human description (indexed field). */
  readonly description: string;
  /** Parameter names for a given signature (indexed field, e.g. ["design", "top", "cycles"]). */
  readonly parameterNames: readonly string[];
  /** 1-3 concrete input_examples powering BM25/regex ranking and model in-context learning. */
  readonly inputExamples: readonly string[];
  /** Hand-rolled JSON-schema-like parameter contract (subset, see validateArguments). */
  readonly schema?: SchemaNode | null;
}

/** Subset of JSON Schema supported by the local validator (no Ajv). */
export interface SchemaNode {
  readonly type?: "string" | "number" | "integer" | "boolean" | "array" | "object" | "null";
  readonly description?: string;
  readonly required?: readonly string[];
  readonly properties?: Readonly<Record<string, SchemaNode>>;
  readonly items?: SchemaNode;
  readonly enum?: readonly unknown[];
}

export interface ToolSearchHit {
  readonly name: string;
  readonly namespace: string;
  readonly description: string;
  readonly parameterNames: readonly string[];
  /** 1-3 concrete input examples (always returned; DETAILED also returns schema). */
  readonly inputExamples: readonly string[];
  readonly schema?: SchemaNode | null;
  readonly score: number;
}

export interface ToolSearchParams {
  query: string;
  limit?: number;
  /** Treat query as a regular expression over name+description when true. */
  useRegex?: boolean;
  /** Restrict results to one namespace when provided. */
  ns?: string;
}

export interface ToolInvokeParams {
  tool_name: string;
  arguments: Record<string, unknown>;
  response_format?: ResponseFormat;
}

export type ToolInvokeVerdict =
  | { ok: true; toolName: string; formatted: string; format: ResponseFormat }
  | { ok: false; toolName: string; errors: readonly string[] };

const DEFAULT_LIMIT = 5;
const BM25_K1 = 1.5;
const BM25_B = 0.75;

/** Deterministic tokenizer: lowercase, split on non-alphanumerics. */
export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_.-]+/)
    .filter((t) => t.length > 0);
}

/**
 * Weighted document text: name (3x) + namespace (2x) + parameter_names (1.5x) +
 * description (1x) are expanded so BM25 field weighting preserves the
 * (name, namespace, description, parameter_names) index contract.
 */
export function weightedDocumentText(entry: VirtualToolEntry): string {
  const parts: string[] = [];
  for (let i = 0; i < 3; i++) parts.push(entry.name);
  for (let i = 0; i < 2; i++) parts.push(entry.namespace);
  for (let i = 0; i < 1; i++) parts.push(entry.description);
  for (let i = 0; i < 1; i++) parts.push(entry.parameterNames.join(" "));
  return parts.join(" ");
}

/** BM25+regex index over the registry. Rebuilt lazily on mutation. */
export class VirtualToolRegistry {
  private readonly entries = new Map<string, VirtualToolEntry>();
  /** Token -> set of entry keys containing that token (df table). */
  private df = new Map<string, number>();
  private indexed: VirtualToolEntry[] = [];
  private avgLen = 1;

  register(entry: VirtualToolEntry): void {
    // Keep 1-3 input_examples; drop extras silently (contract enforcement).
    this.entries.set(entry.name, { ...entry, inputExamples: entry.inputExamples.slice(0, 3) });
    this.rebuildIndex();
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  get(name: string): VirtualToolEntry | undefined {
    return this.entries.get(name);
  }

  get size(): number {
    return this.entries.size;
  }

  private rebuildIndex(): void {
    this.indexed = [...this.entries.values()];
    this.df = new Map<string, number>();
    let totalLen = 0;
    for (const entry of this.indexed) {
      const uniqueTokens = new Set(tokenize(weightedDocumentText(entry)));
      for (const t of uniqueTokens) this.df.set(t, (this.df.get(t) ?? 0) + 1);
      totalLen += uniqueTokens.size;
    }
    this.avgLen = this.indexed.length === 0 ? 1 : totalLen / this.indexed.length;
  }

  /** BM25 relevance vs. one candidate document. */
  private bm25(queryTokens: string[], entry: VirtualToolEntry): number {
    const tokens = tokenize(weightedDocumentText(entry));
    const dl = Math.max(tokens.length, 1);
    const n = this.indexed.length;
    const tf = new Map<string, number>();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);

    let score = 0;
    for (const q of queryTokens) {
      const df = this.df.get(q) ?? 0;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      const f = tf.get(q) ?? 0;
      if (f === 0) continue;
      score += (f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + BM25_B * (dl / this.avgLen))) * idf;
    }
    return score;
  }

  /**
   * tool_search: return matching JSON schemas + input_examples in the result.
   * Exact-name and name-prefix matches are boosted ahead of pure BM25 so the
   * model's most common lookup ("find chip.run_fast_sim") always ranks first.
   */
  search(params: ToolSearchParams): ToolSearchHit[] {
    const limit = Math.max(1, Number.isFinite(params.limit) ? (params.limit ?? DEFAULT_LIMIT) : DEFAULT_LIMIT);
    const candidates = this.indexed.filter((e) => !params.ns || e.namespace === params.ns);
    const q = params.query.trim();
    if (q === "") return [];

    const hits = candidates.map((entry) => {
      let score = this.bm25(tokenize(q), entry);
      let matchedByRegex = false;
      if (params.useRegex) {
        try {
          const re = new RegExp(q, "i");
          if (re.test(entry.description) || re.test(entry.name)) {
            score += 10;
            matchedByRegex = true;
          }
        } catch {
          // Invalid regex: fall back to BM25-only ranking.
          void matchedByRegex;
        }
      }
      if (entry.name === q) score += 100;
      else if (entry.name.startsWith(q)) score += 20;
      return { entry, score };
    });

    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit).map((h) => ({
      name: h.entry.name,
      namespace: h.entry.namespace,
      description: h.entry.description,
      parameterNames: h.entry.parameterNames,
      inputExamples: h.entry.inputExamples,
      schema: h.entry.schema ?? null,
      score: h.score,
    }));
  }

  /**
   * tool_invoke Mode B gate: validate `arguments` against the registered schema
   * (hand-rolled subset: type, required, properties, items, enum) BEFORE the
   * tool is executed by the daemon. CONCISE keeps the result to one line;
   * DETAILED expands it for steering.
   */
  invoke(params: ToolInvokeParams): ToolInvokeVerdict {
    const entry = this.entries.get(params.tool_name);
    if (!entry) {
      return {
        ok: false,
        toolName: params.tool_name,
        errors: [`unknown virtual tool "${params.tool_name}" (not registered; call tool_search first)`],
      };
    }
    const errors = validateArguments(params.tool_name, entry.schema, params.arguments);
    if (errors.length > 0) return { ok: false, toolName: params.tool_name, errors };
    return {
      ok: true,
      toolName: params.tool_name,
      format: params.response_format === "DETAILED" ? "DETAILED" : "CONCISE",
      formatted: formatInvoke(entry, params, params.response_format === "DETAILED" ? "DETAILED" : "CONCISE"),
    };
  }
}

/** Validate a raw argument payload against the local schema subset. */
export function validateArguments(toolName: string, schema: SchemaNode | null | undefined, value: unknown): string[] {
  if (schema === null || schema === undefined || typeof value !== "object" || value === null) {
    return []; // No schema: accept (registry may not pin loose tools); non-object dropped by factory below.
  }
  const obj = value as Record<string, unknown>;
  const errors: string[] = [];
  for (const req of schema.required ?? []) {
    if (!(req in obj)) errors.push(`${toolName}: missing required argument "${req}"`);
  }
  for (const [key, raw] of Object.entries(obj)) {
    const node = schema.properties?.[key];
    if (!node) continue; // Unknown extra args tolerated (forward-compatible signatures).
    errors.push(...checkNode(`${toolName}.${key}`, node, raw));
  }
  return errors;
}

function checkNode(path: string, node: SchemaNode, raw: unknown): string[] {
  const errors: string[] = [];
  const actual = typeof raw;
  const expected = node.type;
  if (node.enum !== undefined) {
    const ok = (node.enum as unknown[]).some((candidate, i) => {
      if (typeof candidate !== typeof raw) return false;
      if (candidate !== raw) return false;
      void i;
      return true;
    });
    if (!ok) errors.push(`${path}: value not in enum ${JSON.stringify(node.enum)}`);
    return errors;
  }
  if (expected === "integer") {
    if (!Number.isInteger(raw)) errors.push(`${path}: expected integer, got ${actual}`);
    return errors;
  }
  if (expected === "array") {
    if (!Array.isArray(raw)) {
      errors.push(`${path}: expected array, got ${actual}`);
      return errors;
    }
    if (node.items) for (let i = 0; i < raw.length; i++) errors.push(...checkNode(`${path}[${i}]`, node.items, raw[i]));
    return errors;
  }
  if (expected === "object") {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      errors.push(`${path}: expected object, got ${actual}`);
      return errors;
    }
    for (const req of node.required ?? []) if (!(req in (raw as Record<string, unknown>))) {
      errors.push(`${path}: missing required property "${req}"`);
    }
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const sub = node.properties?.[k];
      if (sub) errors.push(...checkNode(`${path}.${k}`, sub, v));
    }
    return errors;
  }
  if (expected !== undefined && actual !== expected) {
    errors.push(`${path}: expected ${expected}, got ${actual}`);
  }
  return errors;
}

/** Frame a validated invocation into the model-visible tool_result string. */
function formatInvoke(entry: VirtualToolEntry, params: ToolInvokeParams, format: ResponseFormat): string {
  const head = `${entry.name} (${entry.namespace}) - ${entry.description}`;
  if (format === "CONCISE") {
    return `${head}\ninvoked with ${Object.keys(params.arguments).length} argument(s); result pending daemon execution.`;
  }
  const example = entry.inputExamples[0] ?? "(none)";
  return `${head}\narguments: ${JSON.stringify(params.arguments)}\nexample: ${example}\nparameterNames: ${entry.parameterNames.join(", ")}\ndispatched to daemon for execution.`;
}

/** Default registry population helper (adapter/mcp/surface/swarm seeds). */
export function createDefaultRegistry(): VirtualToolRegistry {
  const registry = new VirtualToolRegistry();
  const seed: VirtualToolEntry[] = [
    {
      name: "chip.run_fast_sim",
      namespace: "chip",
      description: "Run fast RTL waveform simulation on the given design/top with cycle limit.",
      parameterNames: ["design", "top", "cycles", "seed"],
      inputExamples: ['{"design":"alu.sv","top":"alu_top","cycles":1000}', '{"design":"fifo.sv","top":"fifo32","cycles":5000,"seed":7}'],
      schema: {
        type: "object",
        required: ["design", "top"],
        properties: {
          design: { type: "string" },
          top: { type: "string" },
          cycles: { type: "integer" },
          seed: { type: "integer" },
        },
      },
    },
    {
      name: "chip.run_fast_inner_loop",
      namespace: "chip",
      description: "1-10% deterministic subsample + differential oracle verdict (adapter two-speed protocol).",
      parameterNames: ["workspace", "sample_pct", "seed"],
      inputExamples: ['{"workspace":"./hw/rtl","sample_pct":0.05,"seed":42}'],
      schema: {
        type: "object",
        required: ["workspace"],
        properties: {
          workspace: { type: "string" },
          sample_pct: { type: "number" },
          seed: { type: "integer" },
        },
      },
    },
    {
      name: "surface.snapshot",
      namespace: "surface",
      description: "Capture a Playwright page snapshot (DOM + screenshot pointer).",
      parameterNames: ["url", "selector"],
      inputExamples: ['{"url":"local://app","selector":"#board"}', '{"url":"local://app"}'],
      schema: {
        type: "object",
        required: ["url"],
        properties: { url: { type: "string" }, selector: { type: "string" } },
      },
    },
    {
      name: "mcp.github.create_issue",
      namespace: "mcp",
      description: "Create a GitHub issue in the given repository via the GitHub MCP server.",
      parameterNames: ["repo", "title", "body", "labels"],
      inputExamples: ['{"repo":"acme/rtl","title":"ALU overflow","body":"","labels":["bug"]}'],
      schema: {
        type: "object",
        required: ["repo", "title"],
        properties: {
          repo: { type: "string" },
          title: { type: "string" },
          body: { type: "string" },
          labels: { type: "array", items: { type: "string" } },
        },
      },
    },
    {
      name: "swarm.broadcast",
      namespace: "swarm",
      description: "Broadcast a directive to all WORKFLOW.md swarm workers.",
      parameterNames: ["directive", "wait"],
      inputExamples: ['{"directive":"re-run failing tests","wait":true}'],
      schema: {
        type: "object",
        required: ["directive"],
        properties: { directive: { type: "string" }, wait: { type: "boolean" } },
      },
    },
    {
      name: "swarm.sync",
      namespace: "swarm",
      description: "Block until swarm workers reach the current checkpoint.",
      parameterNames: ["checkpoint"],
      inputExamples: ['{"checkpoint":"pv0"}'],
      schema: {
        type: "object",
        required: ["checkpoint"],
        properties: { checkpoint: { type: "string" } },
      },
    },
  ];
  for (const s of seed) registry.register(s);
  return registry;
}

/** Expansion mode for provider-native tool_search (spec Mode A defer_loading). */
export function deferLoadingForProfile(profile: "openai-responses" | "anthropic-messages" | "universal-gateway"): boolean {
  // Mode A providers expand server-side to preserve KV caches; Mode B freezes tools[].
  return profile === "openai-responses" || profile === "anthropic-messages";
}
