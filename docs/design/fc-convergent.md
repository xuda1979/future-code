# Future Code vNext — `FC-Convergent` Design

Status: **implemented + A/B PASS (scripted)** — branch `fc-convergent`, from `experimental`.
Core: `src/harness/long-project/convergent/` (pure, zero-LLM). Wiring: optional
`Task.closure` + exclusion gate in `toolAdmission.ts` (inert without the field).
Tests: `tests/foundry/fc-convergent.test.ts` (32). Experiment:
`experiments/fc-convergent/` (11 gates pass). Next iterations: live canary,
promote proven mechanisms to default-on, and close the wiring gaps noted below.
Date: 2026-11-26
Base: runtime spine of `eddbba5` (`ObjectiveFrame`, `ResearchJobs`, `SwarmDriver`, `toolAdmission.ts`) + 4-layer convergence theory + Progressive Crystallization.

## 0. Core engineering rule

Every convergence, triage, caching and preemption mechanism MUST execute as **zero-LLM kernel
code by default**. An LLM is woken only at genuine epistemic forks.

Purpose: place **Agent Contract Closure (强制闭包)** and **Counterfactual Trade-Offs (反事实取舍)**
underneath role separation, so role specialization cannot degenerate into well-organized
team yak-shaving; and so human-team meta layers do not create a meta-cognitive bureaucracy tax.

## 1. Architectural audit — what to adopt vs adapt

| Mechanism | Verdict | Adaptation for future-code (`eddbba5`) |
| --- | --- | --- |
| Agent Contract (Hard Goal + Scope Exclusion + Soft Aspiration) | Adopt as Layer-0 floor | Workers get explicit `deferredOptimizations[]` in receipt — a psychological sink for refactoring urges, instead of sneaking edits into the worktree. |
| Counterfactual Blocker Gate (反事实阻塞判断) | Adopt & harden | Upgrade the "necessary prerequisite" rule in `proposals.ts`: a blocker is admitted only if Hard Goal *provably fails* even when the failing component is bypassed/stubbed with canonical defaults. |
| `Steward` role (主线/Backlog 二元分流) | Modify: zero-LLM kernel gate | No separate Steward LLM agent. Deterministic classifier inside `proposals.ts` + `supervisor.ts`; routing `deferredOptimizations` to Backlog costs 0 tokens / 0 ms. |
| Assertion Freeze + Conditional Forgetting (断言冻结) | Adopt as `FactLeaseStore` | Cache verified environment/repo assertions (ssh, gpu/npu, dataset digests, mounts); auto-short-circuit redundant worker probe commands in `toolAdmission.ts` until an invalidation trigger fires. |
| Dynamic Progress Annealing (动态进度阈值) | Adopt as τ budget schedule | Replace static admission tolerances with a 3-phase annealing curve (τ>0.60 → 0.25–0.60 → ≤0.25) that progressively freezes exploration and Hop-1 branches as budget/time tightens. |
| 3-Tier Backlog + Batch Alert Aggregation (三级 Backlog + 同根因聚合) | Adopt with read-blindness | Workers blind to Tier-2, *except* automatic kernel injection of `<256B` `KnownPitfallHint`s on matching error hashes; dedupe identical swarm/shard failures into one repair task. |
| Derivative Preemption (导数预警) + Dual Approval (高危双审) | Compile to kernel watchdogs | EWMA derivatives (d(disk)/dt, d(RSS)/dt, loss/grad explosion) in a 60s host timer → pre-crystallized GC or early-stop; auto-snapshot + Verifier co-sign on destructive argv/paths in Effect Broker. |
| Cross-Task Postmortem (跨任务复盘) | Restrict: epoch-only, zero prose | Never per-subtask LLM postmortem. Run only on Hypothesis Epoch Pivots and Root Completion; output structured `FalsifiedLedger` rules or Crystal nominations. |
| Triggered System-2 Lookahead (触发式深度前瞻) | Restrict to ≤10% dispatches | ≥90% on System 1 (0-turn Crystal or bounded Planner). System-2 (K≤3, H≤2, read-only projection) only at Day-0 lock, epoch pivots, Rung-2 >2 device-hours, or endgame crunch. |

## 2. Five-layer architecture

```
LAYER 4: CONDITIONAL SYSTEM-2 LOOKAHEAD & EPOCH POSTMORTEM (<10% dispatches)
LAYER 3: 3-TIER BACKLOG, TELEMETRY WATCHDOG & OPPORTUNITY-COST LEDGER
LAYER 2: DETERMINISTIC STEWARD & META-COGNITIVE ANNEALING (0 LLM tokens)
LAYER 1: AGENT CONTRACT CLOSURE & ASSERTION FREEZE (hard kernel floor)
LAYER 0: EXECUTION & PROGRESSIVE CRYSTALLIZATION (SwarmDriver + Crystals)
```

