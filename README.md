# Future-Code

[中文](README.zh.md)

Future-Code is a project-neutral runtime for sustained development, research and
governed external operations using
external LLM APIs. Models propose plans, code, tools and hypotheses. The kernel
controls execution authority; independent checks determine acceptance.

**Models propose. Evidence decides. Future-Code enforces.**

The installed interactive `future-code` command now uses persistent terminal
sessions by default (Python 3 and tmux required). Closing an SSH/browser terminal
leaves the application and its model proxy running. Use `future-code --sessions`
and `future-code --attach ID` after reconnecting; `--foreground` opts out.
Ordinary CLI sessions also default to permission bypass. Explicit
`--permission-mode default` / `plan`, configured permission modes, and managed
policy take precedence; `FUTURE_CODE_SKIP_PERMISSIONS=0` restores the prompted
fallback. See [remote sessions and defaults](docs/wiki/SCHEDULING.md).

Add a model URL and API key locally with `/model add <id> <base-url>`; the key
prompt is masked. Scripts and agents can use `future-code --model-endpoint add
<id> <base-url> --api-key-env ENV_NAME`. Saving does not call a model. See
[model endpoint setup](docs/wiki/RECOVERY.md) for protocols,
selection checks and upgrade requirements.

## Architecture

```mermaid
flowchart TD
    Objective["Human objective and acceptance contract"] --> Cognition["Cognitive plane: external LLMs"]
    Cognition -->|"Proposal<T>"| Kernel["Sovereign kernel: admit, reject, defer"]
    Kernel --> Execution["Execution: worktrees, tools, remote jobs"]
    Execution --> Evidence["Evidence plane: observations, receipts, claims"]
    Evidence --> Verification["Independent verification and adjudication"]
    Verification -->|"verified outcomes"| Learning["Reflection and contextual intervention policy"]
    Learning --> Cognition
    Verification -->|"acceptance evidence"| Kernel
```

| Boundary | Responsibility | Implementation |
|---|---|---|
| Cognition | Open-ended reasoning, decomposition, code and hypotheses | `src/harness/foundry/swarm/model.ts`, `recovery.ts` |
| Authority | Proposal admission, frozen contracts, DAG, scopes, budgets, leases and recovery | `src/harness/foundry/` |
| Evidence | Append-only observations, immutable artifacts, retractable claims, conflicts and independent adjudication | `store.ts`, `evidenceFabric.ts`, `claims.ts`, `adjudication.ts` |
| Learning | Host-measured reflection and contextual intervention recommendations | `rndReflection.ts`, `interventionMemory.ts`, `contextualPolicy.ts` |

A model's final answer cannot mark a task PASS, increase authority, change a
verifier or erase history. Scheduler algorithms and constraint checks remain
host-owned. Policy recommendations cannot bypass admission or verification.

## Capabilities

- Durable task DAGs, bounded child spawning, lease fencing and crash recovery.
- Optional independent workflow policy reviews with bounded state pages, atomic
  child-DAG/timeout/parallelism proposals and durable audit receipts.
- Optional evidence-driven research frontiers: parallel hypothesis lines, early
  falsification, atomic work reservations and bounded search allocation.
- Evaluator-guided program discovery: fresh external-LLM sessions, protected
  algorithm families, trade-off archives, rejection feedback and resumable rounds.
- Optional theoretical research contracts: exact proof targets, checked lemma
  dependencies, shared-premise prioritization and revocable deductive knowledge.
- Scoped worktrees, pinned checks, final integration and resumable agent journals.
- Reusable prepared command stages: build once per independent validation and
  share identified artifacts across isolated parameterized checks.
- Optional chip-verification adapters: seeded RTL regressions, UVM/JUnit/SBY
  evidence, requirement traceability and functional coverage gates.
