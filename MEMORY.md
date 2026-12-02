# Memory Index (Tier 3, frozen at Turn 0)

Frozen Block-2 index. Cap: 30 lines / combined with AGENTS.md <= 150 lines
(enforced by scripts/lint-layers.ts). Canonical knowledge lives in the 12
docs/wiki/*.md pages (Tier 2), auto-curated by fc-dreamer with symmetric
positive + falsification schema.

- [FOUNDRY](docs/wiki/FOUNDRY.md) — Foundry harness, Swarm, cohort coordination, workflow policy
- [SCHEDULING](docs/wiki/SCHEDULING.md) — adaptive critical path, dispatch scaling, remote sessions
- [EVIDENCE](docs/wiki/EVIDENCE.md) — evidence fabric, generalization evidence, guardrails
- [RECOVERY](docs/wiki/RECOVERY.md) — durable diagnostics, provider recovery, response repair
- [MEMORY_CONTEXT](docs/wiki/MEMORY_CONTEXT.md) — episodic/intervention/progress memory, context efficiency
- [VERIFICATION](docs/wiki/VERIFICATION.md) — evidence-first decisions, verification pipeline & completion
- [OPERATIONS](docs/wiki/OPERATIONS.md) — project operations, git delivery, interactive surfaces
- [PRODUCTIVITY](docs/wiki/PRODUCTIVITY.md) — execution productivity, tool batching, source search
- [RESEARCH](docs/wiki/RESEARCH.md) — experiment pipelines, falsification debugging, R&D methodology
- [RSI](docs/wiki/RSI.md) — recursive self-improvement loop, autonomy reviews
- [RUNTIME](docs/wiki/RUNTIME.md) — kernel evolution, bounded deliberation, lifecycle review
- [ADAPTERS](docs/wiki/ADAPTERS.md) — chip-verification, llm-post-training, scientific-research surfaces
- [INDEX](docs/wiki/INDEX.md) — page registry
- [MILESTONES](docs/wiki/MILESTONES.md) — per-milestone M0..M5 acceptance gates

Key invariants: forward-only package imports (packages/01-protocol < 08-fleet <
adapters/*); frozen ivc 0..2; zero-mutation KV prefix; `tasks`+`spawn_edges`
authoritative; clean-room nonce-salted HACT before VERIFIED_COMPLETE.
