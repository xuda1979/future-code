"""Dynamic review queries over the 100 first-parent changes in gitpaths.json.

Run: python3 -m live.git_batches > live/git_batches.json

Every B commits a host releases a catalog of the 1–3 path changes in the
preceding nonoverlapping block. One query follows each commit from the first
release through the last. Every change, even a wide one, retires each path's
old version before additions and the query. Each new version has a fresh ID.
A review row names the paths touched by its source change. In the primary
projection, the requested files are pinned at release, as in gitpaths.py.
The commit variant pins at the source change and can expire before release.
A row stays eligible only while every pin is current. The review target
minimizes width, then favors recency (sensitivity: age). No review is actually
performed. These are overlapping projections of one real repository history.

The selector receives only separate audited cores, opaque priorities, d, k
and host withdrawals. The history, batch sizes, priority rule and path map
are for making the workload and checking answers, not decoder side channels.
One read returns the entire immutable batch. A release already provides that
batch, so the scan comparator does not pay for it again at its birth query.
'rows' counts original rows supplied, including expired ones. All methods
add the same initial input (birth_rows), reported separately. We do not count
CPU, compact state access, or queries for the cumulative withdrawal set.
"""
from collections import Counter, defaultdict
from functools import lru_cache
from hashlib import sha256
from itertools import combinations, count as identifiers
import json
from math import inf

from gitpaths import BASE, D, TRACE, checked_changes
from live.cohorts import Snapshot, frontier, offline_cost, select
from state import Row

PIN = "6695a552a6f9a703dd8f7a2793385c8697a0b72a35c5e4e88384a19e304a3ee5"


def subsets(atoms, k):
    for size in range(min(len(atoms), k) + 1):
        yield from map(frozenset, combinations(sorted(atoms), size))


@lru_cache(maxsize=2048)
def safe(prefix, alive, k):
    """Independent exhaustive test for a potential hidden rival before truth.

    The prefix contains the supports of retained rows strictly ahead of the
    true minimum. They are all dead now. An unobserved live row could occur
    just after that prefix iff some live support of width <= D hits every
    size-<=k experiment killing the prefix. Atoms external to its union never
    help kill a prefix row, and need not be included in a hypothetical support.
    This check never calls the frontier implementation or its transversal code.
    """
    universe = frozenset().union(*prefix)
    hits = []
    for experiment in subsets(universe, k):
        if all(experiment & edge for edge in prefix):
            if not experiment & alive:
                return True
            hits.append(experiment)
    return all(any(not (s & t) for t in hits) for s in subsets(alive, D))


def enough(core, failed, k, rank):
    prefix = tuple(r.support for r in core if r.rank < rank)
    assert all(s & failed for s in prefix)
    return safe(prefix, frozenset().union(*prefix) - failed, k)


def visible(views, failed):
    return min((r for view in views.values() for r in view.core
                if r.support.isdisjoint(failed)), default=None)


def policy(views, failed, catalogs, k, truth, eager):
    bound = visible(views, failed) if eager else None
    cutoff = inf if bound is None else bound.rank
    # One fixed cutoff for the entire pass. Local-only independently certifies
    # each batch. Eager reloads all that could beat the initial visible winner.
    reads = [b for b, view in views.items() if frontier(view, failed) < cutoff]
    for b in reads:
        views[b] = Snapshot.capture(catalogs[b], failed, k, D)
    assert visible(views, failed) == truth
    return reads


