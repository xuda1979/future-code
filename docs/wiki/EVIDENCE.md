# Evidence

## Scope

The durable goal/evidence plane layered over Foundry/Swarm execution, the
methodology-discovery and generalization-evidence contract for claims beyond
development examples, sovereign runtime-validation results, acceptance and
recovery guardrails, and bounded structured job evidence. Consolidates:
EVIDENCE_FABRIC.md, GENERALIZATION_EVIDENCE.md, SOVEREIGN_VALIDATION.md,
CORRECTNESS_GUARDRAILS.md, STRUCTURED_JOB_EVIDENCE.md.

## Verified Working Patterns

### Evidence Fabric is additive, never a second scheduler (source: EVIDENCE_FABRIC.md)
- Core invariant: *goals and evidence are durable; workers are replaceable*. The authoritative execution graph remains `tasks` + `spawn_edges`; Foundry continues to own leases, fences, verification, admission, integration and recovery. Evidence Fabric only projects execution into a goal/evidence graph and provides host-computed scheduling priors.
- Durable entities: `fabric_goals` (bound to immutable task specifications), `fabric_goal_edges`, `fabric_evidence` (machine/verifier/experiment evidence with provenance + explicit strength), `fabric_conflicts`, `fabric_experience` (compact outcomes indexed by topology/task signature, not conversation text), `fabric_allocations`, `fabric_domain_packs` (immutable contracts: `software-engineering`, `ml-research`, `scientific-computing`).
- The allocator never accepts model-authored feasibility scores; score = `3.0*critical-path + 0.6*bounded-exploration + 2.0*historical-verified-yield + 0.8*strategy-novelty + 1.5*verified-dependency-strength - 3.0*repeated-failure-penalty - 2.0*resource-spent-penalty`, and only reorders ready tasks — it cannot make blocked tasks ready, override scope conflicts, expand budgets, bypass verification or declare success.
- Two strong opposing evidence records create a durable OPEN conflict; `adjudicationTask()` builds a proposal whose acceptance requires a machine-checkable discriminator (minimal reproduction, counterexample, differential test, discriminating experiment), admitted only via the existing reviewed/dynamic-DAG path.
- Tool Effect Contract v2 records each Swarm tool's side-effect class (read: replay-safe; worktree write: state-bound snapshot rollback; check: pinned contract; `spawn_tasks`: durable control-plane request identity; `run_job`: stable job key + explicit reconciliation) before execution.
- Scaling boundary: keep the single authoritative coordinator and local SQLite store; move to a distributed metadata backend only after measured evidence shows the control plane is the bottleneck.

### Generalization evidence with family/source isolation (source: GENERALIZATION_EVIDENCE.md)
- A perfect development score establishes performance only on that measured workload. Add `generalization` to a schema-2 experiment spec and configure the designated independent validator in `jobs.<name>.research.validators`; existing projects must explicitly adopt the contract.
- Frozen contract fields: `validator` (separately pinned from executor), `candidateHash`, `exposureHash` (adaptive-input manifest), `scoringHash`, `suites` (exactly one development + >= 1 external + optional held-out, each a distinct manifest), `minimumGroups`/`minimumSources`, `minimumSuccessRate`, `slices`, `maxDevelopmentGap`. Example: 40 development families / 60 external families from two sources / maxDevelopmentGap 0.15. Caps: <= 8 suites, 16 slices/suite, 1,024 groups/suite, 2,048 total; 65,536-byte report ceiling.
- Only the designated validator's authenticated `ValidatorReport.generalization` is interpreted; it must rebuild evidence from complete raw artifacts + frozen manifests, authenticate the actual candidate/runtime, detect adaptive exposure, reconcile every expected trial, and compute conservative family verdicts. Copying worker-provided group IDs/sample counts is insufficient; derived cases, paraphrases and repeated seeds must not inflate family counts.
- Host recomputes binary family counts and 95% marginal Wilson intervals per required slice; missing coverage → `INCONCLUSIVE`; interval below target or conservative gap (`development.lower - independent.upper > maxDevelopmentGap`) → `REFUTED`; point-estimate gap alone → inconclusive warning. Changes to candidate/manifests/conditions require a new experiment identity.
- Verbatim: `node --experimental-strip-types --test tests/foundry/generalization.test.ts`; regressions cover small-perfect-development/poor-external results, coverage gaps, family contamination, identity tampering, validator authority, bounded feedback and restart replay.

### Sovereign validation gates (source: SOVEREIGN_VALIDATION.md)
- Required launcher gates, base `aa7f326…` (Node 24.19.0 local / Node 22.16.0 CI): `node scripts/test-correctness.mjs` (40 node + 16 python tests), `node scripts/test-resilience.mjs` (152 + 7), `node scripts/test-foundry.mjs` (352 + 0), `node scripts/test-swarm.mjs` (89 + 0), `node scripts/test-commands.mjs` (82 + 0) — all PASS, no skips.
- Real-source evaluation record `validation/real-project-replay.json`: decision `OFFLINE_BOUNDARY_ONLY`, six successful trials (three alternating baseline/candidate pairs on a real repository), zero live model calls, speedup intentionally null. Live evaluator implemented but live productivity / billed-dollar efficiency / cross-agent comparisons remain unmeasured.

