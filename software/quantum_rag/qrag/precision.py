"""Precision retrieval harness.

The goal is *precision*, not recall: for a given quantum-coding problem we want
to surface **only relevant** knowledge and never pad the prompt with plausible
but irrelevant docs. Two failure modes this fixes (measured on real SAPO
problem prompts):

1. Generic docs win on generic words. ``format.submission`` scored #1 on
   *every* prompt — quantum or not — because it shares words like "code",
   "python", "print". That is noise, not knowledge.
2. Off-domain prompts still returned a top-5. A JSONL-ETL or plugin-registry
   task must return **nothing**, so the model is never told to "use the modern
   Qiskit API" for a task that has no Qiskit in it.

Design (zero dependency, deterministic, maintainable):

* **Specificity vocabulary.** A term is *specific* if it is an API symbol token
  (``execute``, ``statevector``, ``QFTGate`` …) or a term that occurs in few
  documents (``df <= SPEC_DF``). Terms like "code"/"circuit"/"gate" that occur
  in many docs are *generic* and cannot, on their own, justify a match.
* **Domain gate.** If a query shares **no** specific anchor with the library,
  the problem is out-of-domain -> return ``[]`` (an empty context is a valid,
  honest answer).
* **Anchor match.** A candidate doc must share >= 1 specific anchor with the
  query. This drops docs that matched only on generic words.
* **Relative band.** Among the survivors keep only hits whose score is within
  ``BAND`` x the top score, so a single strong doc is not padded by weak ones.
* **Format docs are not topical.** ``kind == "format"`` documents describe the
  output contract, not a topic; they are excluded from topical retrieval so a
  submission note never masquerades as a relevant technical answer.
"""
from __future__ import annotations

from collections import Counter

from .retriever import Retriever, Hit, tokenize
from .schema import Document

# A term present in more than this many docs is too generic to justify a match
# on its own (e.g. "circuit" is in 43/64 docs). Tuned against the 65-doc library;
# re-tune (or scale with corpus size) if the corpus grows a lot.
SPEC_DF = 10
# Keep hits scoring at least this fraction of the top hit. Tuned on the gold
# set: 0.55 prunes marginal cross-class noise (a weak 0.45-ratio doc) without
# losing any relevant hit vs 0.45 — see scripts/eval_precision.py.
BAND = 0.55
# Words that carry no topical signal even if rare. Kept small and explicit.
STOPWORDS = frozenset("""
a an the and or of to in for with that this must should will be is are as on by
from its it not no only provide complete executable runnable program code python
single file line output print assert self test tests example run use using write
implement build create make design return function given following each any all
""".split())


def _doc_signature(d: Document) -> set[str]:
    """Distinctive tokens a doc is *about*: its API symbols and tags.

    Titles are intentionally excluded — prose words like "obtain"/"build" in a
    title would otherwise become anchors and match unrelated queries. Only
    machine-meaningful identifiers (API symbols) and curated tags count.
    """
    s: set[str] = set()
    for a in d.api:
        s.update(tokenize(a))
    for t in d.tags:
        s.update(tokenize(t))
    return s


class PrecisionIndex:
    """Wraps a BM25 :class:`Retriever` with anchor-gated, band-filtered search."""

    def __init__(self, docs: list[Document], retrievable: list[Document] | None = None,
                 spec_df: int = SPEC_DF, band: float = BAND):
        self.docs = docs
        # Topical corpus: exclude format-contract docs from retrieval.
        self.retrievable = retrievable if retrievable is not None else docs
        self.base = Retriever(self.retrievable)
        self.spec_df = spec_df
        self.band = band

        sigs = [_doc_signature(d) for d in self.retrievable]
        self._sig = sigs
        df: Counter = Counter()
        for s in sigs:
            df.update(s)
        # Specific vocabulary: a term is distinctive only if it is RARE across
        # the corpus (df <= spec_df). This deliberately excludes ubiquitous API
        # words like "circuit" (df ~43/64) that would otherwise qualify any doc.
        self.specific = {
            t for t in df
            if len(t) >= 2 and df[t] <= spec_df
        } - STOPWORDS
        # Keep ids stable for the band filter.
        self._doc_by_id = {id(d): i for i, d in enumerate(self.retrievable)}

    # -- internals --
    def anchors(self, query: str) -> set[str]:
        """Specific query terms that could justify a match (empty => off-domain)."""
        return {t for t in tokenize(query) if t in self.specific}

    def _search(self, query: str, k: int) -> list[Hit]:
        anchors = self.anchors(query)
        if not anchors:
            return []
        # Over-fetch so the post-filters have room to prune.
        wide = self.base.search(query, k=max(k * 4, 24))
        kept: list[Hit] = []
        for h in wide:
            i = self._doc_by_id[id(h.doc)]
            if not (self._sig[i] & anchors):
                continue  # matched only on generic words
            kept.append(h)
        if not kept:
            return []
        top = kept[0].score
        kept = [h for h in kept if h.score >= top * self.band]
        return kept[:k]

    # -- public --
    def search(self, query: str, k: int = 5) -> list[Hit]:
        return self._search(query, k)

    def search_raw(self, query: str, k: int = 5) -> list[Hit]:
        """Unfiltered BM25 (kept for diagnostics / coverage tooling)."""
        return self.base.search(query, k=k)

    def stats(self) -> dict:
        return {
            "docs": len(self.docs),
            "retrievable": len(self.retrievable),
            "specific_terms": len(self.specific),
            "spec_df": self.spec_df,
            "band": self.band,
        }
