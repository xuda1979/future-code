# Future-Code Agent Instructions

Frozen at Turn 0 as repo-index Block 2 (must stay <= 120 lines). Source of
truth: `src/` (legacy runtime), `packages/` (v4.1 layered kernel upstream),
`adapters/` (domain surfaces), `tests/`, `docs/wiki/`. Generated patches,
copied diffs, temporary build output, state databases, worktrees and benchmark
output are never source of truth. Prefer reading the smallest relevant
source/test set; never reconstruct current behavior from historical patches.

## Layering

Dependencies flow strictly downward: `01-protocol < 02-config < 03-ledger <
04-sandbox < 05-tools < 06-memory < 07-brain < 08-fleet < adapters/*`. Upward,
circular or same-layer-foreign imports are blocked by `scripts/lint-layers.ts`.
Move shared interfaces into the lowest layer that can host them (`@fc/protocol`
by default). Never import `src/` legacy runtime from `packages/`; migrate
increments upstream per ARCHITECTURE.md §5.

## External LLM boundary

Future-Code is project-neutral. Keep field-specific tools, evidence semantics,
reference models and prompts in optional project adapters/configurations. Shared
runtime improvements must express reusable execution, resource or evidence
mechanisms without a built-in chip, quantum, biology or other domain policy.
Amortize deterministic preparation only within the current frozen-input check;
independent verification must rebuild its own evidence and reject changed shared
artifacts. Never use an exploratory cache receipt to skip final acceptance.
LLMs are opaque external API services. Use provider prompt-cache hints only as
optional API features — never as host-owned KV-cache guarantees.

Host-controlled: task decomposition and dynamic DAG expansion; task/agent
assignment; request concurrency and quota pools; prompt/context construction;
persistent state and replay; tools and verification; recovery/replanning;
local/remote job orchestration. Not host-controlled: provider KV caches or
prefix-tree memory; SGLang/vLLM/llama.cpp internals; continuous batching or
prefill scheduling; model placement, GPU/NPU topology or inference-engine
scheduler state.

## Development contract

1. Preserve the immutable acceptance boundary. A model response is never proof
   of correctness.
2. Add or update a focused regression test before or with behavioral changes.
3. Keep task contexts narrow; prefer durable receipts/references over copied
   transcripts.
4. Use bounded retries. Repeating the same failed operation without new
   evidence is a defect.
5. Keep external effects idempotent or explicitly reconciled before replacement
   work.
6. Dynamic child tasks must stay within parent authority and host-enforced
   depth/count limits.
7. Do not weaken checks, protected paths, budgets or verification to obtain a
   PASS.
8. Preserve resumability: crashes may leave durable state, never fabricated
   success.
9. Prefix invariants: freeze blocks 0..2 per thread; emit dynamic telemetry
   only as `<runtime_delta>` tail tags; never mutate `tools[]` in Gateway Mode.
10. For scheduler changes, keep `tasks` and `spawn_edges` authoritative;
    derived scheduler indexes must be rebuildable.
11. For large swarms, avoid full-run scans in steady-state claim/refill paths.
12. Evidence Fabric is a derived semantic/evidence plane, never a second
    scheduler: `tasks` + `spawn_edges` remain authoritative for execution.
13. Resource allocation may use host-measured evidence, cost, novelty and
    history, but never an LLM-authored feasibility score to bypass
    dependencies, priority, scope, budgets or verification.
14. Strong contradictory evidence must remain explicit and be resolved through
    a machine-checkable adjudication task; never use majority vote as
    acceptance.
15. Every tool with side effects must have explicit replay/idempotency/
    reconciliation semantics before the model can exercise it.

## Verification

Run the focused test first; for Foundry/Swarm/layered-kernel changes run the
full set:

```sh
bun run scripts/lint-layers.ts
node scripts/test-correctness.mjs
node scripts/test-resilience.mjs
node scripts/test-foundry.mjs
node scripts/test-swarm.mjs
node scripts/test-commands.mjs
```

Synthetic stress tests measure scheduler/runtime behavior only. Do not present
them as evidence of live-LLM productivity.

## Operators

Operator documentation consolidated in `docs/wiki/` (12 canonical pages,
indexed by MEMORY.md and docs/wiki/INDEX.md). Per-milestone acceptance gates:
`docs/wiki/MILESTONES.md`.