### Acceptance guardrails fail closed (source: CORRECTNESS_GUARDRAILS.md)
- `shouldApply` admits only positive, integral, bounded execution-policy changes: parallelism <= 4, context multiplier <= 8, tool timeouts <= 600,000 ms; empty/no-op and unknown paths rejected atomically; `approved: true` is not an authorization bypass. Gate requiredness, SLO thresholds and command definitions cannot be changed by the improver.
- Missing/nonfinite SLO observations are `observed: null`, `status: "UNKNOWN"`, `met: false`; measured zero stays zero; health requires >= 1 required gate, all required gates passing without timeout, and valid passing SLO observations.
- Recovery checks for a committed model reply at the current logical step before adding diagnostics, derives the original request via the same context projection, verifies the request hash, then consumes/checkpoints the reply; replay issues no new RPC, preserves lease fencing/accounting/verification, and a model's final text never accepts the task.
- Queued startup: `ensure`/`inspect` reconcile a job durably `QUEUED` under `worker.lock`; retries spaced 5 s, at most 3 persisted launch attempts; every runner reacquires the lock and publishes `RUNNING` before invoking the trusted command. `RUNNING` without ownership stays `UNKNOWN` and is never auto-resubmitted; corrupt state is preserved, never erased.

### Bounded structured job evidence (source: STRUCTURED_JOB_EVIDENCE.md)
- Remote executable template (passed to `scripts/research-job-agent.py --config`, not the coordinator `jobs` object) adds `resultMaxBytes` (1–65,536; missing/malformed/non-object/oversized result → `FAILED` even after exit 0), `maxLogBytes` (1–268,435,456 per stream; drains + hashes all output after the cap), `artifacts` (<= 32 names, 256 MiB aggregate; symlinks/nonregular files fail). Result written atomically before exit; `run_job.result.data` is parsed JSON; stdout can never replace the result, and `passed: true` cannot override a nonzero exit or the independent verifier.
- Cold evidence lives outside source control: endpoint `--root` on a persistent spool (e.g. `/srv/research/job-spool` or `.future-code/`); stdout/stderr summaries expose `sha256`/`bytes` (retained prefix) plus `observedSha256`/`observedBytes` (full drained stream) plus `truncated`. No raw log enters Git or the prompt.
- `read_job_artifact` (granted alongside a permitted `jobs` list) pages cold artifacts at <= 8,192 bytes via `{receipt, artifact, offset, length}`, verified by SHA-256 before reply, with `contentBase64` for exact bytes across multibyte splits; reads never call `ensure` or reserve another job slot.
- Failed/cancelled job replies produce `JOB_FAILED` diagnostic descriptors in bounded thread memory; `UNKNOWN` does not erase a known failure; a successful reply for the exact invocation clears its descriptor.

## Falsified Hypotheses

### "A second evaluation plane needs a second scheduler / model authority" (source: EVIDENCE_FABRIC.md)
- The assumption that richer evidence requires giving the LLM control authority.
- Falsified by: Evidence Fabric explicitly keeps one authoritative coordinator; the allocator rejects model-authored feasibility scores; adjudication proposals must enter via the existing admission path; surface success receipts are not verified UI progress.
- Lesson: layer evidence on top of the control plane; never let evidence entities grant leases, budgets, PASS, integration, protected paths or remote side effects.

### "Strong numerical evidence on development workloads proves general capability" (source: GENERALIZATION_EVIDENCE.md)
- A perfect development score was treated as a capability claim.
- Falsified by: the doc's own definition — it "establishes performance on that measured workload" only; family independence is a scientific assumption SHA-256 cannot prove; good pooled scores cannot hide a weak slice; an external suite reusing a development source cannot support the external-source claim.
- Lesson: bind every substantial objective to an independent-evaluation contract with family/source counts chosen for the claim, and expose adaptive inputs via `exposureHash` so failures on exposed families are reserved from later claims.

### "Acceptance policy is an optimization knob / PASS can come from text" (source: CORRECTNESS_GUARDRAILS.md)
- Improving execution policy could legitimately relax gates, and a model's final reply could accept a task.
- Falsified by: `shouldApply`/`applyProposal` atomic rejection of gate/SLO/command changes; fabricated pass-rates cannot make an empty run healthy; recovery consumes the committed reply to a worker artifact before diagnostics can turn it into another model request; replay never issues a new RPC.
- Lesson: gate policy changes need a separately reviewed versioned manifest; successful process exit is never scientific acceptance (`OBSERVATION_NOT_ACCEPTANCE`).

### "Live-LLM productivity can be proven offline" (source: SOVEREIGN_VALIDATION.md, STRUCTURED_JOB_EVIDENCE.md)
- Offline sovereign gates were presented as productivity evidence.
- Falsified by: the recorded report is explicitly `OFFLINE_BOUNDARY_ONLY` with null speedup and zero live model calls; structured job evidence tests use scripted model responses and "do not establish live-model or end-to-end R&D productivity improvements".
- Lesson: keep offline acceptance (correctness, recovery, availability) separate from live paired real-project evaluation (REAL_PROJECT_EVALUATION.md) for any productivity claim.

## Pointers

- Source files: EVIDENCE_FABRIC.md, GENERALIZATION_EVIDENCE.md, SOVEREIGN_VALIDATION.md, CORRECTNESS_GUARDRAILS.md, STRUCTURED_JOB_EVIDENCE.md
- Related pages: FOUNDRY, SCHEDULING, VERIFICATION, RECOVERY, RESEARCH
- Canonical code: `tests/foundry/generalization.test.ts`, `tests/foundry/job-evidence.test.ts`, `scripts/research-job-agent.py`, `scripts/test-correctness.mjs` / `test-resilience.mjs` / `test-foundry.mjs` / `test-swarm.mjs` / `test-commands.mjs`; evidence `validation/real-project-replay.json` and the saved `validation/*.json` receipts it references.
