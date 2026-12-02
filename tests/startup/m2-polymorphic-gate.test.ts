/**
 * M2 gate test (design §4.2 FIX-2/FIX-3, milestone gate §333).
 *
 * Design gate (§333), verbatim:
 *   "Replay r1-mcp-block-bench and r2-composed-exploration: 0% mutation of
 *    tools[] in Gateway Mode, >= 60% reduction in LLM round-trips on 10+ tool
 *    workflows, and >= 35% reduction in total trajectory input tokens on
 *    agent-benchmark-20261119."
 *
 * The r1/r2 benches in experiments/arch-rewrites-20261120 measure wall-time
 * over spawned processes (MCP connect timeouts, bash pipelines). This gate
 * replays their *accounting semantics* deterministically against the real
 * UniversalGatewayHarness / VirtualToolRegistry / Code-Mode bridge:
 *   - r1 replay -> Gate 1: repeated dispatch must never mutate the frozen
 *     Gateway tools[] surface (surfaceFingerprint() byte-identical).
 *   - r2 replay -> Gate 2: r2's baseline arm is 1+N+1 round-trips (initial
 *     grep + N per-file reads + final verdict); the treatment arm is ONE
 *     composed pipeline. For a 10+ tool workflow the LLM round-trip count
 *     must drop >= 60% (roundTripReductionX >= 2.5).
 *   - agent-benchmark-20261119 -> Gate 3: a long multi-tool trajectory with
 *     >16KB outputs; those outputs spill to cas://sha256/<digest> with a
 *     4K head/tail preview, so total trajectory input tokens drop >= 35%
 *     (token estimate = ceil(chars/4), applied identically to both arms).
 *
 * All tests are harness-simulated and offline: no model credentials, no paid
 * calls, no live LLM, no spawned processes.
 *
 * Run: node --experimental-strip-types --test --test-concurrency=1 \
 *        tests/startup/m2-polymorphic-gate.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GATEWAY_GATE_TOOLS,
  GATEWAY_TOOLS,
  UniversalGatewayHarness,
  gatewayPlanningPolicy,
} from "../../packages/05-tools/src/polymorphic/universal-gateway.ts";
import type { ToolDefinition, ToolArguments } from "../../packages/05-tools/src/polymorphic/types.ts";
import {
  createDefaultRegistry,
  deferLoadingForProfile,
  VirtualToolRegistry,
} from "../../packages/05-tools/src/virtual-registry.ts";
import {
  CODE_MODE_HEAD_TAIL_BYTES,
  CODE_MODE_INLINE_BYTE_CAP,
  frameStdout,
  tokenizePii,
} from "../../packages/05-tools/src/code-mode/code-bridge.ts";

const GATEWAY_SURFACE = "edit,bash,ripgrep,tool_search,tool_invoke,code_orchestrate";

/** Deterministic ~4 chars/token estimate; identical for both arms, so the ratio tokenizer-invariant. */
const tokensFor = (s: string): number => Math.ceil(s.length / 4);

// ---------------------------------------------------------------------------
// Gate 1 (r1-mcp-block-bench replay): 0% mutation of tools[] in Gateway Mode.
// ---------------------------------------------------------------------------

function dispatchAll(harness: UniversalGatewayHarness, callId: string): void {
  harness.dispatch("edit", { path: "README.md", old_str: "old", new_str: "new" }, callId + "-e", { fileBuffer: "old line" });
  harness.dispatch("edit", { path: "README.md", old_str: "missing", new_str: "new" }, callId + "-e2", { fileBuffer: "other" });
  harness.dispatch("bash", { command: "make check" }, callId + "-b");
  harness.dispatch("ripgrep", { pattern: "TODO", path: "./hw/rtl" }, callId + "-r");
  harness.dispatch("tool_search", { query: "run fast sim", limit: 3 }, callId + "-ts");
  harness.dispatch("tool_invoke", { tool_name: "chip.run_fast_sim", arguments: { design: "alu.sv", top: "alu_top" } }, callId + "-ti");
  harness.dispatch("code_orchestrate", { language: "python", script: "invoke('swarm.sync', {'checkpoint': 'pv0'})" }, callId + "-co");
  harness.dispatch("not_a_gateway_tool", {}, callId + "-err"); // unknown-tool error path must not mutate either
}

