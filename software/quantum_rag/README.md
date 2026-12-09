# qrag — Qiskit Quantum Knowledge RAG

A **separable, leak-safe knowledge library** that helps LLM coding projects
(like `quantum-gpt2` and `quantum-gpt-27B-clean`) write better Qiskit code.
It is a *library of reference knowledge*, **not an answer key**: it teaches the
modern Qiskit 2.x API, legacy→modern migrations, circuit patterns, error
signatures and output format — authored independently of any benchmark.

## Why it exists (grounded in the sibling eval results)

- `quantum-gpt2` (Qwen2.5-14B): IBM-12 = 12/12; on the 139-problem IBM Qiskit
  HumanEval it reached hard 25/139, qhe 54/139. **64% of hard-instruction
  failures were Qiskit legacy-API drift** (`execute`, `Aer`, `Unroller`,
  `opflow`, removed modules) — a *knowledge gap*, and the repo's own notes name
  **retrieval augmentation** as the forward path.
- `quantum-gpt-27B-clean` (Qwen3.8-27B): same `modern-v1` Qiskit 2.x target,
  same API-drift failure class.
- The one prior retrieval attempt was an eval-only ad-hoc TF-IDF over a 76-row
  synthetic corpus. `qrag` generalizes that into a reusable, tested, leak-free
  knowledge library any project can depend on.

## Design: separable · easy to use · easy to maintain

| Property | How |
|---|---|
| **Separable** | Pure Python package, **zero runtime dependencies** (stdlib BM25 + stdlib HTTP). Imported (`import qrag`) or run as a socket server. No coupling to any sibling repo. |
| **Easy to use** | `get_library().context(query)` returns a ready prompt block; `augment_user_prompt()` prepends it while preserving the original prompt verbatim. CLI + HTTP API included. |
| **Precise** | Default retrieval is a *precision harness*: an off-domain problem gets **no** augmentation, and on-domain gets **only** anchor-matched, band-filtered docs (no format notes, no generic-word noise). Pass `precision=False` / `--raw` for unfiltered BM25. |
| **Easy to maintain** | Knowledge is plain Markdown (frontmatter) + JSONL on disk. Add a `.md` file → it is indexed. Regenerate the API reference from the live SDK with one script. Duplicate ids fail fast. |

## Install

```bash
# from this directory
pip install -e .        # installs the `qrag` CLI entrypoint (no deps)
# or run without installing:
python3 -m qrag.cli --help
```

## Quick start

```bash
# ranked retrieval
qrag search "replace execute with backend.run on a simulator" -k 5

# the leak-safe prompt block a model consumes
qrag context "prepare a GHZ state on n qubits"

# quality / safety checks
qrag coverage                  # does the library teach every benchmark-required API?
qrag leakcheck --bench path/to/benchmark.jsonl ...   # prove no benchmark answers leak
qrag stats

# HTTP API (for projects that prefer a socket over an import)
qrag serve --host 127.0.0.1 --port 8770
```

```python
from qrag import get_library

lib = get_library()
lib.search("bind parameter to circuit", k=3)      # -> [Hit(...)]
print(lib.context("measure a bell circuit", k=4))  # -> leak-safe prompt block
```

## Integrate into a project (read-only, eval-safe)

qrag only **prepends** knowledge to the user message the project already builds.
It never touches the system prompt, chat template, `extract_code` or the grader,
so a frozen eval protocol is preserved.

**In-process** (e.g. in a box eval script, right where the prompt is built):

```python
from qrag.integrations import augment_user_prompt

user_msg = augment_user_prompt(R.build_user_prompt(row, style), k=4)
prompt = tok.apply_chat_template(
    [{"role": "system", "content": R.SYS_PROMPT},
     {"role": "user", "content": user_msg}],
    add_generation_prompt=True, tokenize=False,
)
```

**Over HTTP** (no shared filesystem / no import coupling):

```python
from qrag.integrations import HttpContextClient
ctx = HttpContextClient("http://graph-node:8770").context(user_msg, k=4)
```

If there are no relevant hits, both return the input unchanged, so evaluation
degrades gracefully to the un-augmented baseline.

## Leakage discipline

`qrag leakcheck` runs a deterministic guard against the benchmark files and
records their sha256. It removes **import prologues** (the modern-API vocabulary
the library exists to teach, and which every correct solution necessarily
contains) and then requires **zero shared substantive code** — verbatim
function-body runs (≥60 normalised chars) or high token-set overlap
(Jaccard ≥ 0.6) with any benchmark prompt/solution/test. A positive-control test
proves a copied full-function solution *is* flagged; a negative-control test
proves a short shared primitive idiom is *not*. Current state: **clean, 0/278**.

## Knowledge layout

```
knowledge/
  migration/    legacy -> modern Qiskit 2.x (execute, Aer, bind_parameters, Unroller, opflow, primitives)
  pattern/      circuit recipes (state prep, measure/counts, statevector/unitary, transpile/QASM, backends)
  error/        error signatures -> fixes (ImportError, AttributeError/TypeError/CircuitError)
  format/       output-format requirements (clean final code, no fences/prose/truncation)
  concept/      Qiskit 2.x API map
  api/          auto-generated reference from the installed SDK (JSONL)
```

Add knowledge by dropping a `.md` file with frontmatter:

```markdown
---
id: migration.my_topic
title: Short title
kind: migration           # api | migration | pattern | error | format | concept
tags: [execute, legacy, backend.run]
api: [execute, transpile]
---
Body text... and optionally a ```python block that is indexed as `code`.
```

## Development

```bash
python3 -m pytest -q tests/                 # unit + integration + guard controls
python3 scripts/eval_retrieval.py           # recall@k / MRR on the golden query set
python3 scripts/probe_failures.py           # retrieval vs REAL baseline failures (per failure class)
python3 scripts/smoke_integration.py        # end-to-end: real prompt augmentation + HTTP parity
python3 scripts/gen_api_reference.py > knowledge/api/generated_api.jsonl   # regenerate API docs (needs qiskit)
```

## Quality (measured, not asserted)

- **Grounded in real failures:** for the 118 failures in the `hard_instruction`
  baseline and the 93 in the `qhe_completion` baseline, qrag retrieves a doc of
  the correct failure class in the top-4 for **118/118** and **93/93**. Stronger:
  for every failure caused by a known legacy symbol (execute/Aer/Unroller/
  bind_parameters/opflow/…), the *rendered context* the model would receive
  contains the correct modern replacement — **52/52** (hard) and **8/8** (qhe).
  This ties the library directly to the exact errors those models hit.
- **API coverage:** 69/69 required modern-API symbols taught (100%).
- **Leakage:** clean — 0 violations vs 278 benchmark items; rendered-context
  re-check 0 shared answer runs vs 139; positive/negative controls pass.
- **Retrieval:** golden paraphrase set recall@1/3/5 = 1.0, MRR = 1.0 (dev proxy,
  separate from the IBM benchmark).
- **Example validity:** every ```python block in the library compiles.
- **Tests:** 17/17 `pytest` green.
