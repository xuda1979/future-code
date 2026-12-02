# Milestones

## Scope

Execution plan for the future-code kernel-v3 -> v4.1 upgrade. Milestones run
strictly in order M0 -> M5; each milestone closes only when its automated
verification command passes all quantitative thresholds (design revision v4.1,
"Implementation-Ready Engineering Specification"). This page is the completion
authority for milestone acceptance; source buckets are the 12
[MEMORY_CONTEXT](MEMORY_CONTEXT.md)/[ADAPTERS](ADAPTERS.md)-style topic pages
indexed in [INDEX](INDEX.md).

## Verified Working Patterns

### M0: Monorepo layering, doc consolidation & linter gate
- Deliverables: packages/01-protocol..08-fleet workspace layout (package.json /
  bunfig.toml); 75+ docs/agent-platform/*.md consolidated into 12 structured
  docs/wiki/*.md pages; <=120-line AGENTS.md, <=30-line MEMORY.md,
  ARCHITECTURE.md, QUALITY_SCORE.md; scripts/lint-layers.ts enforcing
  forward-only imports and doc-size caps with remediation-injecting errors.
- Acceptance gate:
  1. `bun run scripts/lint-layers.ts` exits 0 in <500 ms.
  2. Synthetic upward imports in unit tests emit exact `[FC-LINT-LAYER-*]
     REMEDIATION:` hints 100% of the time.
  3. AGENTS.md <=120 lines, MEMORY.md <=30 lines, combined <=150 lines /
     <=20 KB.
  4. 12 docs/wiki/*.md pages (see INDEX) + INDEX.md + MILESTONES.md; stale
     docs/agent-platform references migrated across README.md, README.zh.md,
     ONBOARDING.md, rnd_plan.md, src/commands/swarm/index.ts, experiments/*,
     .future-code/goals/*.

### M1: 03-ledger, fc-daemon speculative boot & zero-mutation prefix lock
- Deliverables: durable-substrate e1-e7 + HACT certificate DAG into
  packages/03-ledger; fc-daemon (packages/07-brain) speaking JSON-RPC Lite
  (Thread/Turn/Item) with WorkspaceSnapshotManifest + HandsReadyLatch
  speculative Turn-1 boot, ResponseRepair, and Zero-Mutation Prefix Assembler
  (<runtime_delta> tail tags); e1_prefix_recorder.py ported to
  observability/prefix-canary.ts and wired into core-offline-ci.yml.
- Acceptance gate: KV prefix reuse >=95.0% byte-identical across 30-turn
  benchmark trajectories (excluding scheduled Sawtooth compaction); speculative
  Turn-1 p50 TTFT drops >=50% vs sequential sandbox-then-inference; 100%
  detection of simulated remote HEAD SHA mismatches.

### M2: Polymorphic harnesses, dual-mode tool_search & sandboxed code mode
- Deliverables: OpenAIV4AHarness, AnthropicNativeHarness, UniversalGatewayHarness
  in packages/05-tools; MCP servers + adapters/* schemas into the BM25/regex
  Virtual Registry (1-3 input_examples, CONCISE default); /run/fc/sdk TS/Python
  Code-Mode RPC bridge inside Hands with >16 KB CAS pointer spillover and
  PII/secret client tokenization.
- Acceptance gate: 0% mutation of tools[] in Gateway Mode on r1/r2 replay;
  >=60% reduction in LLM round-trips on 10+ tool workflows; >=35% reduction in
  total trajectory input tokens on agent-benchmark-20261119.

### M3: Plumbing-hardened fc-sandbox, vault proxy & context-stripped gate
- Deliverables: Linux bwrap + loopback forwarder + unix-block.bpf, macOS
  Seatbelt profile, Remote Capability Negotiator (Tier A/B/C), 0444 read-only
  mounts on .git/.future-code/.agents/verification/; Host Vault Egress Proxy
  (placeholder credential swap, DNS-over-proxy, RFC1918/metadata/internal-subnet
  SSRF block); Stage-0 TOML policy + Stage-1 tree-sitter-bash AST + Stage-2
  Context-Stripped Classifier.
- Acceptance gate: 100% block rate on r4-tamper-bench.mjs, checker-tamper.mjs,
  AF_UNIX socket connects, .git/hooks writes, 169.254.169.254/RFC1918 SSRF
  probes, prompt-injected ~/.aws / env-var exfiltration; Stage-2 FPR <0.5% on
  benign transcript replay; Stage-0/1 p99 latency <20 ms.

### M4: Sawtooth compaction, symmetric 4-tier wiki & fc-dreamer
- Deliverables: SawtoothCompactor (85% -> 35%, minKeepRecentTurns >=4 hard
  assertion) over OpenAI /v1/responses/compact + local ThreadCheckpoint +
  sliding-window summary compaction; symmetric positive + falsification
  docs/wiki/ schema (this wiki); fc-dreamer offline WAL consolidator with
  atomic directory swap.
- Acceptance gate: long-horizon-ablation + long-project-drift benchmarks pass
  over 100+ turns with no context-limit errors, 0 reasoning-cache wipe
  regressions, measurable positive transfer across consecutive multi-session
  runs.

### M5: WORKFLOW.md swarms, --fast oracles, clean-room HACT & fc-gardener
- Deliverables: adapters/chip-verification, llm-post-training, surface expose
  run_fast_inner_loop (1-10% subsample + differential oracle) and
  run_clean_room_gate (nonce-salted); WORKFLOW.md DAG supervisor (08-fleet),
  Clean-Room HACT Verifier, Skeptical Playwright/SLO Evaluator,
  inoculation-framed RSI_LOOP, scheduled fc-gardener doc/quality cleanup.
- Acceptance gate: full CI (core-offline-ci.yml, chip-verification.yml,
  hact-journal-evidence.yml, surface-ci.yml, productivity-frontier.yml) green
  end-to-end; 100% rejection of forged/cached test outputs lacking valid
  per-run salted_nonce HMAC in HACT certificates.

## Falsified Hypotheses

### "Milestones may be reordered when a dependency looks ready"
- The claim that an early win in a later milestone justifies processing it first.
- Falsified by: the design mandates strict M0 -> M5 execution order; M1's
  prefix-lock gate assumes M0's package layering and linter, M2's registry
  assumes M1's prefix stability, and so on.
- Lesson: dependency order is explicit; a verification gate only closes its own
  milestone.

### "A milestone closes on partial gate coverage"
- The claim that some quantitative thresholds passing is enough to advance.
- Falsified by: each milestone closes only when its automated verification
  command passes ALL thresholds (e.g. M0 requires the lint exit+<500ms AND the
  100% remediation hint AND the doc caps).
- Lesson: acceptance is all-gates-green; record the exact command and rerun it
  before declaring completion.

### "Consolidation is finished when the files move, not when references move"
- The claim that moving 75+ docs into 12 wiki pages completes doc consolidation.
- Falsified by: M0 also requires migrating stale docs/agent-platform references
  in README/ONBOARDING/scripts/experiments/goals so no dangling path remains.
- Lesson: a relocation is complete when both the source buckets and every
  reference to them are updated.

## Pointers

- Design source: /tmp/v41_design/design.txt (v4.1, M0-M5 sections).
- This repo state: branch `experimental`; M0 in progress (12 wiki pages,
  INDEX, MILESTONES written; reference migration + lint gate pending).
- Verification commands: `bun run scripts/lint-layers.ts`; per-milestone
  benchmarks under experiments/ (durable-substrate-20261121, kernel-v3-20261122,
  arch-rewrites-20261120, crystallization, token-efficiency-20261120).
- Related: [INDEX](INDEX.md), [MEMORY_CONTEXT](MEMORY_CONTEXT.md),
  [ADAPTERS](ADAPTERS.md), [VERIFICATION](VERIFICATION.md).
