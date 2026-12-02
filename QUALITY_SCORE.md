# Quality Score (QUALITY_SCORE.md)

Per-package health scores maintained by `fc-gardener` (scheduled cleanup
workflow, spec M5). Scores are host-measured and machine-checkable; an
independent Skeptical Evaluator grades architectural cleanliness,
QUALITY_SCORE.md adherence, and runtime SLOs (spec §4.4). This file is a
derived ledger — regenerate it with `fc gardener --refresh`, never edit by
hand during a milestone.

Score components (0..100 each):

| Component | Meaning |
| :--- | :--- |
| `layers_ok` | Forward-only import lattice passes `bun run scripts/lint-layers.ts`. |
| `tests_ok` | Focused regression suite passes (per package: `node scripts/test-*.mjs`). |
| `evidences_ok` | Persisted structured evidence meets the independent-verification contract. |
| `doc_ok` | Tier-2/3 docs current; symmetric positive+falsification schema, no orphans. |
| `latency_ok` | Host-measured p50/p99 within the package's milestone gate. |

Composite = mean of components, rounded to one decimal.
Legend: `>= 90` healthy, `>= 75` watch, `< 75` requalify before next milestone.

| Package | layers_ok | tests_ok | evidences_ok | doc_ok | latency_ok | Composite |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| packages/01-protocol | — | — | — | — | — | pending |
| packages/02-config | — | — | — | — | — | pending |
| packages/03-ledger | — | — | — | — | — | pending |
| packages/04-sandbox | — | — | — | — | — | pending |
| packages/05-tools | — | — | — | — | — | pending |
| packages/06-memory | — | — | — | — | — | pending |
| packages/07-brain | — | — | — | — | — | pending |
| packages/08-fleet | — | — | — | — | — | pending |
| adapters/chip-verification | — | — | — | — | — | pending |
| adapters/llm-post-training | — | — | — | — | — | pending |
| adapters/scientific-research | — | — | — | — | — | pending |

Milestone gates are enumerated in [docs/wiki/MILESTONES.md](docs/wiki/MILESTONES.md).
