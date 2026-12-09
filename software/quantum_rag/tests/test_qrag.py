"""Unit + integration tests for qrag. Run: python3 -m pytest -q tests/"""
import json
import os
import sys

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from qrag import get_library, tokenize, Document  # noqa: E402
from qrag.schema import doc_from_markdown, _parse_frontmatter  # noqa: E402
from qrag.retriever import Retriever  # noqa: E402
from qrag.render import render_context  # noqa: E402
from qrag.guard import _strip_imports, _norm, _shared_run, verify_no_leakage  # noqa: E402
from qrag.coverage import coverage_report  # noqa: E402

KNOWLEDGE = os.path.join(ROOT, "knowledge")
BENCH = [
    "/Users/daxu/software/quantum-gpt2/problems/qhe139/qiskit_humaneval_139_hard_instruction.jsonl",
    "/Users/daxu/software/quantum-gpt2/problems/qhe139/qiskit_humaneval_139_qhe_completion.jsonl",
]


@pytest.fixture(scope="module")
def lib():
    return get_library()


def test_tokenize_splits_snake_and_camel():
    toks = tokenize("assign_parameters AerSimulator QuantumCircuit")
    assert "assign_parameters" in toks and "assign" in toks and "parameters" in toks
    assert "aersimulator" in toks and "aer" in toks
    assert "quantumcircuit" in toks and "quantum" in toks


def test_frontmatter_parse():
    text = "---\nid: x.y\ntitle: Hello\ntags: [a, b]\nkind: pattern\n---\nbody here"
    meta, body = _parse_frontmatter(text)
    assert meta["id"] == "x.y" and meta["tags"] == ["a", "b"] and body.strip() == "body here"


def test_duplicate_id_rejected(tmp_path):
    p = tmp_path / "a.md"
    p.write_text("---\nid: dup\ntitle: t\n---\nbody")
    from qrag.schema import load_knowledge
    with pytest.raises(ValueError):
        load_knowledge([str(p), str(p)])


def test_library_loads_bundled(lib):
    st = lib.stats()
    assert st["docs"] >= 60
    for kind in ("migration", "pattern", "error", "format", "concept", "api"):
        assert st["by_kind"].get(kind, 0) >= 1, f"missing kind {kind}"


def test_search_relevant(lib):
    hits = lib.search("replace execute with backend run", k=3)
    assert hits and hits[0].doc.id == "migration.execute_removed"


def test_search_no_match_returns_empty(lib):
    assert lib.search("zzz qqq nonexistent token xyzzy", k=3) == []


def test_context_nonempty_for_match(lib):
    ctx = lib.context("bell state two qubits", k=2, max_chars=1500)
    assert "reference notes" in ctx and "solve the actual task" in ctx
    assert len(ctx) > 100


# Real off-domain problems (from the hand-labeled gold set): non-quantum coding
# tasks that must receive no augmentation at all.
OFF_DOMAIN = [
    "Implement a memory-bounded JSONL ETL CLI that streams a large file, "
    "transforms records, and writes them out with a self-contained test fixture generator.",
    "Design and implement a small typed plugin registry supporting 12 fixture "
    "plugins with precedence layers and validation.",
    "Build a typed configuration loader with exactly four precedence layers, "
    "from low to high, merging dictionaries.",
]


def test_precision_off_domain_empty(lib):
    """Off-domain (non-quantum) problems must return no augmentation."""
    for q in OFF_DOMAIN:
        assert lib.precision.anchors(q) == set(), f"spurious anchor in: {q}"
        assert lib.search(q, k=5) == [], f"off-domain leaked docs: {q}"
        assert lib.context(q) == ""


def test_precision_returns_only_relevant(lib):
    """On-domain problems return hits that share a specific anchor, never format docs."""
    hits = lib.search("replace execute with backend run", k=5)
    assert hits
    assert all(h.doc.kind != "format" for h in hits)
    assert hits[0].doc.id == "migration.execute_removed"


def test_precision_raw_toggle_differs(lib):
    """precision=False (raw BM25) still returns hits for an off-domain query that
    the precision gate drops; precision=True is the default."""
    q = OFF_DOMAIN[1]  # plugin registry: no specific quantum anchor
    assert lib.search(q, k=5) == []
    assert lib.search(q, k=5, precision=False) != []


