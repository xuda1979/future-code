"""High-level facade: load knowledge, expose search/context, coverage, guard.

This is the single object projects integrate against. It is separable (no
imports from any sibling repo, stdlib only), easy to use (``Library.load()``
then ``.context(query)``), and easy to maintain (knowledge is plain files on
disk; regenerate the index by constructing a new Library).
"""
from __future__ import annotations

import os
from functools import lru_cache

from .schema import load_knowledge, Document
from .retriever import Retriever, Hit
from .precision import PrecisionIndex
from .render import render_context, render_json
from .coverage import coverage_report, load_required_api
from .guard import verify_no_leakage

PKG_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_KNOWLEDGE_DIR = os.path.join(PKG_ROOT, "knowledge")


class Library:
    def __init__(self, docs: list[Document]):
        self.docs = docs
        self.retriever = Retriever(docs)  # unfiltered BM25 (diagnostics/coverage)
        # Topical precision index: excludes format-contract docs and drops
        # generic-only matches, so augmentation carries only relevant knowledge.
        retrievable = [d for d in docs if d.kind != "format"]
        self.precision = PrecisionIndex(docs, retrievable=retrievable)

    @classmethod
    def load(cls, knowledge_paths: list[str] | None = None) -> "Library":
        paths = knowledge_paths or [DEFAULT_KNOWLEDGE_DIR]
        return cls(load_knowledge(paths))

    # --- retrieval ---
    def search(self, query: str, k: int = 5, precision: bool = True) -> list[Hit]:
        """Precision-filtered hits (default). Pass ``precision=False`` for raw BM25."""
        if precision:
            return self.precision.search(query, k=k)
        return self.retriever.search(query, k=k)

    def search_raw(self, query: str, k: int = 5) -> list[Hit]:
        return self.retriever.search(query, k=k)

    def context(self, query: str, k: int = 5, max_chars: int = 4000,
                precision: bool = True) -> str:
        return render_context(self.search(query, k=k, precision=precision),
                              max_chars=max_chars)

    def context_json(self, query: str, k: int = 5, precision: bool = True) -> list[dict]:
        return render_json(self.search(query, k=k, precision=precision))

    # --- quality ---
    def coverage(self, api_file: str | None = None) -> dict:
        return coverage_report(self.docs, load_required_api(api_file))

    def leakcheck(self, benchmark_paths: list[str]) -> dict:
        return verify_no_leakage(self.docs, benchmark_paths)

    def stats(self) -> dict:
        from collections import Counter
        kinds = Counter(d.kind for d in self.docs)
        return {"docs": len(self.docs), "by_kind": dict(kinds),
                "api_symbols": sum(len(d.api) for d in self.docs)}


@lru_cache(maxsize=4)
def _cached_library(paths_key: tuple[str, ...] | None) -> Library:
    return Library.load(list(paths_key) if paths_key else None)


def get_library(knowledge_paths: list[str] | None = None) -> Library:
    """Process-cached accessor for server/CLI reuse."""
    key = tuple(sorted(knowledge_paths)) if knowledge_paths else None
    return _cached_library(key)
