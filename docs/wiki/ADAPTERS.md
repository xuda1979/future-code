# Adapters

## Scope

The adapter layer is where domain knowledge enters the system: project-owned
code and config implementing chip verification, LLM post-training, scientific
research, and interactive surface control (plus one provider-terminal
efficiency comparison). The kernel contributes no domain policy; every domain
invariant is declared in project-authored JSON config and enforced by generic
structural validation. Consolidates:
docs/agent-platform/opencode-comparison-20261117.md,
adapters/chip-verification/*, adapters/llm-post-training/*,
adapters/research/*, adapters/scientific-research/package.json,
adapters/surface/*. The CHIP_VERIFICATION.md spec document is consolidated in
[VERIFICATION](VERIFICATION.md); this page covers adapter code contracts only.

## Verified Working Patterns

### Provider-terminal changes win the parity benchmark (source: docs/agent-platform/opencode-comparison-20261117.md)
- Baseline future-code commit `271702277bbbbd1cf3b44dbc3b6d1ab0407c4bac` versus OpenCode `anomalyco/opencode` `2cb1818d01bb8bbfdbe37f2b64436fce6328fc6a` with `@opencode/ai@2.3.0`; 12 implemented changes (SSE `[DONE]` stop, tool_choice dict hash fix, pre-name argument buffering, batch validation before tool completion, explicit stream errors with no replay, optional-note scope fix in `goal/auto.ts`).
- Measured medians: one turn 205.07->3.75ms vs OpenCode 12.69; twelve turns 2501.56->51.05 vs 155.37; immediate EOF 3.76->3.21 vs 12.90; validation records validation/provider-terminal-20261117.json, provider-efficiency-validation-20261117.json, task-completion-validation-20261117.json, task-completion-scope-20261117.json; gates passed 899 Foundry / 557 Swarm / 242 command / 38 API.
- Reproduction: `git worktree add --detach ../future-code-baseline 2717022`, `npm ci --prefix experiments/provider-comparison-20261117/opencode-runtime --ignore-scripts --no-audit --no-fund`, `python3 scripts/bench-provider-terminal.py ...`.

### Routine-decision recovery is a configured timeout, not a kernel policy (source: docs/agent-platform/opencode-comparison-20261117.md)
- `FUTURE_CODE_ROUTINE_MODEL_TIMEOUT_MS` defaults to 120000; setting it to `0` disables the recovery path entirely. Routine decisions that exceed the configured budget recover to the main model rather than replaying the lost stream.
- The mechanism lives behind environment configuration, so a deployment chooses its own routine-recovery budget; the kernel does not hard-code one.

### Adapters are project-owned; the kernel stays domain-generic (source: adapters/*)
- Every adapter package (`@fc/adapter-chip-verification`, `@fc/adapter-llm-post-training`, `@fc/adapter-scientific-research`, `future-code-surface-adapter`) depends only on `@fc/fleet` and declares `main`/`types` at `src/index.ts`; `adapters/research/` is plain TypeScript/MJS (legacy.ts, paired-table-validator.mjs, table-fixture.mjs) with no package.json.
- Domain invariants are declared in project-authored JSON (`plan.json`, spec/config files) and validated by generic structural checks: relative paths, numeric bounds, unique identity — declared invariants are enforced verbatim, never re-interpreted by the kernel.
- Prepared-command engine reuse: adapters import `src/harness/foundry/prepared_commands.py` via `spec_from_file_location` (CORE = `parents[2] / "src/harness/foundry/prepared_commands.py"`); `file_identity(path)` hashes inputs/tools/implementation; `prepare_stage`/`run_steps` apply budgets, deadlines, output caps, process-tree kill and exclusive-create logs with `{project}/{work}/{seed}/{shared}` bindings; any drift re-compare yields verdict UNKNOWN, never a silent PASS.

### Chip-verification maps evidence kinds to proof strength (source: adapters/chip-verification/verify.py)
- `evidence_kind`: sby `prove`->"proof", sby `bmc`->"bounded", sby `cover`->"cover", `exit-code`->"lint", everything else "simulation". Requirement mapping rejects strength mismatch with an explicit error: simulation, BMC and cover cannot prove a property.
- Plan JSON contract: maxParallel 1-8, timeoutMs 100-3.6e6, total seed matrix <=1024, steps <=16, cases <=64, ids matching `[A-Za-z0-9][A-Za-z0-9_.-]{0,95}`; report schema 1 carries `inputs`/`tools`/`implementation` identity maps, coverage goals (bins/fraction/minimum) and requirement verdicts.
- Report scope string is fixed: "Declared RTL/tool contract only; no whole-chip or physical signoff claim". Exit codes PASS=0 FAIL=1 UNKNOWN=2; `--validate-only` prints `{"schema":1,"planValid":true,"executionPerformed":false}`.

### Review chains parse evidence independently; no free-form claims land (source: adapters/chip-verification/*)
- Per-case evidence parsers for checks-json / junit / uvm / sby / exit-code; junit rejects an XML declaration (`<!` followed by DOCTYPE/ENTITY); uvm requires exactly one `[RNTST]` match and a single "UVM Report Summary".
- Canonical JSON parsing: sort_keys, duplicate keys rejected via `object_pairs_hook`, non-finite rejected via `parse_constant`, overflow rejected by re-canonicalization; `confined()` path jail resolves and checks `is_relative_to` while rejecting `/\0/:` and `.git`/`.future-code` segments.
- Fake evidence cannot enter: requirement verdicts are produced only from typed, canonically parsed per-case evidence, never from model claims.

### LLM post-training audits with tier gates and a circuit breaker (source: adapters/llm-post-training/gates.py)
- Health receipt schema 1: `{steps, metrics{last,min,max,mean,trend?}, trace{rootCause,duplicateTraces,ranksSeen,distinctCauses}}`; invariant rules `unique_output_dir`, `key_values`, `keys_present`, `no_override_baseline`; a `.future-training-complete` marker blocks re-runs of a finished training.
- LM gates L0-L3: L0 static+tok under 3s CPU; L1 tiny surrogate under 20s; L2 real-weight smoke; L3 event-driven resident watchdog; short-circuit on the first non-PASS. CircuitBreaker keys nanInfKeys/spikeKeys/flatlineKeys with spikeFactor=10, spikeWindow=20 (min 4), flatlineZeroSteps=10; `supervise()` events EXIT/ABORTED/TIMEOUT; tier logs live each in their own exclusively-created directory.
- Rank-deduplicated diagnostics: per-rank tracebacks share a terminal error line, so the final signature is deduplicated and the first/lowest rank's cause wins; duplicateTrace count and distinctCauses are recorded in the receipt trace.
- YAML inputs are read by a minimal reader: flat, no anchors/tags, duplicate-key and tab rejection.

### Research evidence uses bounded Hoeffding protocols (source: adapters/research/*)
- Schema-1 legacy (PairedExperiment/QuantumExperiment/ProofObligation) computes radius = `2*range*sqrt(log(2/alpha)/(2*n))`; Schema-2 paired-table-validator extracts JSON-pointer paths with a `~(?![01])` guard, digests paired differences, and emits SUPPORTED/REFUTED/INCONCLUSIVE within the Hoeffding radius.
- The ambient job contract is `FUTURE_JOB_*` env: `FUTURE_JOB_KEY`, `FUTURE_JOB_INPUT_PATH`, `FUTURE_JOB_ARTIFACT_DIR`, `FUTURE_JOB_RESULT_PATH`; identity = `{code, data, environment}`. Proof audits reject hand-waved evidence ("sorryAx" style answers never pass).

### Surface adapter: authenticated loopback host + browser driver (source: adapters/surface/*)
- OperationsPolicy namespace `surface-${sessionId}`.slice(0,128); capabilities surface_observe (read, maxModelRequests 1000, maxModelRequestBytes 100000000) and surface_act (write, identity [/sessionId,/transitionId], steps maxItems 16); adapter argv `["$NODE","--experimental-strip-types", operations.ts]`, envAllow SURFACE_TOKEN/SURFACE_ENDPOINT.
- Authenticated loopback http://127.0.0.1 with Bearer tokens (worker and operator, >=24 chars, distinct); every request rejects an Origin header with 405; body cap 131072 bytes, 15000ms timeout; `/observe` `/execute` `/inspect` use the worker token, `/resume` `/reconcile` `/dialog` the operator token; statuses UNKNOWN/PENDING/CONFIRMED; unauthenticated surface ops are observation-only. Token comparison is constant-time (`timingSafeEqual` + byteLength).
- PlaywrightSurfaceDriver: `bounded()` default SURFACE_DRIVER_TIMEOUT 3000ms; observe caps 12000 scanned / 160 returned nodes; conservative blocker detection via data-surface-blocker attr + regex + sensitive states (CAPTCHA/AUTH_WALL/HUMAN_CONFIRMATION/OUT_OF_SCOPE); URI param/hash redaction (password|token|secret|credential|authorization|api.?key|^code$|^state$|session); SVG SoM overlay downsamples to max 1280 wide with `[markId]` marks, files mode 0600 in the artifacts dir; `settle()` requires painted + ready + quiet>=150 + stableSince>=150 + no pending network; storageHash = sha256 of sorted localStorage/sessionStorage/cookies; visualDiff signals pixel-diff threshold 30 per channel; dialogEpoch interrupts physical HID and `resolveDialog` is operator-endpoint-only.
- serveSurface: sessionId `/^[A-Za-z0-9_.-]{1,128}$/`; allowedOrigins must be explicit `http(s)://origin` equal to URL.origin; startUri must sit inside the lease; binding.json authority-drift check ("use a separate state directory"); wx lock surface-host.lock 0600; chromium.launchPersistentContext(serviceWorkers:"block", viewport 1280x800); route-level origin enforcement aborts blockedbyclient; cookies persisted to private-cookies.json (0600, tmp+rename) outside evidence.
- The kernel has no browser-engine dependency: playwright>=1.51.1 and pngjs ^7.0.0 are peerDependencies of an optional resident driver.

## Falsified Hypotheses

### "Domain invariants belong in the kernel so adapters stay thin" (source: adapters/*)
- The claim that adapter-specific rules (evidence strength, seed budgets, coverage bins) should be hard-coded core policy.
- Falsified by: every adapter declares invariants in project-authored JSON and the kernel applies generic structural validation verbatim; the chip plan contract and llm invariant rules live with the adapter, not in `src/`.
- Lesson: keep the kernel domain-generic; domain specifics travel in project config and adapter code.

### "Simulation evidence can prove a requirement" (source: adapters/chip-verification/verify.py)
- The claim that any passing evidence kind satisfies a prove-style requirement.
- Falsified by: the strength mapping rejects the mismatch explicitly — simulation, BMC and cover cannot prove a property; only sby prove yields "proof".
- Lesson: evidence strength must be typed and matched to the requirement before a verdict is possible.

### "A passing adapter run with unchanged inputs is reusable forever" (source: src/harness/foundry/prepared_commands.py)
- The claim that a prior PASS covers a later invocation of the same job.
- Falsified by: `file_identity` re-comparison makes any drift in inputs/tools/implementation yield UNKNOWN, and the `.future-training-complete` marker blocks training re-runs outright.
- Lesson: reuse requires an unchanged identity proof; a stale or drifted artifact is never silently promoted.

### "Faster provider round-trips mean higher quality completion" (source: docs/agent-platform/opencode-comparison-20261117.md)
- The claim that median latency wins certify correctness or scope handling.
- Falsified by: the comparison gates (899 Foundry / 557 Swarm / 242 command / 38 API) pass and medians are recorded separately from any quality claim; task-completion and task-completion-scope validations are separate records.
- Lesson: report latency and completion evidence independently; a speedup is measured, and quality is verified in its own gate.

### "A model or worker claim about results is adapter evidence" (source: adapters/chip-verification/*, adapters/research/*)
- The claim that reported pass/fail prose can be recorded as a verdict.
- Falsified by: verdicts come only from canonical per-case evidence parsers or digest-matched paired tables; proof audits reject hand-waved answers.
- Lesson: every entry to a report must be independently recomputable and bound to the exact artifact it judges.

## Pointers

- Adapter packages: adapters/chip-verification/, adapters/llm-post-training/, adapters/research/, adapters/scientific-research/, adapters/surface/
- Prepared-command engine: src/harness/foundry/prepared_commands.py
- Chip verification: adapters/chip-verification/{evidence.py,plan.py,runner.py,verify.py}, examples/chip-verification/configure.py, tests/chip-verification/, tests/foundry/chip-verification.test.ts
- LLM post-training: adapters/llm-post-training/{evidence.py,gates.py,plan.py,runner.py,verify.py}
- Research: adapters/research/{legacy.ts,paired-table-validator.mjs,table-fixture.mjs}
- Surface: adapters/surface/{playwright.ts,server.ts}
- Provider-terminal comparison: experiments/provider-comparison-20261117/, scripts/bench-provider-terminal.py, validation/provider-terminal-20261117.json, validation/provider-efficiency-validation-20261117.json, validation/task-completion-validation-20261117.json, validation/task-completion-scope-20261117.json
- Related: [VERIFICATION](VERIFICATION.md), [EVIDENCE](EVIDENCE.md), [RESEARCH](RESEARCH.md), [RECOVERY](RECOVERY.md), [OPERATIONS](OPERATIONS.md)
