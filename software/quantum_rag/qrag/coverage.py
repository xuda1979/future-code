"""API coverage report: does the knowledge library teach the API surface the
benchmarks actually require?

This turns the sibling repos' *failure analysis* into a measurable target. The
gpt2 eval concluded the dominant hard-instruction failure is Qiskit legacy-API
drift; the modern symbols the benchmarks need are enumerated in
``data/benchmark_api.txt`` (curated from the modern-v1 canonical solutions and
the observed drift signatures). We check each is referenced by at least one
knowledge doc (via ``Document.api`` or lexical presence).
"""
from __future__ import annotations

import os
from .schema import Document


DEFAULT_API_FILE = os.path.join(os.path.dirname(__file__), "data", "benchmark_api.txt")


def load_required_api(path: str | None = None) -> list[str]:
    path = path or DEFAULT_API_FILE
    syms: list[str] = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#"):
                syms.append(line)
    return syms


def coverage_report(docs: list[Document], required: list[str]) -> dict:
    """Map each required API symbol to the doc ids that teach it."""
    taught: dict[str, list[str]] = {}
    # Build a per-doc haystack lowercased (api list + body + code).
    hay = [(d.id, (d.searchable() + " " + " ".join(d.api)).lower()) for d in docs]
    for sym in required:
        s = sym.lower()
        hits = [did for did, text in hay if s in text]
        taught[sym] = hits
    missing = [s for s, h in taught.items() if not h]
    return {
        "required": len(required),
        "covered": len(required) - len(missing),
        "missing": missing,
        "by_symbol": taught,
        "rate": (len(required) - len(missing)) / len(required) if required else 1.0,
    }
