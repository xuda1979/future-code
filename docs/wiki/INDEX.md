# Index

## Scope

Page registry for the 12-topic consolidated wiki. Each page stores both
Verified Working Patterns (exact commands, invariants, fast paths that
succeeded) and Falsified Hypotheses (approaches proven wrong with evidence),
per the symmetric Tier-2 schema. Tips for readers: pages are topic-partitioned,
not chronological; cross-links at the bottom of each page point to adjacent
topics; the per-milestone acceptance gates live in
[MILESTONES](MILESTONES.md).

| Page | Scope |
| ---- | ----- |
| [FOUNDRY](FOUNDRY.md) | Foundry harness, Swarm, cohort coordination, workflow policy, prepared-command engine |
| [SCHEDULING](SCHEDULING.md) | Adaptive critical path, dispatch scaling, remote sessions |
| [EVIDENCE](EVIDENCE.md) | Evidence fabric, generalization evidence, guardrails, evidence strength typing |
| [RECOVERY](RECOVERY.md) | Durable diagnostics, provider recovery, response repair, fault injection |
| [MEMORY_CONTEXT](MEMORY_CONTEXT.md) | Episodic/intervention/progress memory, context efficiency, prefix stability |
| [VERIFICATION](VERIFICATION.md) | Evidence-first decisions, verification pipeline & completion boundary, chip-verification spec, evaluator-guided discovery |
| [OPERATIONS](OPERATIONS.md) | Project operations, git delivery, interactive surfaces |
| [PRODUCTIVITY](PRODUCTIVITY.md) | Execution productivity, tool batching, source search |
| [RESEARCH](RESEARCH.md) | Experiment pipelines, falsification debugging, R&D methodology |
| [RSI](RSI.md) | Recursive self-improvement loop, autonomy reviews |
| [RUNTIME](RUNTIME.md) | Kernel evolution, bounded deliberation, lifecycle review |
| [ADAPTERS](ADAPTERS.md) | Chip-verification, llm-post-training, research, scientific-research, surface adapters; provider-terminal comparison |

## Verified Working Patterns

### Reading order by audience (verified in practice)
- Operators and oncall: OPERATIONS, RECOVERY, SCHEDULING.
- Adapter authors: ADAPTERS + VERIFICATION (chip spec) + RESEARCH (paired-table protocols).
- Kernel/architecture work: FOUNDRY, RUNTIME, MEMORY_CONTEXT, EVIDENCE.
- Long-horizon autonomy: RSI, PRODUCTIVITY, MILESTONES M4/M5.

### Registry invariants
- Every page validates against the locked schema: Title / Scope (with a
  "Consolidates" source list) / Verified Working Patterns / Falsified
  Hypotheses / Pointers. INDEX and MILESTONES are the only registry/completion
  pages and carry no source buckets.
- AGENTS.md (Tier 3, <=120 lines) and MEMORY.md (Tier 3, <=30 lines) index
  these pages; combined cap 150 lines enforced by `scripts/lint-layers.ts`.
- Falsified-hypothesis entries must state the claim, the falsifying evidence
  source, and the lesson — never "record failures only" (rigid negative-only
  memory degraded CL-Bench by -0.234 in experiments).

### Adding a page
1. Create `docs/wiki/<TOPIC>.md` with the locked schema.
2. Add the row to the registry table above.
3. Add the `- [<TOPIC>](docs/wiki/<TOPIC>.md) — <one-line hook>` line to
   `MEMORY.md` and a pointer in AGENTS.md.
4. Re-run `bun run scripts/lint-layers.ts` to confirm the size caps still hold.

## Falsified Hypotheses

### "A 13th topic page is free if the source set overlaps"
- The claim that a wiki page may be added for a topic that merely overlaps an
  existing page.
- Falsified by: the M0 consolidation target is exactly 12 structured topic
  pages; the chip-verification spec is a section of VERIFICATION, not its own
  page, and its adapter code is a section of ADAPTERS — each source bucket maps
  to exactly one page (verify with the per-page "Consolidates" lists).
- Lesson: keep the 12-topic partition; overlap belongs in cross-pointers, not
  new pages.

### "The registry should enumerate every source file"
- The claim that INDEX.md lists every consolidated docs/agent-platform file.
- Falsified by: each topic page's Scope carries its own "Consolidates: ..."
  source list; the registry documents page-level scope and reading order only.
- Lesson: avoid duplication — the source-of-truth mapping lives with the page,
  not the index.

## Pointers

- Registry you are reading: this file.
- Acceptance gates: next page [MILESTONES](MILESTONES.md).
- Tier-3 indices: `AGENTS.md`, `MEMORY.md` (both at repo root).
- Source buckets: `docs/agent-platform/*.md`, `adapters/*`, `experiments/*`.
- Linter: `scripts/lint-layers.ts`; validation records under `validation/`.
