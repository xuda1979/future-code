"""Zero-dependency lexical retriever (BM25 over a code/identifier-friendly
tokenizer). No embeddings, no network, no model downloads — installs with the
standard library only. This keeps the library separable, portable and easy to
maintain, and matches the observation from the sibling eval work that lexical
retrieval is the right first lever for API-recall style queries.

``Retriever`` is intentionally swappable: any object with
``search(query, k) -> list[Hit]`` can back the CLI/server. To add dense
retrieval later, implement the same method and register it in
``qrag.registry``.
"""
from __future__ import annotations

import math
import re
from collections import Counter
from dataclasses import dataclass

from .schema import Document

# Tokenizer keeps snake_case identifiers whole AND splits them for matching.
# e.g. "assign_parameters" -> ["assign_parameters", "assign", "parameters"].
_WORD_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*|[0-9]+(?:\.[0-9]+)?")
_CAMEL_RE = re.compile(r"[A-Z]?[a-z]+|[A-Z]+(?![a-z])|[0-9]+")


def tokenize(text: str) -> list[str]:
    out: list[str] = []
    for m in _WORD_RE.findall(text):
        low = m.lower()
        out.append(low)
        if "_" in m:
            out.extend(part.lower() for part in m.split("_") if part)
        else:
            camel = _CAMEL_RE.findall(m)
            if len(camel) > 1:
                out.extend(part.lower() for part in camel)
    return out


@dataclass
class Hit:
    doc: Document
    score: float

    def to_dict(self) -> dict:
        return {"id": self.doc.id, "title": self.doc.title, "kind": self.doc.kind,
                "score": round(self.score, 4), "doc": self.doc.to_dict()}


class Retriever:
    """Okapi BM25 (k1=1.5, b=0.75) with a substring bonus for exact API hits."""

    def __init__(self, docs: list[Document], k1: float = 1.5, b: float = 0.75):
        if not docs:
            raise ValueError("Retriever needs at least one document")
        self.docs = docs
        self.k1 = k1
        self.b = b
        self._tokens: list[Counter] = []
        self._lens: list[int] = []
        df: Counter = Counter()
        for d in docs:
            toks = tokenize(d.searchable())
            c = Counter(toks)
            self._tokens.append(c)
            self._lens.append(len(toks))
            df.update(c.keys())
        self._n = len(docs)
        self._avgdl = sum(self._lens) / self._n
        # idf with +0.5 smoothing, floored at a small positive value.
        self._idf = {
            t: max(0.05, math.log(1 + (self._n - f + 0.5) / (f + 0.5)))
            for t, f in df.items()
        }
        # Precompute lowercased api/id/title text for the exact-substring bonus.
        self._exact_text = [
            " ".join([d.id, d.title, " ".join(d.api)]).lower() for d in docs
        ]

    def _score(self, q_tokens: list[str], i: int) -> float:
        tf = self._tokens[i]
        dl = self._lens[i]
        s = 0.0
        for t in q_tokens:
            f = tf.get(t)
            if not f:
                continue
            idf = self._idf.get(t, 0.0)
            denom = f + self.k1 * (1 - self.b + self.b * dl / self._avgdl)
            s += idf * (f * (self.k1 + 1)) / denom
        return s

    def search(self, query: str, k: int = 5) -> list[Hit]:
        q_tokens = tokenize(query)
        if not q_tokens:
            return []
        # De-dupe query terms (BM25 already accounts for tf; repeats add noise).
        seen = set()
        uniq = [t for t in q_tokens if not (t in seen or seen.add(t))]
        qlow = query.lower()
        scored: list[Hit] = []
        for i, d in enumerate(self.docs):
            s = self._score(uniq, i)
            if s <= 0:
                continue
            # Exact API-symbol bonus: if a query identifier appears verbatim in
            # the doc's api/id/title, nudge it up (identifier recall matters
            # most for the API-drift failure class).
            for qt in uniq:
                if len(qt) >= 3 and qt in self._exact_text[i]:
                    s += 1.5
            scored.append(Hit(d, s))
        scored.sort(key=lambda h: h.score, reverse=True)
        return scored[:k]