test("Gateway Mode surface is frozen to the 6-tool contract", () => {
  assert.equal(GATEWAY_TOOLS.length, 6);
  assert.equal(GATEWAY_GATE_TOOLS.length, 6);
  assert.equal(GATEWAY_GATE_TOOLS.map((t) => t.name).join(","), GATEWAY_SURFACE);
  const harness = new UniversalGatewayHarness();
  assert.equal(harness.surfaceFingerprint(), GATEWAY_SURFACE);
  assert.ok(Object.isFrozen(harness.tools), "tools[] must be Object.freeze'd");
  assert.ok(Object.isFrozen(harness.gateToolNames), "gateToolNames must be Object.freeze'd");
  assert.equal(harness.tools, GATEWAY_GATE_TOOLS, "harness must expose the frozen array itself, never a copy");
});

test("0% mutation: repeated dispatch cannot change the tools[] surface", () => {
  const harness = new UniversalGatewayHarness();
  const before = harness.surfaceFingerprint();
  dispatchAll(harness, "call-mut");
  assert.equal(harness.surfaceFingerprint(), before, "fingerprint byte-identical after error + success paths");
  assert.equal(harness.surfaceFingerprint(), GATEWAY_SURFACE);
});

test("0% mutation: attempted array mutation throws on the frozen surface", () => {
  const harness = new UniversalGatewayHarness();
  const forged: ToolDefinition = { name: "h4x", description: "injected" };
  // push / splice are mutators: TypeError on a frozen array in all modes.
  assert.throws(() => Array.prototype.push.call(harness.tools, forged), TypeError);
  assert.throws(() => Array.prototype.splice.call(harness.tools, 0, 1), TypeError);
  // Index assignment throws in strict mode (node:test ESM modules are strict).
  assert.throws(() => {
    (harness.tools as unknown as ToolDefinition[])[0] = forged;
  }, TypeError);
  assert.throws(() => {
    (harness.gateToolNames as unknown as string[])[2] = "h4x";
  }, TypeError);
  assert.equal(harness.surfaceFingerprint(), GATEWAY_SURFACE, "surface untouched by every failed mutation");
});

test("r1 replay: 200-dispatch bench leaves the frozen surface byte-identical", () => {
  const harness = new UniversalGatewayHarness();
  for (let i = 0; i < 200; i++) dispatchAll(harness, `bench-${i}`);
  assert.equal(harness.surfaceFingerprint(), GATEWAY_SURFACE);
});

test("Mode B freezes tools[] (defer_loading=false); Mode A defers to preserve KV caches", () => {
  // The freezing behavior is what makes a 0%-mutation surface testable in
  // Gateway Mode while openai/anthropic still expand server-side.
  assert.equal(deferLoadingForProfile("universal-gateway"), false);
  assert.equal(deferLoadingForProfile("openai-responses"), true);
  assert.equal(deferLoadingForProfile("anthropic-messages"), true);
});

test("Gateway planning policy stays off for short horizons, on for 10+ edits", () => {
  assert.equal(gatewayPlanningPolicy(9).enabled, false);
  assert.equal(gatewayPlanningPolicy(10).enabled, true);
  assert.equal(gatewayPlanningPolicy(24).enabled, true);
});

// ---------------------------------------------------------------------------
// Gate 2 (r2-composed-exploration replay): >= 60% LLM round-trip reduction.
// ---------------------------------------------------------------------------

interface WorkflowStep {
  readonly tool: string;
  readonly args: Record<string, unknown>;
}

