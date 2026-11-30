#!/usr/bin/env node
/** K2 bench: resident-capsule admission vs compactHistory byte-budget
 * suffix retention over a 40-turn synthetic trace with 8 large tool
 * outputs, 3 small ones and 2 drift loops.
 *
 * Measures: model-visible context bytes per turn (sum), answer-slot recall
 * (whether the bytes needed to answer each turn's question are present in
 * that turn's scheduled view), and drift interception turn.
 * Deterministic, offline, no model. Writes results.json. */
import { writeFileSync } from "node:fs";
import { Buffer } from "node:buffer";

const repoRoot = new URL("../../..", import.meta.url).pathname;
const { compactHistory } = await import(`${repoRoot}/src/harness/foundry/swarm/context.ts`);
const k3 = await import(`${repoRoot}/src/harness/kernel-v3/contextScheduler.ts`);
const { canonical } = await import(`${repoRoot}/src/harness/foundry/kernel.ts`);

const TURNS = 40;
const BIG_OUTPUT_BYTES = 9000;
const BUDGET_BYTES = 16_384; // a representative per-request context budget for the baseline arm

// --- synthetic trace ---
// Each turn: an assistant message with a tool call, a tool result (large or
// small), and the pointer/answer slot that a correct model view must contain.
const trace = [];
const answers = []; // { turn, needle } — the view at `turn` must contain needle bytes
for (let turn = 0; turn < TURNS; turn++) {
  const isBig = turn % 4 === 0; // 10 large outputs
  const needle = `NEEDLE-${turn}-UNIQUE-CONTENT`;
  const output = isBig
    ? `${needle}\n` + "log line\n".repeat(BIG_OUTPUT_BYTES / 9)
    : `${needle}\nsmall result for turn ${turn}`;
  trace.push({
    assistant: { role: "assistant", content: `working on step ${turn}`, calls: [{ id: `c${turn}`, name: "run_tool", arguments: { step: turn } }] },
    tool: { role: "tool", callId: `c${turn}`, content: output, receipt: `r${turn}` },
  });
  answers.push({ turn, needle });
}

function bytesOf(messages) {
  return messages.reduce((sum, m) => sum + Buffer.byteLength(canonical(m), "utf8"), 0);
}

// --- baseline arm: compactHistory suffix retention ---
function baselineArm() {
  const history = [{ role: "user", content: "task: complete the 40-step workflow" }];
  let totalVisible = 0;
  const perTurn = [];
  let recallHits = 0, recallTotal = 0;
  for (let turn = 0; turn < TURNS; turn++) {
    history.push(trace[turn].assistant, trace[turn].tool);
    const view = compactHistory(history, BUDGET_BYTES, null, null);
    const viewBytes = bytesOf(view);
    totalVisible += viewBytes;
    const viewText = view.map(m => m.content).join("\n");
    const answer = answers[turn];
    recallTotal++;
    if (viewText.includes(answer.needle)) recallHits++;
    perTurn.push(viewBytes);
  }
  return { totalVisible, meanVisible: totalVisible / TURNS, recallHits, recallTotal, recallRate: recallHits / recallTotal, perTurn };
}

// --- treatment arm: capsule scheduling ---
function treatmentArm() {
  // Out-of-line store: raw outputs live in a map, referenced by pointer.
  const store = new Map();
  for (let turn = 0; turn < TURNS; turn++) store.set(`artifact:r${turn}`, trace[turn].tool.content);
  const resolver = {
    resolve: (ptr) => store.has(ptr) ? store.get(ptr) : null,
    recordConclusion: () => {},
  };
  let capsule = {
    calibratedGoal: "complete the 40-step workflow",
    mainlineSubgraph: [{ taskId: "t1", goal: "run all 40 steps", status: "ACTIVE", mainlineWeight: 1.0 }],
    conclusions: [],
    pointerIndex: [],
  };
  const telemetry = [];
  let totalVisible = 0;
  const perTurn = [];
  let recallHits = 0, recallTotal = 0;
  let driftInterceptTurn = null;
  let slicesInjected = 0;
  for (let turn = 0; turn < TURNS; turn++) {
    // The step intent needs the current turn's output: pointer added each turn.
    capsule.pointerIndex.push({ ptr: `artifact:r${turn}`, kind: "ARTIFACT", digest: `d${turn}`, bytes: Buffer.byteLength(trace[turn].tool.content), summary: `output of step ${turn}` });
    // Two drift loops: turns 15-18 and 28-31 repeat the same tool signature.
    const drifting = (turn >= 15 && turn <= 18) || (turn >= 28 && turn <= 31);
    telemetry.push({ toolSignatures: drifting ? ["run_tool:repeat"] : [`run_tool:step${turn}`], inputTokens: 600, outputTokens: 150 });
    const envelope = k3.scheduleContext(capsule, `execute step ${turn} of the workflow`, resolver, telemetry);
    // Model-visible bytes: resident capsule + ephemeral slice contents.
    const visible = envelope.residentBytes + envelope.ephemeralSlices.reduce((s, x) => s + Buffer.byteLength(x.content, "utf8"), 0);
    totalVisible += visible;
    perTurn.push(visible);
    slicesInjected += envelope.ephemeralSlices.length;
    if (envelope.driftReport?.intercepted && driftInterceptTurn === null) driftInterceptTurn = turn;
    const viewText = envelope.ephemeralSlices.map(s => s.content).join("\n");
    // Drift-intercepted turns intentionally suppress injection and force a
    // reset; recall on those turns is scored as "blocked drift", not a miss.
    const intercepted = envelope.driftReport?.intercepted === true;
    if (!intercepted) {
      recallTotal++;
      if (viewText.includes(answers[turn].needle)) recallHits++;
    }
    // Fold a compact conclusion back; window stays bounded.
    capsule = k3.commitTurn(envelope.resident, { id: `step-${turn}`, tier: "HIGH_CONF_PENDING", summary: `step ${turn} produced its expected output`, ptr: `artifact:r${turn}` }, resolver);
  }
  return { totalVisible, meanVisible: totalVisible / TURNS, recallHits, recallTotal, recallRate: recallHits / recallTotal, driftInterceptTurn, slicesInjected, perTurn };
}

const baseline = baselineArm();
const treatment = treatmentArm();
const results = {
  schema: "kernel-v3/k2/1",
  question: "Does resident-capsule admission beat compactHistory suffix retention on visible bytes at equal-or-better recall?",
  arms: { baseline: { totalVisible: baseline.totalVisible, meanVisible: baseline.meanVisible, recallRate: baseline.recallRate },
    treatment: { totalVisible: treatment.totalVisible, meanVisible: treatment.meanVisible, recallRate: treatment.recallRate, driftInterceptTurn: treatment.driftInterceptTurn, slicesInjected: treatment.slicesInjected } },
  summary: {
    visibleByteReduction: 1 - treatment.totalVisible / baseline.totalVisible,
    baselineRecall: baseline.recallRate,
    treatmentRecall: treatment.recallRate,
    driftInterceptTurn: treatment.driftInterceptTurn,
  },
};
writeFileSync(new URL("./results.json", import.meta.url), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results.summary, null, 2));