def test_precision_gold_set_passes(lib):
    """Acceptance: the honest gold eval must PASS (precision/hit-rate/off-domain/traps)."""
    gold = json.load(open(os.path.join(ROOT, "tests", "gold_precision.json")))["cases"]
    tp = ret = rel_total = on = on_hit = off = off_clean = 0
    for c in gold:
        ids = [h.doc.id for h in lib.search(c["query"], k=5)]
        if not c["on_domain"]:
            off += 1
            off_clean += int(len(ids) == 0)
            continue
        on += 1
        rel = set(c["relevant"])
        got = [i for i in ids if i in rel]
        bad = [i for i in ids if i in c["irrelevant_must_not"]]
        assert not bad, f"{c['id']} returned forbidden docs {bad}"
        ret += len(ids)
        tp += len(got)
        rel_total += len(rel)
        on_hit += int(len(got) > 0)
    assert on_hit / on >= 0.95
    assert tp / max(1, ret) >= 0.80
    assert off_clean == off


def test_context_respects_budget(lib):
    small = lib.context("replace execute with modern backend run", k=5, max_chars=700)
    # top hit is always included, truncated, so never empty
    assert "reference notes" in small
    assert len(small) <= 900  # header/footer + truncated body


def test_render_empty_hits():
    assert render_context([]) == ""


def test_retriever_requires_docs():
    with pytest.raises(ValueError):
        Retriever([])


def test_coverage_complete(lib):
    rep = lib.coverage()
    assert rep["rate"] >= 0.95, f"coverage {rep['covered']}/{rep['required']} missing {rep['missing']}"


def test_strip_imports():
    code = "from qiskit import QuantumCircuit\nimport numpy as np\nqc = QuantumCircuit(2)\nqc.h(0)"
    stripped = _strip_imports(code)
    assert "QuantumCircuit(2)" in stripped and "import numpy" not in stripped


def test_knowledge_code_blocks_compile():
    """Every ```python block in the authored knowledge library must be
    syntactically valid, so the examples are safe to copy."""
    import glob
    import re
    blocks = 0
    for path in glob.glob(os.path.join(KNOWLEDGE, "**", "*.md"), recursive=True):
        text = open(path, encoding="utf-8").read()
        for m in re.finditer(r"```(?:python|py)?\n(.*?)```", text, re.S):
            code = m.group(1)
            if not code.strip():
                continue
            compile(code, path, "exec")
            blocks += 1
    assert blocks >= 10, f"expected the knowledge library to contain code examples, found {blocks}"


@pytest.mark.skipif(not all(os.path.exists(p) for p in BENCH), reason="benchmark not present")
def test_leakcheck_clean(lib):
    rep = verify_no_leakage(lib.docs, BENCH)
    assert rep["clean"], f"{len(rep['violations'])} violations: {rep['violations'][:3]}"


def test_leakcheck_detects_synthetic_leak(tmp_path):
    # Positive control: a doc that copies a realistic (full-function) benchmark
    # solution must be flagged. The solution is sized like a real answer, i.e.
    # above the guard's substantive-code operating point.
    sol = (
        "def create_bell_statevector():\n"
        "    qc = QuantumCircuit(2)\n"
        "    qc.h(0)\n"
        "    qc.cx(0, 1)\n"
        "    return Statevector.from_instruction(qc)"
    )
    bench = tmp_path / "b.jsonl"
    bench.write_text(json.dumps({"task_id": "t/1", "prompt": "make bell vector",
                                 "canonical_solution": sol, "test": "check(create_bell_statevector)"}))
    leaky = Document(id="leak", title="bell", body=sol, code=sol, kind="pattern")
    rep = verify_no_leakage([leaky], [str(bench)])
    assert not rep["clean"], "guard failed to catch copied solution"


def test_guard_allows_shared_short_idiom():
    # Negative control: a short shared primitive idiom (what the library MUST
    # teach) must NOT be flagged as leakage.
    idiom = "qc = QuantumCircuit(2)\nqc.h(0); qc.cx(0, 1)"
    assert len(_norm(idiom)) < 60  # below the substantive-code line
    bench_doc = Document(id="teach", title="bell", body=idiom, code=idiom, kind="pattern")
    item = type("I", (), {"task_id": "t", "prompt": "make bell", "solution": idiom, "test": ""})
    from qrag.guard import _is_leak
    assert _is_leak(bench_doc, item) == []


def test_shared_run_detects():
    # Shared run must exceed MIN_RUN (60 normalised chars) to be flagged.
    shared = "this is a sufficiently long shared chunk of code abcdefghijklmnopqrstuv"
    assert len(shared) >= 60
    a = "x" * 10 + shared + "y" * 10
    b = "prefix " + shared + " suffix"
    assert _shared_run(_norm(a), _norm(b))