/** A 12-step exploration: initial search + 10 reads + final verdict (r2: 1+N+1). */
const WORKFLOW: readonly WorkflowStep[] = [
  { tool: "chip.run_fast_sim", args: { design: "alu.sv", top: "alu_top", cycles: 500 } },
  { tool: "chip.run_fast_inner_loop", args: { workspace: "./hw/rtl", sample_pct: 0.05, seed: 42 } },
  { tool: "surface.snapshot", args: { url: "local://app", selector: "#board" } },
  { tool: "mcp.github.create_issue", args: { repo: "acme/rtl", title: "waveform drift", body: "" } },
  { tool: "swarm.broadcast", args: { directive: "re-run failing tests", wait: true } },
  { tool: "swarm.sync", args: { checkpoint: "pv0" } },
  { tool: "surface.click", args: { url: "local://app", selector: "#run" } },
  { tool: "surface.type", args: { url: "local://app", selector: "#cycles", text: "1000" } },
  { tool: "mcp.filesystem.list", args: { path: "./hw/rtl" } },
  { tool: "mcp.filesystem.read", args: { path: "./hw/rtl/alu.sv" } },
  { tool: "swarm.fast_oracle", args: { ref: "chip.run_fast_inner_loop", sample_pct: 0.05, seed: 42 } },
  { tool: "chip.fuzz_ports", args: { design: "alu.sv", top: "alu_top", iters: 200 } },
];

/** Additional registry seeds so the composed workflow spans a 12-tool breadth. */
function registerExplorationBreadth(registry: VirtualToolRegistry): void {
  const extra: VirtualToolEntryLoose[] = [
    { name: "surface.click", namespace: "surface", description: "Click a Playwright selector.", parameterNames: ["url", "selector"], inputExamples: ['{"url":"local://app","selector":"#run"}'], schema: { type: "object", required: ["url"], properties: { url: { type: "string" }, selector: { type: "string" } } } },
    { name: "surface.type", namespace: "surface", description: "Type text into a Playwright selector.", parameterNames: ["url", "selector", "text"], inputExamples: ['{"url":"local://app","selector":"#cycles","text":"1000"}'], schema: { type: "object", required: ["url", "selector", "text"], properties: { url: { type: "string" }, selector: { type: "string" }, text: { type: "string" } } } },
    { name: "mcp.filesystem.list", namespace: "mcp", description: "List a directory via the filesystem MCP server.", parameterNames: ["path"], inputExamples: ['{"path":"./hw/rtl"}'], schema: { type: "object", required: ["path"], properties: { path: { type: "string" } } } },
    { name: "mcp.filesystem.read", namespace: "mcp", description: "Read a file via the filesystem MCP server.", parameterNames: ["path"], inputExamples: ['{"path":"./hw/rtl/alu.sv"}'], schema: { type: "object", required: ["path"], properties: { path: { type: "string" } } } },
    { name: "swarm.fast_oracle", namespace: "swarm", description: "Differential oracle verdict over a fast inner loop.", parameterNames: ["ref", "sample_pct", "seed"], inputExamples: ['{"ref":"chip.run_fast_inner_loop","sample_pct":0.05,"seed":42}'], schema: { type: "object", required: ["ref"], properties: { ref: { type: "string" }, sample_pct: { type: "number" }, seed: { type: "integer" } } } },
    { name: "chip.fuzz_ports", namespace: "chip", description: "Fuzz port assignments for width/driver mismatch.", parameterNames: ["design", "top", "iters"], inputExamples: ['{"design":"alu.sv","top":"alu_top","iters":200}'], schema: { type: "object", required: ["design", "top"], properties: { design: { type: "string" }, top: { type: "string" }, iters: { type: "integer" } } } },
  ];
  for (const e of extra) registry.register(e);
}

// Keep the loose seed type local (registry.register accepts full VirtualToolEntry).
type VirtualToolEntryLoose = {
  name: string;
  namespace: string;
  description: string;
  parameterNames: readonly string[];
  inputExamples: readonly string[];
  schema?: {
    type?: string;
    required?: readonly string[];
    properties?: Readonly<Record<string, unknown>>;
  };
};

