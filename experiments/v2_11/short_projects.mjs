// Short, scripted A/Bs through the production Swarm scheduler and verifier.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const baseline = "f679ab6ae86b304a89293fb330f559ff739f78df";
const [basePath, candidatePath = resolve(import.meta.dirname, "../.."), repeat = "3", fixedDelay = "0"] = process.argv.slice(2);
const repetitions = Number(repeat);
const providerDelayMs = Number(fixedDelay);
assert.ok(basePath && Number.isSafeInteger(repetitions) && repetitions >= 2 && repetitions <= 8,
  "usage: short_projects.mjs BASELINE_CHECKOUT [CANDIDATE_CHECKOUT] [REPETITIONS 2..8] [PROVIDER_DELAY_MS]");
assert.ok(Number.isSafeInteger(providerDelayMs) && providerDelayMs >= 0 && providerDelayMs <= 2000,
  "provider delay must be between 0 and 2000 ms");
const git = (path, ...args) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8" }).trim();
assert.equal(git(basePath, "rev-parse", "HEAD"), baseline, "baseline must be pinned");
const head = git(candidatePath, "rev-parse", "HEAD");
for (const checkout of [basePath, candidatePath]) git(checkout, "diff", "--quiet", "HEAD", "--");

const graph = [
  ["a", [], 3], ["b", [], 5], ["c", ["a", "b"], 12],
  ["d", ["c"], 14], ["e", ["c"], 19], ["f", ["d", "e"], 34],
];
const suites = [
  { name: "direct", graph: graph.slice(0, 1), defects: [] },
  { name: "six-module", graph, defects: [] },
  { name: "six-module-detours", graph, defects: ["a", "e"] },
];
const monitor = "FC_V211_FIXTURE_CHECK_LOG";
const checkCode = `
import { appendFileSync, readFileSync } from "node:fs";
const graph = JSON.parse(readFileSync("checks/graph.json", "utf8"));
const target = process.argv[2];
const checks = target === "root" ? graph : graph.filter(row => row[0] === target);
const read = id => Number(readFileSync("src/" + id + ".txt", "utf8").trim());
const pass = checks.length > 0 && checks.every(([id, deps, expected]) =>
  read(id) === expected && deps.every(dep => read(dep) === graph.find(row => row[0] === dep)[2]));
appendFileSync(process.env.FC_V211_FIXTURE_CHECK_LOG, JSON.stringify({ target, pass }) + "\\n");
process.exitCode = pass ? 0 : 9;
`;
const scratch = mkdtempSync(join(tmpdir(), "future-v211-short-projects-"));
const load = (path, name) => import(pathToFileURL(resolve(path, name)).href);
const loadArm = async path => {
  const [{ Store }, { initializeSwarm }, { superviseSwarm }, { spec }] = await Promise.all([
    load(path, "src/harness/foundry/store.ts"), load(path, "src/harness/foundry/swarm/host.ts"),
    load(path, "src/harness/foundry/swarm/supervisor.ts"), load(path, "tests/foundry/swarm-fixtures.ts"),
  ]);
  return { Store, initializeSwarm, superviseSwarm, spec };
};
const older = await loadArm(basePath), newer = await loadArm(candidatePath);
const labels = ["baseline", "closure", "restricted"];

function provider(suite) {
  const known = new Map(suite.graph.map(([id, , expected]) => [id, expected]));
  const turns = new Map();
  let bytes = 0, requests = 0;
  const fetcher = async (_url, options) => {
    bytes += Buffer.byteLength(options.body);
    requests++;
    const { messages } = JSON.parse(options.body);
    const id = messages.filter(message => message.role === "user" && typeof message.content === "string")
      .map(message => { try { return JSON.parse(message.content)?.task?.id; } catch { return null; } })
      .find(value => known.has(value));
    assert.ok(id, "provider requires an original milestone binding");
    const turn = turns.get(id) ?? 0;
    turns.set(id, turn + 1);
    const read = { name: "read_file", arguments: { path: "src/unrelated.txt" } };
    const write = value => ({ name: "write_file", arguments: { path: "src/" + id + ".txt", content: value + "\n" } });
    const check = { name: "run_check", arguments: { name: id } };
    let actions = [];
    if (!suite.defects.includes(id)) {
      if (turn === 0) actions = [write(known.get(id)), check];
    } else if (turn === 0) actions = [read, write(-1), check];
    else if (turn === 1) actions = [check];
    else if (turn === 2) actions = [write(known.get(id)), check];
    const tool_calls = actions.map((call, i) => ({ id: `${id}-${turn}-${i}`, type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.arguments) } }));
    if (providerDelayMs) await delay(providerDelayMs, undefined, { signal: options.signal });
    return Response.json({ choices: [{ finish_reason: actions.length ? "tool_calls" : "stop",
      message: { role: "assistant", content: actions.length ? "" : "Candidate ready", ...(actions.length ? { tool_calls } : {}) } }] });
  };
  return { fetcher, measure: () => ({ requests, request_bytes: bytes }) };
}

