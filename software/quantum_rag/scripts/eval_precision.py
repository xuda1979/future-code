"""Honest precision evaluation against a hand-labeled gold set.

Unlike ``probe_failures.py`` (which checks the correct failure *class* is
retrievable), this measures the steering requirement directly: for a real
problem prompt, the context must contain **only relevant** documents — no noise
traps — and must be **empty** for off-domain problems.

Scoring per case:
  * on-domain  -> precision = relevant_returned / returned  (no irrelevant_must_not)
                  hit       = >=1 relevant doc returned
                  recall    = relevant_returned / |relevant|
  * off-domain -> pass iff context is empty (no docs returned)

Aggregate: micro precision, recall, hit-rate (on-domain), off-domain clean rate,
and a count of "noise trap" violations (any irrelevant_must_not doc returned).

Usage: python3 scripts/eval_precision.py [gold.json] [--k 5]
"""
from __future__ import annotations

import argparse
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from qrag.library import get_library  # noqa: E402

GOLD = os.path.join(ROOT, "tests", "gold_precision.json")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("gold", nargs="?", default=GOLD)
    ap.add_argument("--k", type=int, default=5)
    args = ap.parse_args(argv)

    gold = json.load(open(args.gold))["cases"]
    lib = get_library()

    tp = ret = rel_total = 0
    on = on_hit = 0
    off = off_clean = 0
    trap_violations = []
    rows = []
    for c in gold:
        ids = [h.doc.id for h in lib.search(c["query"], k=args.k)]
        if not c["on_domain"]:
            off += 1
            clean = len(ids) == 0
            off_clean += int(clean)
            traps = [i for i in ids if i in c["irrelevant_must_not"]]
            if traps:
                trap_violations.append((c["id"], "offmsg", traps))
            rows.append((c["id"], "off", 0, 0, ids, "CLEAN" if clean else "LEAK"))
            continue
        on += 1
        rel = set(c["relevant"])
        got_rel = [i for i in ids if i in rel]
        traps = [i for i in ids if i in rel or i not in c["irrelevant_must_not"]]
        # noise traps = explicitly forbidden docs that appeared
        bad = [i for i in ids if i in c["irrelevant_must_not"]]
        if bad:
            trap_violations.append((c["id"], "on", bad))
        ret += len(ids)
        tp += len(got_rel)
        rel_total += len(rel)
        on_hit += int(len(got_rel) > 0)
        prec = len(got_rel) / len(ids) if ids else 0.0
        rows.append((c["id"], "on", prec, len(got_rel), ids,
                     "ok" if ids and not bad else ("EMPTY" if not ids else "NOISE")))

    micro_prec = tp / max(1, ret)
    micro_rec = tp / max(1, rel_total)
    hit_rate = on_hit / max(1, on)
    off_rate = off_clean / max(1, off)

    print(f"[precision] gold={os.path.basename(args.gold)} k={args.k}")
    for cid, kind, prec, nrel, ids, verdict in rows:
        print(f"  {cid:26s} [{kind}] {verdict:5s} prec={prec:.2f} rel={nrel} -> {ids}")
    print()
    print(f"  on-domain   : {on}  hit-rate={hit_rate:.3f}  "
          f"micro-precision={micro_prec:.3f}  micro-recall={micro_rec:.3f}")
    print(f"  off-domain  : {off}  clean(empty)={off_rate:.3f}")
    print(f"  noise traps : {len(trap_violations)} "
          + (f"{trap_violations}" if trap_violations else "none"))

    ok = (hit_rate >= 0.95 and micro_prec >= 0.80 and off_rate == 1.0
          and not trap_violations)
    print(f"  RESULT: {'PASS' if ok else 'FAIL'}")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
