# Workflow Definitions (WORKFLOW.md)

Declarative YAML+Markdown DAG definitions for multi-worker runs. `08-fleet`
supervises a WORKFLOW.md DAG: each node transitions through
`PENDING -> READY -> RUNNING -> VERIFIED_COMPLETE` only after an independent,
out-of-band clean-room verifier accepts it (spec §4.4, M5). `tasks` and
`spawn_edges` remain the authoritative execution state; any derived scheduler
index must be rebuildable from them (AGENTS.md contract 10).

## Syntax

A WORKFLOW.md file is Markdown with one fenced YAML block per node. Nodes may
call `actions` (declared tools), child WORKFLOW.md files (sub-DAGs), or shell
commands. Example:

````markdown
## node: extract-and-verify

```yaml
id: extract-and-verify
milestone: M3
action: run_fast_inner_loop
args:
  workspace: adapters/chip-verification
  sample_pct: 0.05
  seed: 42
verification:
  gate: run_clean_room_gate
  timeout_s: 3600
```

Any Markdown prose below the YAML is the node's operator-visible rationale.
````

## Node fields

| Field | Meaning |
| :--- | :--- |
| `id` | Unique node id used in `spawn_edges`. |
| `milestone` | M0..M5 this node serves. |
| `action` / `child` / `command` | One of: adapter tool action, child WORKFLOW.md sub-DAG, or shell command. |
| `args` | Static arguments passed to the action. |
| `verification.gate` | The clean-room gate command; no node becomes `VERIFIED_COMPLETE` on self-reported output. |
| `verification.timeout_s` | Hard budget; bounded retries only on new evidence. |

## Governance

- DAG admission and scheduling (leases, attempts, critical path) are owned by
  the host `Scheduler`; WORKFLOW.md never overrides scope, budgets, or
  authority (AGENTS.md contracts 1, 4, 6, 10).
- Derived indexes are rebuildable from `tasks` + `spawn_edges`; a crash leaves
  durable state, never fabricated success (contract 8).
- Knowledge pages use the symmetric positive+falsification schema; playbooks
  distilled by fc-dreamer land under `docs/wiki/` (see
  [docs/wiki/MEMORY_CONTEXT.md](docs/wiki/MEMORY_CONTEXT.md)).
