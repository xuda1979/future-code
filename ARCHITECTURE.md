# future-code v4.1 Architecture

**Sovereign Convergent Runtime** — a decoupled four-plane autonomous R&D runtime.
This file is the architectural ToC; it is frozen at Turn 0 and must stay
under the repo-index budget (<= 150 lines / 20 KB, spec §3.2).

## 1. Six non-negotiable invariants (spec §1)

1. **Polymorphic Provider-Weight Alignment** — bind native tool primitives to each
   model family's post-training distribution (V4A `apply_patch` for OpenAI,
   `str_replace` + UUID bash for Anthropic, repaired canonical tools for gateways).
2. **Zero-Mutation KV-Cache Prefix (>= 95% reuse)** — blocks 0..2 (system, tools,
   repo index) are immutable per thread; runtime telemetry is append-only
   `<runtime_delta>` tail tags only.
3. **Dual-Mode Tool Virtualization** — turn-0 `tools[]` <= 6 primitives; domain/MCP
   schemas are deferred behind BM25/regex `tool_search` + `tool_invoke` without
   mutating the gateway `tools[]` prefix.
4. **Decoupled Brain / Session WAL / Disposable Hands** — Turn-1 inference streams
   speculatively against a signed `WorkspaceSnapshotManifest` while sandboxes
   provision behind `HandsReadyLatch`.
5. **Sawtooth Hysteresis Compaction & 4-Tier Memory** — compact only at >= 85%
   window down to 35%, `keep_recent_turns >= 4`; symmetric positive +
   falsification wiki consolidated offline by `fc-dreamer`.
6. **Plumbing-Hardened Sandboxes, Stripped Gate & Clean-Room HACT** — bwrap +
   seccomp / Seatbelt, 0444 RO protected mounts, Stage-0/1/2 classifier
   (< 0.5% FPR), `--fast` 1–10% subsampled oracles, nonce-salted HACT certs.

## 2. Package layering (spec §3.2)

Dependencies flow strictly downward; upward or circular imports are blocked in CI
by `scripts/lint-layers.ts`:

```
01-protocol < 02-config < 03-ledger < 04-sandbox < 05-tools < 06-memory
           < 07-brain < 08-fleet < adapters/*
```

| Layer | Package | Responsibility |
|---|---|---|
| 01 | `@fc/protocol` | JSON-RPC Lite schemas, Thread/Turn/Item, CAS URIs |
| 02 | `@fc/config` | Model capability profiles, TOML policy, CompactionPolicy |
| 03 | `@fc/ledger` | Tier-0 WAL, CAS store, leases, watches, HACT DAG |
| 04 | `@fc/sandbox` | bwrap+seccomp, Seatbelt, Landlock, Vault Proxy, Autonomy Gate |
| 05 | `@fc/tools` | Polymorphic edit/bash/rg, Dual-Mode tool_search, Code-Mode RPC |
| 06 | `@fc/memory` | Sawtooth Compactor, ThreadCheckpoint, Wiki store, fc-dreamer |
| 07 | `@fc/brain` | fc-daemon, Prefix Assembler, ResponseRepair, Liveness/Budget |
| 08 | `@fc/fleet` | WORKFLOW.md supervisor, Cohort, Clean-Room Verifier, Gardener |
| — | `adapters/*` | Domain surfaces: chip-verification, llm-post-training, scientific-research, surface |

Shared interfaces migrate **down** to the layer that can host them without upward
deps — normally `@fc/protocol`.

## 3. Four planes (spec §3.1)

- **Plane 1 — Brain** (`07-brain`): Speculative Turn-1 Streamer + HandsReadyLatch,
  Zero-Mutation Prefix Assembler, Pre-Ledger ResponseRepair & ProviderRecovery,
  capability-tiered deliberation (k1), budget (k3), goal liveness (k4).
- **Plane 2 — Tools** (`05-tools`): provider-aligned cores, BM25/regex Virtual
  Registry (1–3 `input_examples`), sandboxed `/run/fc/sdk` code mode with CAS
  spillover (> 16 KB) and PII client tokenization.
- **Plane 3 — Ledger & Memory** (`03-ledger` + `06-memory`): Tier-0 WAL/CAS/leases/
  HACT; Tier-1 Sawtooth dual compactor + plaintext ThreadCheckpoint; Tier-2
  symmetric wiki; Tier-3 <=150-line AGENTS/MEMORY; offline fc-dreamer.
- **Plane 4 — Containment** (`04-sandbox` + `08-fleet`): Stage-0 TOML -> Stage-1
  tree-sitter-bash AST -> Stage-2 Context-Stripped classifier; disposable Hands
  with 0444 RO `.git` / `.future-code` / verifier mounts; Host Vault Egress Proxy
  (DNS-over-proxy, blocks RFC1918/metadata SSRF); clean-room verify chain.

## 4. Zero-Mutation prefix layout

| Block | Content | Frozen? |
|---|---|---|
| 0 | System instructions | Yes |
| 1 | Turn-0 tool definitions (<= 6) | Yes |
| 2 | Repo & memory index (AGENTS.md <= 120 lines, MEMORY.md <= 30 lines) | Yes |
| 3..N | Trajectory: WAL items, tool results, summaries | Append-only |
| Tail | `<runtime_delta turn cwd budget_used_pct open_watches hint/>` | Per-turn |

## 5. Migration map (spec §3.3)

`experiments/durable-substrate-20261121/e1..e7` → `03-ledger`; `kernel-v3-20261122/
k1..k5` → `07-brain`/`06-memory`; `CONTEXT_RETIREMENT_PROTOCOL_v2` +
`token-efficiency-20261120` → `06-memory/compactor.ts` +
`observability/prefix-canary.ts`; `arch-rewrites-20261120/r1..r5` →
`05-tools`/`04-sandbox`; `crystallization/compare.py` → `06-memory/dreamer.ts`;
`HACT_EVALUATION_REPORT.md` → `03-ledger/hact.ts` + `08-fleet/verifier.ts`; the
75+ `docs/agent-platform/*.md` → 12 canonical `docs/wiki/*.md` pages, dated
experiment logs archived under `experiments/archive/`.

## 6. Compatibility policy (spec FIX-5)

| Key | Value |
|---|---|
| highWatermarkRatio | 0.85 |
| lowWatermarkRatio | 0.35 |
| minKeepRecentTurns | >= 4 (hard `FatalConfigError`) |
| staleToolResultBytes | 16_384 |

## 7. Milestones

M0 Monorepo layering + linter gate → M1 ledger + speculative boot +
prefix lock → M2 polymorphic harnesses + tool_search + code mode → M3 sandbox +
vault proxy + stripped gate → M4 sawtooth compaction + 4-tier wiki + fc-dreamer
→ M5 swarms + --fast oracles + clean-room HACT + fc-gardener. Acceptance gates
per milestone in `docs/wiki/MILESTONES.md`.