- External job identity, reconciliation and cumulative objective budgets.
- Content-addressed artifacts and immutable event/evidence histories.
- Versioned hypotheses with retraction, dependency invalidation and explicit conflicts.
- Optional autonomous project knowledge: expert packs, observed failures, reusable
  experience cards, checked scientific findings and bounded cross-run retrieval.
- Optional continuous operations: durable events/timers, project-defined external
  capabilities, cross-run action identities, atomic resource reservations,
  inspected outcomes, obligations and account-wide model-request ceilings.
- Operator-supplied evidence packs with pinned content; project knowledge,
  substantive policies and executable domain validators stay in project adapters.
- Contextual recovery recommendations with sample counts, uncertainty and abstention.
- Paired real-project evaluation with wall time, model requests, quality gates and nullable cost.

These mechanisms govern the Foundry/Swarm entrypoints. The older terminal CLI
and HACT research implementations remain separate code paths.

## Quick start

The core uses Node >=22.16 on Linux/macOS/WSL, built-in SQLite and TypeScript
stripping. The core commands below need no npm installation or model credential.
Run them from the repository root:

```sh
node scripts/test-foundry.mjs
node --experimental-strip-types src/harness/foundry/cli.ts init --spec examples/foundry/spec.json
node --experimental-strip-types src/harness/foundry/cli.ts run --tasks examples/foundry/tasks.json --allow-exec
node --experimental-strip-types src/harness/foundry/cli.ts status
```

The example uses deterministic worker/checker programs. Use a fresh `--root DIR`
for a new contract; initialization does not overwrite an existing harness.

For external-API coding agents, adapt `examples/swarm/spec.json` with your project,
provider URL, model ID, credential environment name and independent checks:

```sh
node --experimental-strip-types src/harness/foundry/swarm/cli.ts init --spec YOUR_SPEC.json --allow-exec
node --experimental-strip-types src/harness/foundry/swarm/cli.ts run --tasks YOUR_TASKS.json --allow-exec
node --experimental-strip-types src/harness/foundry/swarm/cli.ts integrate --run RUN_ID --allow-exec
```

`supervise --objective ID --goal FILE --tasks FILE --allow-exec` keeps a durable
objective attached through execution, bounded recovery and final verification.
`objective`, `episode`, `reflection`, `claims` and `status` expose saved evidence.
Model requests use the configured external service and its quotas. Future-Code
has no control over provider KV caches, batching or inference engines.

## Verification and productivity

```sh
node scripts/test-correctness.mjs
node scripts/test-resilience.mjs
node scripts/test-foundry.mjs
node scripts/test-swarm.mjs
node scripts/test-commands.mjs
```

[Real-project evaluation](docs/wiki/VERIFICATION.md) describes
matched baseline/candidate trials and report provenance. Offline fixtures measure
host behavior; live-model productivity requires actual external-API trials.
Missing token or dollar measurements remain unknown.

## Documentation

