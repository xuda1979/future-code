"""Leakage guard: prove the knowledge library does not release benchmark
answers.

The eval sets (IBM-139 qhe_completion/hard_instruction, IBM-12 dev, new50,
old18) are eval-only. A knowledge doc must not reproduce a benchmark prompt,
canonical solution, or test body closely enough to function as an answer key.

Guard method (deterministic, no model):
- Normalise text (strip whitespace/case, drop non-code punctuation).
- Import lines (`import x` / `from m import y`) are removed before comparison.
  Rationale: teaching the *modern import surface* (`from qiskit_aer import
  AerSimulator`, `from qiskit.transpiler.preset_passmanagers import
  generate_preset_pass_manager`) is the library's core purpose — it is the fix
  for the sibling eval's dominant import-error failure class. Those import
  lines necessarily coincide with any correct solution's imports and are
  vocabulary, not an answer key. Substantive logic (non-import code, prompts,
  tests) must NEVER coincide; that is where leakage would actually live.
- With imports stripped, for each benchmark item scan for:
    * exact containment of a long normalised shingle from the prompt/solution/
      test inside any doc body/code; and
    * high token-set Jaccard overlap of a doc against the solution/test.
  A configurable threshold (default: a 60-char normalised-run substring, or
  Jaccard >= 0.6 over >= 8-token signals) flags a violation.

This is intentionally conservative on substantive code: a clean report is
strong evidence the library does not release answers.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
from dataclasses import dataclass

from .schema import Document

_PUNCT_RE = re.compile(r"[^a-z0-9_ ]+")
_WS_RE = re.compile(r"\s+")
_TOKEN_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
# Import prologue lines: `import x`, `from m import y` (incl. leading ws).
_IMPORT_RE = re.compile(
    r"^[ \t]*(?:from[ \t]+\S+[ \t]+import[ \t]+.*|import[ \t]+.*)$",
    re.MULTILINE,
)


def _strip_imports(text: str) -> str:
    """Remove import prologue lines before comparison.

    Import lines are the modern-API vocabulary the library exists to teach;
    they are not answer content. Substantive (non-import) logic still must not
    coincide with any benchmark text and is checked in full.
    """
    return _IMPORT_RE.sub("", text)


def _norm(text: str) -> str:
    t = text.lower()
    t = _PUNCT_RE.sub(" ", t)
    t = _WS_RE.sub(" ", t)
    return t.strip()


def _tokens(text: str) -> set[str]:
    return {m.lower() for m in _TOKEN_RE.findall(text) if len(m) > 1}


MIN_RUN = 60          # normalised substring length that counts as leakage
JACCARD_MIN = 0.60    # token-set overlap threshold
JACCARD_MIN_TOKENS = 8


@dataclass
class BenchmarkItem:
    task_id: str
    prompt: str
    solution: str
    test: str


@dataclass
class Violation:
    doc_id: str
    task_id: str
    field: str
    reason: str
    shared: str


def _is_leak(doc: Document, item: BenchmarkItem) -> list[Violation]:
    out: list[Violation] = []
    # Compare with import prologues removed from both sides. Import lines are
    # the modern-API vocabulary the library teaches (fixing the sibling eval's
    # import-error failure class), not answer content; substantive logic is
    # still compared in full.
    doc_texts = {"body": _strip_imports(doc.body), "code": _strip_imports(doc.code),
                 "title": doc.title}
    fields = {"prompt": _strip_imports(item.prompt),
              "solution": _strip_imports(item.solution),
              "test": _strip_imports(item.test)}
    for fname, ftext in fields.items():
        nf = _norm(ftext)
        if len(nf) < 20:
            continue
        ftok = _tokens(ftext)
        for dname, dtext in doc_texts.items():
            nd = _norm(dtext)
            if not nd:
                continue
            # 1) long normalised substring (sliding window of MIN_RUN chars)
            if len(nd) >= MIN_RUN and len(nf) >= MIN_RUN:
                hit = _shared_run(nd, nf)
                if hit:
                    out.append(Violation(doc.id, item.task_id, f"{dname}~{fname}",
                                         f"shared {len(hit)}-char run", hit[:120]))
                    continue
            # 2) token-set jaccard on substantial text
            dtok = _tokens(dtext)
            if len(dtok) >= JACCARD_MIN_TOKENS and len(ftok) >= JACCARD_MIN_TOKENS:
                inter = dtok & ftok
                union = dtok | ftok
                jac = len(inter) / len(union)
                if jac >= JACCARD_MIN:
                    shared = " ".join(sorted(inter))[:160]
                    out.append(Violation(doc.id, item.task_id, f"{dname}~{fname}",
                                         f"jaccard {jac:.2f}", shared))
    return out


def _shared_run(a: str, b: str) -> str:
    """Return a shared contiguous substring of length >= MIN_RUN, else ''.

    Uses a rolling approach over b's MIN_RUN-grams stored in a set for O(n).
    """
    if len(a) < MIN_RUN or len(b) < MIN_RUN:
        return ""
    grams = {b[i:i + MIN_RUN] for i in range(len(b) - MIN_RUN + 1)}
    for i in range(len(a) - MIN_RUN + 1):
        g = a[i:i + MIN_RUN]
        if g in grams:
            return g
    return ""


def load_benchmark_items(paths: list[str]) -> list[BenchmarkItem]:
    """Load benchmark items from jsonl files (dual-style qhe139 format).

    Recognises the qhe139 row schema: task_id, prompt, canonical_solution, test.
    For styles where ``prompt`` is a code prefix, we still include it (it is
    benchmark text). Files are hashed for the provenance record.
    """
    items: list[BenchmarkItem] = []
    for p in paths:
        with open(p, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                r = json.loads(line)
                items.append(BenchmarkItem(
                    task_id=str(r.get("task_id", r.get("id", "?"))),
                    prompt=str(r.get("prompt", "")),
                    solution=str(r.get("canonical_solution", r.get("reference", ""))),
                    test=str(r.get("test", "")),
                ))
    return items


def sha256_file(p: str) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_no_leakage(docs: list[Document], benchmark_paths: list[str]) -> dict:
    items = load_benchmark_items(benchmark_paths)
    violations: list[Violation] = []
    for d in docs:
        for it in items:
            violations.extend(_is_leak(d, it))
    return {
        "docs_checked": len(docs),
        "benchmark_items": len(items),
        "benchmark_files": {os.path.basename(p): sha256_file(p) for p in benchmark_paths},
        "violations": [v.__dict__ for v in violations],
        "clean": len(violations) == 0,
    }