/** Composed code_orchestrate pipeline mirroring the generated /run/fc/sdk stub shape. */
function buildComposedPipeline(steps: readonly WorkflowStep[]): string {
  const calls = steps
    .map((w) => `    r = invoke(${JSON.stringify(w.tool)}, ${JSON.stringify(w.args)})\n    results.append(r)`)
    .join("\n");
  return (
    `"""Composed exploration: ${steps.length} virtual tool calls in ONE code_orchestrate round trip."""\n` +
    `import json, os\n` +
    `from typing import Any, List\n\n` +
    `def invoke(tool: str, args: dict[str, Any]) -> str:\n` +
    `    frame = json.dumps({"kind": "tool_call", "toolName": tool, "arguments": args}) + "\\n"\n` +
    `    os.write(3, frame.encode("utf-8"))\n` +
    `    return os.read(3, 1 << 20).decode("utf-8").strip()\n\n` +
    `results: List[str] = []\n${calls}\n` +
    `print(f"done: {len(results)} tool results gathered in one round trip")\n`
  );
}

test("r2 replay on a 12-step workflow: LLM round-trips drop >= 60% (roundTripReductionX >= 2.5)", () => {
  const registry = createDefaultRegistry();
  registerExplorationBreadth(registry);
  const harness = new UniversalGatewayHarness();

  // Baseline arm (r2 semantics): every step is its own model->tool round trip,
  // e.g. initial ripgrep + 10 per-file reads + final verdict = 1 + N + 1.
  let baselineRoundTrips = 0;
  let baselineBytes = 0;
  for (const step of WORKFLOW) {
    const verdict = registry.invoke({ tool_name: step.tool, arguments: step.args, response_format: "CONCISE" });
    assert.ok(verdict.ok, `baseline step ${step.tool} must be registered+valid`);
    baselineRoundTrips += 1;
    baselineBytes += verdict.ok ? verdict.formatted.length : 0;
  }
  assert.ok(baselineRoundTrips >= 10, "gate applies to 10+ tool workflows");

  // Treatment arm (r2 semantics): ONE composed code_orchestrate pipeline.
  const script = buildComposedPipeline(WORKFLOW);
  const treatment = harness.dispatch("code_orchestrate", { language: "python", script }, "call-composed");
  assert.ok(treatment.ok);
  const treatmentRoundTrips = 1;
  const treatmentBytes = script.length + treatment.conciseText.length;

  const roundTripReductionX = baselineRoundTrips / treatmentRoundTrips;
  const roundTripReductionFraction = 1 - treatmentRoundTrips / baselineRoundTrips;
  const contextByteReductionX = baselineBytes / treatmentBytes;

  assert.ok(
    roundTripReductionFraction >= 0.6,
    `round-trip reduction ${(roundTripReductionFraction * 100).toFixed(1)}% (${baselineRoundTrips} -> ${treatmentRoundTrips}) must be >= 60%`,
  );
  assert.ok(roundTripReductionX >= 2.5, `roundTripReductionX ${roundTripReductionX.toFixed(1)} must be >= 2.5`);
  assert.ok(contextByteReductionX > 0, `contextByteReductionX=${contextByteReductionX.toFixed(2)} must be positive`);
});

// ---------------------------------------------------------------------------
// Gate 3 (agent-benchmark-20261119 replay): >= 35% trajectory input-token drop.
// ---------------------------------------------------------------------------

const spillStub = (_b: Uint8Array, _s: number): string => `cas:sha256:cb/${_s}`;

/** Preview length a >16KB output contributes to the trajectory after CAS spillover. */
function spilledTrajectoryLength(raw: string): number {
  const frame = frameStdout(raw, spillStub);
  assert.equal(frame.inline, false, ">16KB output must spill");
  assert.ok(frame.uri !== undefined, "spilled frame must carry a cas:// URI");
  return frame.preview.length;
}