| Topic | Guide |
|---|---|
| Architectural principles and trust boundaries | [Sovereign kernel](docs/wiki/RSI.md) |
| Disconnect survival, terminal sessions and permission defaults | [Remote sessions](docs/wiki/SCHEDULING.md) |
| Claims, evidence, conflicts and adjudication | [Knowledge protocol](docs/wiki/MEMORY_CONTEXT.md) |
| Human requests, skills, knowledge and autonomous experience accumulation | [Project knowledge](docs/wiki/MEMORY_CONTEXT.md) |
| Continuous external work, capability grants, resources, deadlines and service commands | [Project-neutral operations](docs/wiki/OPERATIONS.md) |
| Frozen contracts and recipe experiments | [Foundry](docs/wiki/FOUNDRY.md) |
| External-API agents and durable sessions | [Swarm](docs/wiki/FOUNDRY.md) |
| RTL simulation, lint, chip evidence and coverage closure | [Chip verification](docs/wiki/VERIFICATION.md) |
| General preparation and artifact reuse within a validation call | [Prepared commands](docs/wiki/OPERATIONS.md) |
| Independent policy proposals during execution | [Workflow policy](docs/wiki/FOUNDRY.md) |
| Parallel hypothesis search and evidence-gated delegation | [Research frontiers](docs/wiki/RESEARCH.md) |
| Research effort, checked dead ends and verifier mutation controls | [Bounded deliberation and verifier audits](docs/wiki/RUNTIME.md) |
| Iterative candidate-program search with independent evaluators | [Evaluator-guided discovery](docs/wiki/VERIFICATION.md) |
| Expected information gain and cost-aware experiment selection | [Active experimental design](docs/wiki/RESEARCH.md) |
| Theoretical science, proof obligations and lemma teams | [Theoretical research](docs/wiki/RESEARCH.md) |
| Recovery and remote compute | [Resilient R&D](docs/wiki/RECOVERY.md) |
| Provider cooldowns, recovery probes and bounded transport | [External API recovery](docs/wiki/RECOVERY.md) |
| Bounded correction of malformed or empty worker replies | [Model-response repair](docs/wiki/RECOVERY.md) |
| Evidence and allocation | [Evidence Fabric](docs/wiki/EVIDENCE.md) |
| Measured self-reflection | [R&D reflection](docs/wiki/RSI.md) |
| Execution timings, context retirement and resource wakeups | [Execution productivity](docs/wiki/PRODUCTIVITY.md) |
| Root-objective continuity and reduced repeated prompt instructions | [Objective focus and context efficiency](docs/wiki/MEMORY_CONTEXT.md) |
| Effect-safe model fallback and isolated self-improvement | [Execution lifecycle review](docs/wiki/PRODUCTIVITY.md) |
| Execution review, indexed dispatch and alternate-model recovery | [Dispatch scaling](docs/wiki/SCHEDULING.md) |
| Parallel reads and replayable edit batches | [Tool batching](docs/wiki/PRODUCTIVITY.md) |
| Scoped literal source search and repository review priorities | [Source search](docs/wiki/PRODUCTIVITY.md) |
| Remote file batches and worker replacement | [Remote batch recovery](docs/wiki/SCHEDULING.md) |
| Premise probes, cross-patch failure loops and fresh-context audits | [Falsification debugging](docs/wiki/RESEARCH.md) |
| Proactive measurement reviews and prerequisites for external experiments | [Evidence-first decisions](docs/wiki/VERIFICATION.md) |
| Methodology discovery, workload coverage and external-performance diagnostics | [Generalization evidence](docs/wiki/EVIDENCE.md) |
| Empirical strategy learning | [Intervention memory](docs/wiki/MEMORY_CONTEXT.md) |
| Current regression and real-source evidence | [Validation](docs/wiki/EVIDENCE.md) |
| Full terminal CLI setup | [Linux deployment](DEPLOY-LINUX.md), [onboarding](ONBOARDING.md) |
| Release technical reports and patent disclosure | [Release documents](docs/release/README.md) |

## Repository map

| Path | Contents |
|---|---|
| `src/harness/foundry/` | Governed runtime and public host API |
| `src/harness/foundry/swarm/` | External model adapter, tools, workspace and objective supervisor |
| `tests/`, `scripts/` | Regression gates and evaluation tools |
| `examples/` | Offline examples and operator configuration |
| `docs/wiki/` | Consolidated system contracts and operating guides |
| `src/` outside Foundry | Terminal CLI and existing integrations |
| `paper/`, `hact-paper/` | Research manuscripts and experiments |

[Source provenance](docs/SOURCE_PROVENANCE.md) records the imported-source
boundary. Existing source notices remain applicable; documentation changes do
not assign ownership or grant a repository-wide license.

Optional [verified browser/GUI surfaces](docs/wiki/OPERATIONS.md) provide frame-scoped targets, guarded input, state-delta receipts and persistent human handoff through the existing operations tools.
