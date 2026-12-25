"""Audit the identity of a surviving proof using Chae et al.'s symbolic generator.

Pass --generator /path/to/memory-repair/src/generator.py at the pinned revision.
Only the programs, original claims and error sets are used. No LLM, time schedule
or corrective replacement is simulated. This is not the original accuracy task.
"""
import argparse
import hashlib
import json
from collections import Counter
from functools import lru_cache
from pathlib import Path
from types import ModuleType

from state import Row, check, cheap, compact, decode, first

REV = "35d1dfc729bd62b3902029534ddfda2adfd6a4b9"
URL = f"https://github.com/jw-chae/memory-repair/blob/{REV}/src/generator.py"
SHA256 = "f0943a3b015d08388812149abfdc24537e6266772b0c92dd9793dabdd7a8e6c3"
N = 1000


def load_generator(path):
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != SHA256:
        raise ValueError("Generator mismatch. Fetch unmodified source at " + URL)
    module = ModuleType("chae_generator")
    exec(compile(data, str(path), "exec"), vars(module))
    return module


@lru_cache(None)
def minimal_proofs(g, op, left, right, current):
    """A root set forces the answer iff it hits every opposite-output flip set."""
    def evaluate(mask):
        bits = [bool(mask & (1 << i)) for i in range(8)]
        return g.eval_l2(op, g.eval_l1(left, bits[:4]), g.eval_l1(right, bits[4:]))

    answer = evaluate(current)
    flips = [x ^ current for x in range(256) if evaluate(x) != answer]
    minimal = []
    for mask in range(256):  # Strict subsets always have a smaller mask.
        if any(mask & m == m for m in minimal):
            continue
        if all(mask & f for f in flips):
            minimal.append(mask)
    return tuple(minimal)


def cases(g):
    for seed in range(N):
        episode = g.generate_base(seed)
        nodes = {n["node_id"]: n for n in episode["l1"]}
        for kind, bad in episode["error_sets"].items():
            claims = {r["root_id"]: g.claimed_value(r, r["root_id"] in bad)
                      for r in episode["roots"]}
            for program in episode["l2"]:
                a, b = (nodes[k] for k in program["parents"])
                literals = a["literals"] + b["literals"]
                names = [item["root_id"] for item in literals]
                assert len(set(names)) == len(names) == 8
                current = sum(1 << i for i, lit in enumerate(literals)
                              if claims[lit["root_id"]] == lit["trigger_value"])
                masks = minimal_proofs(g, program["op"], a["form"], b["form"], current)
                supports = [tuple(sorted(int(x[1:]) for i, x in enumerate(names)
                                         if m & (1 << i))) for m in masks]
                ordered = sorted(supports, key=lambda s: (len(s), s))
                rows = [Row(2 * i, frozenset(s)) for i, s in enumerate(ordered, 1)]
                failed = frozenset(int(x[1:]) for x in names if x in bad)
                yield kind, rows, failed


def measure(rows, failed, k):
    d = max(len(r.support) for r in rows)
    core = compact(rows, k)
    full, candidate = first(rows, failed), first(core, failed)
    cert = decode(core, failed, k, d)
    assert check(core, failed, k, d, cert)
    exact = cert["exact"]
    simple = cheap(core, failed, k)
    assert (len(failed) <= k) <= simple <= exact <= (full == candidate)
    return Counter(programs=1, rows=len(rows), retained=len(core), budget=len(failed) <= k,
                   cheap=simple, exact=exact, blind_errors=full != candidate,
                   wrong_nonnull=candidate is not None and full != candidate,
                   full_nonnull=full is not None, core_nonnull=candidate is not None,
                   certified_nonnull=exact and candidate is not None)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--generator", required=True, type=Path)
    args = parser.parse_args()
    totals = {kind: {k: Counter() for k in range(1, 5)} for kind in ("low", "high", "all")}
    for kind, rows, failed in cases(load_generator(args.generator)):
        for k in totals[kind]:
            result = measure(rows, failed, k)
            totals[kind][k].update(result)
            totals["all"][k].update(result)
    report = dict(generator=URL, sha256=SHA256, seeds=[0, N - 1], counts=totals)
    print(json.dumps(report, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