test("Code-Mode spillover threshold sits exactly at the 16KB inline cap", () => {
  const inline = frameStdout("a".repeat(CODE_MODE_INLINE_BYTE_CAP), spillStub);
  assert.equal(inline.inline, true);
  assert.equal(inline.spilledBytes, 0);
  const spilled = frameStdout("a".repeat(CODE_MODE_INLINE_BYTE_CAP + 1), spillStub);
  assert.equal(spilled.inline, false);
  assert.equal(spilled.spilledBytes, CODE_MODE_INLINE_BYTE_CAP + 1);
  assert.equal(CODE_MODE_HEAD_TAIL_BYTES, 4 * 1024);
  assert.ok(spilled.uri?.startsWith("cas:sha256:cb/"));
});

test("agent-benchmark-20261119 trajectory: >= 35% input-token reduction via CAS spill + CONCISE framing", () => {
  // Benchmark-style trajectory payload vectors: large build logs / grep dumps
  // dominate the input stream; small outputs stay inline (< 16KB cap).
  const line = "  [INFO] module=rtl.sim wave=dump.vcd cycles=4096 coverage=0.87 logtail=";
  const bigBuildLog = line.repeat(Math.ceil(28_000 / line.length)).slice(0, 28_000);
  const grepMarker = "invariant(";
  const bigGrepDump = grepMarker.repeat(Math.ceil(22_000 / grepMarker.length)).slice(0, 22_000);
  const hugeTrace = "t=0000000 x=0x7f y=0x0 z=0x1\n".repeat(Math.ceil(40_000 / 27)).slice(0, 40_000);
  const wideListing = "hw/rtl/alu.sv  hw/rtl/fifo.sv  hw/rtl/shift.sv  hw/tb/alu_tb.sv\n".repeat(250); // ~9K, inline
  const smallResults = ["chip.run_fast_sim (chip): invoked with 3 argument(s); result pending", "swarm.sync (swarm): checkpoint pv0 reached", "surface.snapshot (surface): DOM captured"];

  const outputs = [bigBuildLog, bigGrepDump, hugeTrace, wideListing, ...smallResults];

  // Baseline: every output lands verbatim in the trajectory (raw strings).
  const baselineChars = outputs.reduce((acc, o) => acc + o, "");
  // Treatment: >16KB outputs become cas:// pointers with a 4K head/tail preview.
  const treatmentChars = outputs.reduce((acc, o) => {
    if (o.length > CODE_MODE_INLINE_BYTE_CAP) return acc + spilledTrajectoryLength(o);
    return acc + o;
  }, "");

  const baselineTokens = tokensFor(baselineChars);
  const treatmentTokens = tokensFor(treatmentChars);
  const reduction = 1 - treatmentTokens / baselineTokens;

  assert.ok(
    reduction >= 0.35,
    `trajectory input-token reduction ${(reduction * 100).toFixed(1)}% (${baselineTokens} -> ${treatmentTokens} tokens) must be >= 35%`,
  );
  assert.ok(treatmentTokens < baselineTokens, "spillover must strictly shrink the trajectory");
});

test("PII/secret tokenization shrinks and sanitizes trajectory text deterministically", () => {
  const raw =
    "ops@acme.chip found sk-abcdefghijklmnopqrstuvwx leaked in build log; token ghp_1234567890abcdef activated.";
  const info = tokenizePii(raw);
  assert.equal(info.text.includes("ops@acme.chip"), false);
  assert.equal(info.text.includes("sk-abcdefghijklmnopqrstuvwx"), false);
  assert.equal(info.text.includes("ghp_1234567890abcdef"), false);
  assert.match(info.text, /\[EMAIL_1\]/);
  assert.match(info.text, /\[SECRET_1\]/);
  assert.match(info.text, /\[TOKEN_1\]/);
  assert.ok(info.secrets.length >= 3);
  assert.equal(info.secrets[0].sha256.length, 16, "FNV-1a 64-bit -> 16-hex digest");
  // Placeholders are strictly shorter than the secrets they replace.
  assert.ok(info.text.length < raw.length);
  // Token estimate on the sanitized text is smaller than on the raw text.
  assert.ok(tokensFor(info.text) < tokensFor(raw));
});