### Layer 1 — Agent Contract Closure & Assertion Freeze

Enforced inside `toolAdmission.ts` and `supervisor.ts`. Four static closure boundaries:

1. **`hardGoalPredicate`** — machine-executed boolean check ID (`checkRef`). The instant
   `checkRef` passes in clean verification, kernel commits receipt and terminates the lease.
   Workers cannot spend remaining turns "cleaning up".
2. **`scopeExclusions`** — structural blacklist of forbidden task categories, globs, commands
   (e.g. `["docs/**", "dashboard/**", "refactor_only", "pip install --upgrade"]`), checked
   alongside `writeScope` before every tool call.
3. **`softAspirationSink`** — non-blocking improvements go into `Receipt.deferredOptimizations[]`
   (cap 3), routed by Steward into Tier-2 Backlog with zero mainline execution.
4. **Four-dimensional hard budget** — `maxTurns<=20` (or `1200s` active wall, strictly
   non-renewable), `maxDiagnosticProbes<=4`, `maxTreeDepth<=2` (`hop 0` direct / `hop 1`
   counterfactual prerequisite), plus intra-turn deterministic drift interrupts (>3 edits
   without `checkRef`, duplicate file-span reads, 2 identical `(exitCode, stackTopHash)` fails).

**Assertion Freeze (`FactLeaseStore`)** — verified facts like `(ssh_target_alive, cluster_A)`,
`(dataset_sha256, split_v1)`, `(npu_env_ready, cann_8.x)`, `(disk_free_gb, /work)` live in host
memory with invalidation triggers (`ttlSec`, `watchedFileHashes`, `invalidatingErrorCodes`).
Valid facts are injected as a compact `FrozenFacts` block; `toolAdmission.ts` intercepts
redundant probes (`nvidia-smi`, `npu-smi`, `df -h`, ssh checks), returning the cached result in
0 ms unless invalidated.

### Layer 2 — Meta-Cognitive Trade-Offs & Deterministic Steward

**Counterfactual Blocker Test** — Workers have zero authority to create child tasks. When a
`hop 0` mission exits `BLOCKED_OUT_OF_SCOPE`, the Steward admits a `hop 1` repair iff:

1. An authenticated failing receipt + minimal reproducer command exists;
2. The failing path is in the upstream causal cone of `hardGoalPredicate` (not a downstream sink
   like plotting, logging dashboards, export formatting); and
3. Skipping/mocking the component with canonical defaults still fails `hardGoalPredicate` or
   `Rung 0` smoke validation.

Everything else is non-blocking → Tier-2 Backlog, bypassed via `STUB_SINK`.

**Dynamic Endgame Annealing** — τ = min(T_rem/T_total, B_tokens_rem/B_tokens_total, B_gpu_rem/B_gpu_total):

- **Phase I EXPLORE (τ>0.60):** Known-Unknown 4-call probes, ≤5 active branches, hop-1 repairs,
  3×-ROI crystal synthesis.
- **Phase II CONVERGE (0.25<τ≤0.60):** freeze core interfaces + eval contracts; ≤3 branches;
  disable uncertain exploration probes; crystal ROI gate 5×.
- **Phase III ENDGAME_LOCK (τ≤0.25):** hard freeze on new hypotheses and hop-1; abort trailing
  low-probability jobs; incumbent verification, clean-worktree replay, final delivery only.

**Epistemic stratification** — Known → FactLeaseStore (0 probes). Known-Unknown → one
Falsifiable Probe `{hypothesis, probeCmd, falsifierPredicate}` ≤4 read/check calls, prune on
falsification. Unknown-Unknown (driver hangs, hardware ECC, unauth cluster faults, repeated
blackholes) → zero speculative LLM debugging; capture one diagnostic bundle, reconcile
`ResearchJobs` once, fire `BLOCKED_EXTERNAL_ESCALATION`, reallocate slots to independent branches.

### Layer 3 — 3-Tier Backlog, Telemetry Watchdog & Opportunity-Cost Ledger

One event store in `src/harness/foundry/`, three strictly separated views:

1. **Tier-1 Worker private scratchpad** — ephemeral, visible only inside the active lease, wiped
   on context retirement.
2. **Tier-2 Controlled shared backlog (`backlog.jsonl`)** — deduplicated deferred issues,
   softAspirations and root-cause records keyed by `(symptomHash, pathPrefix)`. Workers cannot
   list/read it; when a worker command yields a non-zero error signature matching an entry, the
   kernel injects a `<256B` `KnownPitfallHint`. **BatchAlertAggregator** collapses concurrent
   failures sharing `(exitCode, topStackFrameHash, errorClass)` within a 5-min window into one
   aggregated incident ticket.