async function run(label, suite, repetition) {
  const runtime = label === "baseline" ? older : newer;
  const folder = join(scratch, label + "-" + suite.name + "-" + repetition);
  const repo = join(folder, "repo"), checks = join(repo, "checks");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(checks);
  for (const [id] of suite.graph) writeFileSync(join(repo, "src", id + ".txt"), "0\n");
  writeFileSync(join(repo, "src/unrelated.txt"), "Unrelated source and historical checks\n".repeat(220));
  writeFileSync(join(checks, "graph.json"), JSON.stringify(suite.graph));
  writeFileSync(join(checks, "verify.mjs"), checkCode);
  git(repo, "init", "-q");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "fixture");
  const s = older.spec(repo);
  s.recipe.parallelism = 2;
  s.recipe.timeoutMs = 40000;
  s.budget.maxRequests = 50;
  s.budget.requestTimeoutMs = 5000;
  s.budget.maxToolCalls = 20;
  s.budget.maxTurns = 10;
  const coder = s.agents.coder;
  const configured = name => ({ argv: [process.execPath, "./checks/verify.mjs", name],
    files: ["./checks/graph.json"], envAllow: [monitor], replaySafe: true });
  s.agents = {};
  s.checks = { root: configured("root") };
  s.defaultAgent = "a";
  s.integrationChecks = ["root"];
  if (label === "restricted") s.crystallization = { mode: "enforce", maxAutoChecks: 0, suppressSameInput: true };
  const tasks = suite.graph.map(([id, dependencies]) => {
    const path = "src/" + id + ".txt";
    s.agents[id] = { ...coder, checks: [id],
      ...(label === "baseline" ? {} : { completionPolicy: "hard-goal-handoff" }) };
    s.checks[id] = { ...configured(id), ...(label === "restricted" ? { candidateDefectExitCodes: [9] } : {}) };
    return { id, agent: id, goal: "Repair the independently checked stage " + id,
      acceptance: ["Pinned stage check and integrated root behavior"], dependencies, input: { id },
      writeScope: [path], readScope: ["src"],
      ...(label === "baseline" ? {} : { closure: { hardGoalPredicateId: id } }),
      ...(label === "restricted" ? { crystallization: { focus: [path], check: id, estimatedCheckMs: 200 } } : {}) };
  });
  const log = join(folder, "checks.ndjson");
  const prior = process.env[monitor];
  process.env[monitor] = log;
  const store = await runtime.Store.open(join(folder, "state"));
  const model = provider(suite);
  const signal = AbortSignal.timeout(90_000);
  try {
    const init = performance.now();
    await runtime.initializeSwarm(store, s, signal);
    const setup_ms = performance.now() - init;
    const epoch = Date.now(), begin = performance.now();
    const result = await runtime.superviseSwarm(store, { id: "objective", goal: "Verify all original modules and the composed result", tasks },
      signal, undefined, model.fetcher);
    const wall_ms = performance.now() - begin;
    const accepted = store.db.prepare("SELECT MIN(at) AS first, COUNT(DISTINCT task) AS count FROM events WHERE kind='task.accepted'").get();
    const executions = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(result.status, "PASS", JSON.stringify(result).slice(0, 1200));
    assert.equal(accepted.count, tasks.length);
    assert.ok(executions.some(row => row.target === "root" && row.pass));
    return { setup_ms, wall_ms, first_evidence_ms: Number(accepted.first) - epoch,
      original_accepted: accepted.count, actual_checks: executions.length,
      failed_check_executions: executions.filter(row => !row.pass).length, ...model.measure() };
  } finally {
    store.close();
    if (prior === undefined) delete process.env[monitor];
    else process.env[monitor] = prior;
  }
}

const median = values => {
  const sorted = [...values].sort((a, b) => a - b), n = sorted.length;
  return (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2;
};
try {
  const workloads = [];
  for (const suite of suites) {
    const pairs = [];
    for (let r = 0; r < repetitions; r++) {
      const observed = {};
      for (const label of [...labels.slice(r % labels.length), ...labels.slice(0, r % labels.length)])
        observed[label] = await run(label, suite, r);
      assert.equal(observed.restricted.failed_check_executions, suite.defects.length);
      assert.equal(observed.baseline.failed_check_executions, 2 * suite.defects.length);
      pairs.push(observed);
    }
    const arms = Object.fromEntries(labels.map(label => [label, Object.fromEntries(
      Object.keys(pairs[0][label]).map(key => [key, median(pairs.map(pair => pair[label][key]))]))]));
    const throughput_ratios = pairs.map(pair => pair.baseline.wall_ms / pair.restricted.wall_ms);
    workloads.push({ name: suite.name, arms, paired_throughput_ratio: { median: median(throughput_ratios),
      min: Math.min(...throughput_ratios), max: Math.max(...throughput_ratios) }, pairs });
  }
  console.log(JSON.stringify({ schema: 1, baseline, candidate: head, repetitions, provider_delay_ms: providerDelayMs,
    scope: "scripted provider, real Git and SQLite, independent checks, no billed-token or live-project inference", workloads }, null, 2));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
