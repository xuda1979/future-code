// Compare real in-lease host admission on two checked-out runtime revisions.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const baselineCommit = "f679ab6ae86b304a89293fb330f559ff739f78df";
const [basePath, candidatePath = resolve(import.meta.dirname, "../.."), pairCount = "500"] = process.argv.slice(2);
const count = Number(pairCount);
if (!basePath || !Number.isSafeInteger(count) || count < 500)
  throw new Error("usage: warm_dispatch.mjs BASELINE_CHECKOUT [CANDIDATE_CHECKOUT] [PAIRS >= 500]");
const head = path => execFileSync("git", ["-C", path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
if (head(basePath) !== baselineCommit) throw new Error("baseline differs from the preregistered commit");

const directory = mkdtempSync(join(tmpdir(), "future-code-v211-dispatch-"));
const project = join(directory, "project");
mkdirSync(join(project, "src"), { recursive: true });
writeFileSync(join(project, "src/a.txt"), "42\n");
execFileSync("git", ["init", "-q", project]);
execFileSync("git", ["-C", project, "add", "."]);
execFileSync("git", ["-C", project, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "base"]);
const controller = new AbortController();
const stores = [];
async function arm(path, label) {
  const load = name => import(pathToFileURL(resolve(path, name)).href);
  const [{ Store }, { Scheduler }, { initializeSwarm }, { SessionJournal },
    { requestBody }, { validateToolProposal }, fixtures] = await Promise.all([
    load("src/harness/foundry/store.ts"), load("src/harness/foundry/scheduler.ts"),
    load("src/harness/foundry/swarm/host.ts"), load("src/harness/foundry/swarm/session.ts"),
    load("src/harness/foundry/swarm/model.ts"), load("src/harness/foundry/swarm/toolAdmission.ts"),
    load("tests/foundry/swarm-fixtures.ts"),
  ]);
  const s = fixtures.spec(project);
  s.budget.maxRequests = count + 100;
  s.budget.maxRequestBytes = 100_000_000;
  s.recipe.timeoutMs = s.limits.timeoutMs = 300_000;
  s.budget.toolTimeoutMs = 10_000;
  const store = await Store.open(join(directory, label));
  stores.push(store);
  store.db.exec("PRAGMA synchronous=NORMAL");
  const cfg = await initializeSwarm(store, s, controller.signal);
  const scheduler = new Scheduler(store);
  const capsule = scheduler.capsule(scheduler.claim(scheduler.start([fixtures.task()]), label));
  const journal = new SessionJournal(store);
  const profile = cfg.spec.agents.coder;
  const history = [{ role: "user", content: "Read the scoped output and report the value." }];
  journal.open(capsule, { history, turns: 0, toolCalls: 0, patchHash: null, pending: null,
    output: null, feedbackHash: null, contextLimit: cfg.spec.recipe.contextBytes });
  return async index => {
    const start = performance.now();
    const body = requestBody(profile, history, cfg.spec.budget);
    validateToolProposal(capsule, cfg, profile, { id: "read-" + index, name: "read_file", arguments: { path: "src/a.txt" } });
    const reservation = await journal.reserve(capsule, "deterministic-fixture", body, cfg.spec.budget, controller.signal);
    const elapsed = performance.now() - start;
    journal.complete(reservation, 0, { fixture: true });
    return elapsed;
  };
}
try {
  const a = await arm(basePath, "baseline");
  const b = await arm(candidatePath, "candidate");
  const pairs = [];
  for (let i = -32; i < count; i++) {
    let baseline, candidate;
    if (i % 2 === 0) { baseline = await a(i); candidate = await b(i); }
    else { candidate = await b(i); baseline = await a(i); }
    if (i >= 0) pairs.push({ baseline, candidate, delta: candidate - baseline });
  }
  const p95 = values => [...values].sort((a, b) => a - b)[Math.ceil(.95 * values.length) - 1];
  const delta = p95(pairs.map(pair => pair.delta));
  console.log(JSON.stringify({ schema: 1, comparison: "warmed in-lease admission through host reservation",
    baseline: baselineCommit, candidate: head(candidatePath), pair_count: count,
    p95_baseline_ms: p95(pairs.map(pair => pair.baseline)), p95_candidate_ms: p95(pairs.map(pair => pair.candidate)),
    p95_paired_delta_ms: delta, threshold_ms: 250, passed: delta <= 250 }));
  if (delta > 250) process.exitCode = 1;
} finally {
  for (const store of stores) store.close();
  rmSync(directory, { recursive: true, force: true });
}