3. **Tier-3 Global risk/resource board (`telemetry_board.json`)** — every 60s a zero-LLM host
   daemon polls GPU/NPU occupancy, queue delay, disk free % + d(disk)/dt, memory/gradient trends
   and τ. **Derivative Preemption:** `disk_used>82%` or projected exhaustion <4h triggers
   automatic checkpoint GC (keep baseline/incumbent-best/latest-resumable); sustained NaN or
   >5σ grad explosion kills a Rung-2 run early. **Opportunity-Cost & Stop-Loss:**

```
Priority(m) = [P̂_pass(m)·ΔV_goal(m)] / [C_agent(m) + μ_gpu(Tier3)·C_gpu(m)] − λ(τ)·ΔT_critical_path(m)
```

Any hypothesis with ≤2 flat/regressing comparable runs (or parent subgoal with 6 flat decisions)
or posterior below stop-loss floor θ(τ) is terminated immediately, freeing leases.

### Layer 4 — Triggered System-2 Lookahead, High-Risk Dual Gate & Epoch Postmortem

- **System 1** (≥90%): direct 0-turn crystal or 1–4 turn Planner step over ObjectiveFrame,
  FalsifiedLedger and opportunity-cost rankings.
- **System 2** (≤10%): activated exclusively on four triggers — (1) Day-0 contract + baseline
  lock, (2) epoch pivot after branch retirement, (3) Rung-2 allocation >2 device-hours,
  (4) endgame crunch (τ≤0.30 with open Hard Goal). Generates K≤3 candidate plans, read-only
  depth-H≤2 rollout against Tier-3 + FalsifiedLedger under an 8192-token ceiling, commits only
  one winning `MissionBinding` + falsifier (no recursive lookahead trees).
- **High-Risk Dual Gate:** Effect Broker classifies `rm -rf`, out-of-lease process kills,
  overwrite of promoted/baseline weights, git history rewrites as `HIGH_RISK`. Requires (1)
  automatic CoW/hardlink snapshot to `.future-code/snapshots/` with verified rollback and (2)
  independent Verifier sign-off (or operator confirm for irreversible external state).
- **Epoch-only executable postmortem:** on hypothesis-branch retirement or root completion, one
  bounded audit turn distills the failed trajectory into executable artifacts only — a `<256B`
  `FalsifiedLedger` entry, a `scopeExclusions` pattern, a calibrated canary threshold, or a
  `CrystalSpec` nomination. Never free-text essays.

### Layer 5 — Execution Roles & Progressive Crystallization

Four isolated capability profiles (`Planner`, `Scoped-Worker`, `Independent Verifier`,
`Crystallizer`) + `SwarmDriver` pre-LLM routing, upgraded with:

- **1-Hop Import Closure Scope Minting:** Planner picks seed paths; `toolAdmission.ts`
  deterministically expands `writeScope` along the 1-hop local import/test graph (≤12 files hop 0,
  ≤5 hop 1) to eliminate scope-miss ping-pong.
- **Tier-1 fast-track crystallization:** pure read / metric-extraction / log-triage / canary
  wrapper ops promote directly to ACTIVE after 3/3 journal replays + 1 planted corrupted-output
  control (file-scoped `dependencyHash`); mutating/submission crystals keep dry-run shadow checks.
- **Rung 0/1/2 compute funnel + overlap prefetch:** require verified Rung 0 (<2m smoke/shape) and
  Rung 1 (<15m canary learning) receipts before Rung 2 `ResearchJobs`; stage next candidate's
  Rung 0/1 worktree concurrently behind active compute.

## 3. Drop-in kernel interfaces (`src/harness/foundry/`)

```typescript
export type AnnealingPhase = "EXPLORE" | "CONVERGE" | "ENDGAME_LOCK";
export type EpistemicClass = "KNOWN_FROZEN" | "KNOWN_UNKNOWN" | "UNKNOWN_ESCALATE";

export interface ObjectiveFrameV2 {
  rootId: string;
  rootRevision: number;
  originalInstructionHash: string;
  hardGoalPredicateId: string;        // Boolean DoD checkRef; PASS => immediate stop
  scopeExclusions: string[];
  budgetRatioRemaining: number;       // tau in [0,1], drives AnnealingPhase
  phase: AnnealingPhase;
  falsifiedLedgerRef: string;
}

export interface MissionBindingV2 {
  frameHash: string;
  taskId: string;
  relation:
    | { kind: "direct"; assertionId: string; computeRung: 0 | 1 | 2 }
    | { kind: "prerequisite"; blockedReceiptHash: string; consumerTaskId: string;
        counterfactualVerified: true };
  epistemicClass: EpistemicClass;
  falsifierSpec?: { hypothesisId: string; probeCmdId: string; falsifyCondition: string };
  readScope: string[];
  writeScope: string[];               // seed + 1-hop closure (<=12 direct, <=5 prereq)
  scopeExclusions: string[];
  frozenFactKeys: string[];
  hardLimits: { maxTurns: 20; maxActiveWallSec: 1200; maxDiagnosticProbes: 4; maxUnverifiedEdits: 3 };
}

export interface WorkerReceiptV2 {
  taskId: string;
  fence: number;
  outcome: "PASS" | "FAIL_FALSIFIED" | "PARTIAL_RETIRED" | "BLOCKED_COUNTERFACTUAL" | "BLOCKED_EXTERNAL";
  artifactRef?: string;
  checkReceiptHash?: string;
  deferredOptimizations: Array<{ summary: string; path: string; witnessHash?: string }>; // max 3
  blockerWitness?: { file: string; reproCmdId: string; errorSignature: string };
}
```