def trial(changes, period, pin, tie, k):
    n = len(changes)
    assert n % period == 0
    catalogs, online, local, eager = {}, {}, {}, {}
    versions, last_touch, failed, pending = {}, {}, set(), []
    atoms_by_birth = identifiers()
    cores, earliest = defaultdict(list), defaultdict(list)
    reference, winners = [], set()
    counts = Counter(queries=0, empty=0, birth_batches=0, birth_rows=0, birth_live=0,
                     birth_kept=0, offline_reads=0, offline_rows=0, anchor_checks=0)
    paid = Counter()

    def count(label, ids):
        counts[label + "_reads"] += len(ids)
        counts[label + "_rows"] += sum(len(catalogs[b]) for b in ids)

    def support(paths):
        return frozenset(versions[path] for path in paths)

    @lru_cache(maxsize=2048)
    def captured_core(name, disabled):
        return Snapshot.capture(catalogs[name], disabled, k, D).core

    for t, paths in enumerate(changes, start=1):
        # Path versions are independent of rank. A later touch of an identical
        # path cannot revive a revoked version, even after another release.
        for path in sorted(paths):
            if path in versions:
                failed.add(versions[path])
            versions[path] = next(atoms_by_birth)
            last_touch[path] = t
        assert len(set(versions.values())) == len(versions)
        assert not failed.intersection(versions.values())
        if 1 <= len(paths) <= D:
            pending.append((t, paths, support(paths)))
        born = None
        if t % period == 0:
            born = str(t)
            rows = []
            for source, names, old in pending:
                # Even labels reserve gaps. The selector never receives the
                # schedule or the relationship between labels and widths.
                offset = n - source if tie == "newest" else source - 1
                rank = 2 * ((len(names) - 1) * n + offset + 1)
                atoms = support(names) if pin == "release" else old
                rows.append(Row(rank, atoms))
                reference.append((len(names), -source if tie == "newest" else source,
                                  t if pin == "release" else source, names, rank))
            catalogs[born] = tuple(sorted(rows))
            view = Snapshot.capture(catalogs[born], failed, k, D)
            online[born] = local[born] = eager[born] = view
            counts.update(birth_batches=1, birth_rows=len(rows), birth_kept=len(view.core),
                          birth_live=sum(r.support.isdisjoint(failed) for r in rows))
            pending = []
        if not catalogs:
            continue

        truth = min((r for rows in catalogs.values() for r in rows if not r.support & failed),
                    default=None)
        rank = inf if truth is None else truth.rank
        # Second oracle uses chronological last touches instead of version IDs.
        best = min((row for row in reference
                    if all(last_touch[p] <= row[2] for p in row[3])), default=None)
        assert rank == (inf if best is None else best[4])
        if truth is not None:
            winners.add(rank)
        counts.update(queries=1, empty=int(truth is None))
        count("scan", [b for b in catalogs if b != born])

        # Check every possible last refresh time, including proactive loads.
        # The free birth of each batch is its first admissible anchor.
        for b, rows in catalogs.items():
            disabled = frozenset().union(*(r.support for r in rows)) & failed
            cores[b].append(captured_core(b, disabled))
            valid = [i for i, c in enumerate(cores[b]) if enough(c, failed, k, rank)]
            assert valid and valid == list(range(valid[0], len(cores[b])))
            earliest[b].append(valid[0])
            counts["anchor_checks"] += len(cores[b])

        mandatory = {b for b, v in online.items() if not enough(v.core, failed, k, rank)}
        observed = []

        def load(b, log=observed):
            log.append(b)
            return catalogs[b]

        answer = select(online, failed, load)
        assert answer.winner == truth and answer.reads == tuple(observed)
        assert set(observed) == mandatory and len(observed) == len(mandatory)
        online = answer.snapshots
        paid.update(observed)
        count("online", observed)
        count("local", policy(local, failed, catalogs, k, truth, False))
        count("eager", policy(eager, failed, catalogs, k, truth, True))

    for b, limits in earliest.items():
        optimum = offline_cost(limits, [0] + [1] * (len(limits) - 1))
        assert paid[b] == optimum
        counts.update(offline_reads=optimum, offline_rows=optimum * len(catalogs[b]))
    assert counts["queries"] == n - period + 1
    counts["distinct_winners"] = len(winners)
    return dict(sorted(counts.items()))


def main():
    raw = TRACE.read_bytes()
    assert sha256(raw).hexdigest() == PIN
    changes = checked_changes(json.loads(raw))
    results = {}
    for pin in ("release", "commit"):
        for tie in ("newest", "oldest"):
            results[f"{pin}/{tie}"] = {
                p: {k: trial(changes, p, pin, tie, k) for k in range(4)}
                for p in (5, 10, 20)}
    widths = Counter(len(paths) for paths in changes if 1 <= len(paths) <= D)
    totals = {}
    for scenario, periods in results.items():
        sums = Counter()
        for budgets in periods.values():
            for trial_counts in budgets.values():
                sums.update(trial_counts)
        # The same winners may appear at multiple settings.
        sums.pop("distinct_winners")
        totals[scenario] = dict(sorted(sums.items()))
    print(json.dumps({"base": BASE, "gitpaths_sha256": PIN, "eligible_by_width": dict(sorted(widths.items())),
                      "primary": "release/newest", "totals": totals, "results": results}, indent=2))


if __name__ == "__main__":
    main()
