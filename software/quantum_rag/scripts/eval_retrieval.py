#!/usr/bin/env python3
"""Retrieval quality eval on the golden query set.

Computes, for k in {1,3,5}:
  - recall@k: fraction of queries with >=1 relevant doc in top-k
  - hit@1 (precision of the very first result)
  - MRR: mean reciprocal rank of the first relevant doc

This is an independent quality signal for the *library itself*, separate from
any downstream model benchmark. It measures **ranking quality over the full
corpus** (raw BM25, ``precision=False``) — "can a relevant doc be retrieved at
all". The distinct question of *augmentation precision* (return only relevant
docs, and nothing for off-domain problems) is measured separately by
``scripts/eval_precision.py``. Run: python3 scripts/eval_retrieval.py
"""
from __future__ import annotations

import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from qrag import get_library  # noqa: E402


def main() -> int:
    lib = get_library()
    golden = json.load(open(os.path.join(ROOT, "tests", "golden_queries.json")))
    queries = golden["queries"]
    ks = [1, 3, 5]
    recall = {k: 0 for k in ks}
    hit1 = 0
    rr_sum = 0.0
    misses = []
    for item in queries:
        q, relevant = item["q"], set(item["relevant"])
        ranked = [h.doc.id for h in lib.search(q, k=max(ks), precision=False)]
        for k in ks:
            if relevant & set(ranked[:k]):
                recall[k] += 1
        if ranked and ranked[0] in relevant:
            hit1 += 1
        rr = 0.0
        for rank, did in enumerate(ranked, 1):
            if did in relevant:
                rr = 1.0 / rank
                break
        rr_sum += rr
        if rr == 0.0:
            misses.append((q, ranked[:3], relevant))
    n = len(queries)
    out = {
        "queries": n,
        "docs": lib.stats()["docs"],
        "recall@k": {k: round(recall[k] / n, 3) for k in ks},
        "hit@1": round(hit1 / n, 3),
        "mrr": round(rr_sum / n, 3),
    }
    print(json.dumps(out, indent=2))
    if misses:
        print("\nMISSES (no relevant doc retrieved anywhere in top-5):")
        for q, top, rel in misses:
            print(f"  q={q!r}\n    top3={top}\n    expected={sorted(rel)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