## 4. Implementation phases (each lands with deterministic offline CI before live)

1. **Phase 1 — contract closure floor:** `/goal` handoff → `ObjectiveFrameV2`; hard-goal
   immediate stop; exclusion gate; non-renewable lease; deferred-optimization sink; 1-hop scope.
   *Exit gate:* immediate termination on HardGoal pass, zero post-pass edits, drift interrupt
   within 3 unverified edits or 2 identical failure hashes.
2. **Phase 2 — FactLeaseStore + deterministic Steward + 3-tier backlog.**
   *Exit gate:* broken dashboard exporter auto-bypassed to Tier-2 (0 repair turns); 8 shard OOMs
   collapse to 1 task; repeat env checks cost 0 tool executions.
3. **Phase 3 — 3-clock liveness, Rung 0/1/2 funnel, endgame annealing.**
   *Exit gate:* healthy long jobs never false-trigger reframe; broken Rung-2 caught <2m at Rung 0;
   τ=0.20 blocks all exploratory/hop-1 admissions.
4. **Phase 4 — Tier-3 watchdog, opportunity-cost scorer, high-risk snapshot broker.**
   *Exit gate:* simulated disk fill triggers GC before ENOSPC; planted `rm -rf` on baseline
   weights blocked and rolled back.
5. **Phase 5 — pre-LLM crystal router + fast-track Tier-1 synthesis.**
   *Exit gate:* repeated mechanics cost 0 provider calls by episode 4; corrupted output melts.
6. **Phase 6 — conditional System-2 lookahead + epoch postmortem.**
   *Exit gate:* System-2 fires on <10% of dispatches, eliminates duplicate failed hypotheses.

Every phase is gated by an A/B experiment vs baseline (per project rule: no obvious advantage →
do not ship). Default-OFF flags for each mechanism until its A/B wins.

---

## 5. Implementation status & iteration backlog

**Landed (this branch):**
- All Layer 1–4 primitives as pure modules under `src/harness/long-project/convergent/`
  (contractClosure, factLease, backlog, steward, annealing, opportunityCost, telemetry,
  highRisk, lookahead) with a `FUTURE_CODE_CONVERGENT` feature barrel.
- `ObjectiveFrameV2` / `MissionBindingV2` / `WorkerReceiptV2` / `AnnealingPhase` /
  `EpistemicClass` in `foundry/types.ts`; additive optional `Task.closure` validated in
  `validateTasks` and enforced pre-call in `validateToolProposal`.
- 32 unit tests + an 11-gate paired A/B (`experiments/fc-convergent`) — all PASS.

**Wiring gaps to close next (each its own gated change + A/B):**
1. **Runtime span of `Task.closure`** — currently only `toolAdmission` reads exclusions;
   the hard-goal immediate-stop and `deferredOptimizations` sink are modelled in the harness
   but not yet plumbed through `SwarmDriver` receipt handling. Add a driver-side closure
   state keyed by `(run, taskId, fence)` that stops the lease on a clean hard-goal PASS.
2. **FactLease persistence** — `StateStore`-backed store + host-supplied `ProbeMapping`s for
   the project's real env commands (core stays domain-generic; mappings are project config).
3. **Tier-3 telemetry timer** — a 60s host daemon feeding `observe`/`preempt`; GC wiring to
   `checkpointPolicy`.
4. **Steward cone declaration** — host must mint `CausalCone` from the objective; today it is
   an explicit caller input.
5. **System-2 lookahead execution** — `classifyDispatch` + `chooseWinner` are ready; the
   read-only projection rollout that produces `LookaheadCandidate`s is still caller-provided.

**Improvement ideas for the next pass:**
- Combine `flatCap` (existing) with `opportunityCost.stopLoss` — they overlap; unify so one
  cap governs retirement.
- Feed `FalsifiedLedger` entries into `annealing`/`lookahead` tie-breaks so retired
  hypotheses are structurally excluded, not just remembered.
- Calibrate `lambdaFor`/`stopLossFloor` and the derivative thresholds from real telemetry
  rather than the current hand-set piecewise constants.
