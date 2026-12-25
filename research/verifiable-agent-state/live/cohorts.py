"""Online minimum over independently checkpointed arrival batches.

Run from the research directory with "python3 -m live.test_cohorts".
Every batch has an immutable ordered catalog. Ranks are globally unique
labels in a dense priority order. The trusted host supplies cumulative
withdrawals (use a fresh atom for every new version) and complete reads.
A batch can be born between queries. Its initial audited checkpoint is free.
All choices use checkpoints only, with no permission to run the selected row.
"""
from dataclasses import dataclass
from math import inf
from typing import Callable, Iterable, Mapping

from state import Row, audit, build_proofs, check, decode, first


def _events(atoms):
    f = frozenset(atoms)
    if any(type(x) is not int for x in f):
        raise ValueError("invalid withdrawal")
    return f


@dataclass(frozen=True)
class Snapshot:
    core: tuple[Row, ...]
    anchor: frozenset[int]
    k: int
    d: int

    @classmethod
    def capture(cls, rows: Iterable[Row], failed, k: int, d: int):
        """For use by a host on batch arrival or paid reload."""
        f = _events(failed)
        survivors = tuple(r for r in rows if r.support.isdisjoint(f))
        core = audit(survivors, k, d, build_proofs(survivors, k, d))
        return cls(core, f, k, d)

    def delta(self, failed):
        f = _events(failed)
        if not self.anchor <= f:
            raise ValueError("withdrawal reversal requires a new epoch")
        return f - self.anchor


def frontier(view: Snapshot, failed):
    """Smallest rank just after which an invisible live row can win.

    Return +infinity for a certain local answer. Each tested prefix is
    itself a canonical core of a truncated catalog. Prefix ambiguity is
    monotone before the visible winner: extra rows can only hinder hits.
    """
    delta = view.delta(failed)
    c = view.core
    winner = first(c, delta)
    high = len(c) if winner is None else c.index(winner)
    low = 0  # empty prefix is always certain

    def certain(length):
        prefix = c[:length]
        cert = decode(prefix, delta, view.k, view.d)
        if not check(prefix, delta, view.k, view.d, cert):
            raise ValueError("invalid prefix proof")
        return cert["exact"]

    if not high or certain(high):
        return inf
    while low + 1 < high:
        mid = (low + high) // 2
        if certain(mid):
            low = mid
        else:
            high = mid
    return c[high - 1].rank


@dataclass(frozen=True)
class Answer:
    winner: Row | None  # None is a certified empty result
    reads: tuple[str, ...]
    snapshots: dict[str, Snapshot]


def select(views: Mapping[str, Snapshot], failed, load: Callable[[str], Iterable[Row]]):
    """Resolve a single query at one consistent cut.

    Supply the returned snapshots to the next query. Add newly arrived
    batches via Snapshot.capture. load(name) is called only on paid reads
    and must return the original frozen batch or all of its live rows.
    """
    f = _events(failed)
    snapshots = dict(views)
    ranks = [r.rank for view in views.values() for r in view.core]
    if len(ranks) != len(set(ranks)):
        raise ValueError("ranks must be distinct across batches")
    candidates = [first(view.core, view.delta(f)) for view in views.values()]
    best = min((r for r in candidates if r is not None), default=None)
    floors = sorted((frontier(view, f), name) for name, view in views.items())
    reads = []
    for floor, name in floors:
        if floor >= (inf if best is None else best.rank):
            break
        old = snapshots[name]
        fresh = Snapshot.capture(load(name), f, old.k, old.d)
        other = {r.rank for key, v in snapshots.items() if key != name for r in v.core}
        if any(r.rank in other for r in fresh.core):
            raise ValueError("ranks must be distinct across batches")
        snapshots[name] = fresh
        reads.append(name)
        current = first(fresh.core, ())
        if current is not None and (best is None or current.rank < best.rank):
            best = current
    return Answer(best, tuple(reads), snapshots)


def offline_cost(earliest: list[int], prices: list[int]) -> int:
    """Offline minimum for one batch from independently known interval bounds.

    Time is relative to the free birth at 0. Entry earliest[t] is the
    earliest anchor that rules out a rival to the actual global minimum at t.
    Prices can change at each step. The online selector never sees this data.
    """
    if (not earliest or len(earliest) != len(prices) or prices[0] != 0 or
            any(type(p) is not int or p < 0 for p in prices) or
            any(type(a) is not int or not 0 <= a <= t for t, a in enumerate(earliest))):
        raise ValueError("invalid interval or costs")
    # state[i] holds the least cost through t with last refresh at i.
    state = {0: 0}
    for t in range(1, len(earliest)):
        state[t] = min(state.values()) + prices[t]
        state = {i: c for i, c in state.items() if i >= earliest[t]}
    return min(state.values())
