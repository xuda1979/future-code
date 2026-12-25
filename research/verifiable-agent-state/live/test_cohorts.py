"""Tiny online vs exhaustive offline study. No network, no model, no I/O in tests.

From the research directory:
    python3 -m unittest -v live.test_cohorts
    python3 -m live.test_cohorts > live/cohort_results.json
"""
import json
import unittest
from collections import Counter
from functools import lru_cache
from itertools import combinations, permutations
from math import inf

from state import Row, first
from live.cohorts import Snapshot, frontier, offline_cost, select


def rows(*entries):
    return tuple(Row(rank, frozenset(names)) for rank, names in entries)


# Interleaved diagnosis priorities in three independently arriving batches.
# Atoms 0..4 fail in every possible order. Atoms 5 and 6 stay live on this
# workload, but are still allowed in hypothetical probes at capture.
CATALOGS = {
    "A": rows((4,[0,2]), (8,[0,1]), (18,[1,2]), (22,[3,4]), (36,[5])),
    "B": rows((6,[3]), (12,[0,4]), (16,[1,3]), (26,[2,4]), (30,[6])),
    "C": rows((2,[1,4]), (10,[0,2]), (14,[3,4]), (20,[2]), (32,[5,6])),
}
BIRTH = {"A": 0, "B": 1, "C": 2}
PRICE = {"A": 2, "B": 5, "C": 11}
WEIGHT = (1, 7, 1, 10, 3, 9)
U = frozenset(range(7))
K, D = 1, 2


def subsets(atoms, limit):
    for n in range(limit + 1):
        for s in combinations(sorted(atoms), n):
            yield frozenset(s)


@lru_cache(None)
def brute_core(records, anchor):
    """Direct winners over every allowable mask, no transversal search."""
    winners = {first(records, anchor | t) for t in subsets(U - anchor, K)}
    return tuple(r for r in records if r in winners)


@lru_cache(None)
def brute_frontier(core, anchor, failed):
    """Try each possible hidden live support at each gap by recompressing."""
    prev = -2
    for pos in range(len(core) + 1):
        for support in subsets(U - failed, D):
            extra = Row(prev + 1, support)  # all stored priority labels are even
            other = core[:pos] + (extra,) + core[pos:]
            if first(other, failed) == extra and brute_core(other, anchor) == core:
                return prev
        if pos < len(core):
            prev = core[pos].rank
    return inf


def trace(order):
    events = [frozenset(order[:t]) for t in range(len(order)+1)]
    blocks = {t: tuple(b for b in BIRTH if BIRTH[b] <= t) for t in range(len(events))}
    snapshots = {(b,t): Snapshot.capture(CATALOGS[b], f, K, D)
                 for t,f in enumerate(events) for b in blocks[t]}
    lower = {}
    true_ranks = []
    totals = Counter()
    actual = Counter()
    online = {}
    eager = {}
    local = {}
    left = {b: [] for b in BIRTH}

    for t, f in enumerate(events):
        true = min((r for b in blocks[t] for r in CATALOGS[b] if not r.support & f),
                   default=None)
        true_rank = inf if true is None else true.rank
        true_ranks.append(true_rank)
        for b in blocks[t]:
            if t == BIRTH[b]:
                online[b] = snapshots[b,t]
                eager[b] = local[b] = t
            for i in range(BIRTH[b], t+1):
                view = snapshots[b,i]
                assert view.core == brute_core(CATALOGS[b], events[i])
                floor = brute_frontier(view.core, events[i], f)
                assert frontier(view, f) == floor
                lower[b,i,t] = floor
                totals["frontier_checks"] += 1
            good = [i for i in range(BIRTH[b], t+1) if lower[b,i,t] >= true_rank]
            assert good == list(range(good[0], t+1))
            left[b].append(good[0] - BIRTH[b])

        observed = []
        def load(name):
            observed.append(name)
            return CATALOGS[name]
        answer = select(online, f, load)
        assert answer.winner == true and tuple(observed) == answer.reads
        online = answer.snapshots
        if t:
            totals["queries"] += 1
        for b in observed:
            actual[b] += 1
            totals["online_reads"] += 1
            totals["online_cost"] += PRICE[b]
            totals["online_varying"] += PRICE[b] * WEIGHT[t]

        # Compare with reloading all uncertain local answers, or all blocks
        # with a possible rival before the initial visible global candidate.
        cutoff = min((r.rank for b in blocks[t] for r in snapshots[b,eager[b]].core
                      if not r.support & f), default=inf)
        for label, active, threshold in (("local", local, inf), ("eager", eager, cutoff)):
            for b in blocks[t]:
                if lower[b,active[b],t] < threshold:
                    active[b] = t
                    totals[label + "_reads"] += 1
                    totals[label + "_cost"] += PRICE[b]
            assert min((r for b in blocks[t] for r in snapshots[b,active[b]].core
                        if not r.support & f), default=None) == true

    # Label each schedule by its exact set of paid (block,time) reads.
    # For each t and block mark all schedules with a certifying last read.
    # Python integers are bitsets, one bit per schedule. Membership uses
    # direct counterhistory tests above, independent of the online decoder.
    slots = [(b,t) for t in range(1, len(events)) for b in blocks[t] if BIRTH[b] < t]
    n = 1 << len(slots)
    all_masks = (1 << n) - 1
    masks = {}
    for j, slot in enumerate(slots):
        size = 1 << j
        masks[slot] = (all_masks // ((1 << size) + 1)) << size
    feasible = all_masks
    for t in range(1, len(events)):
        for b in blocks[t]:
            need, ok = all_masks, 0
            for i in range(t, BIRTH[b]-1, -1):
                read = all_masks if i == BIRTH[b] else masks[b,i]
                if lower[b,i,t] >= true_ranks[t]:
                    ok |= need & read
                need &= ~read
            feasible &= ok
    totals["schedules"] = n
    totals["feasible_schedules"] = feasible.bit_count()
    minima = {b: inf for b in BIRTH}
    fixed = changing = inf
    while feasible:
        bit = feasible & -feasible
        schedule = bit.bit_length() - 1
        feasible ^= bit
        counts = {b: 0 for b in BIRTH}
        cost = alt = 0
        for j,(b,t) in enumerate(slots):
            if schedule & (1 << j):
                counts[b] += 1
                cost += PRICE[b]
                alt += PRICE[b] * WEIGHT[t]
        fixed, changing = min(fixed, cost), min(changing, alt)
        for b in BIRTH:
            minima[b] = min(minima[b], counts[b])
    for b in BIRTH:
        assert minima[b] == actual[b]
        totals["reads_" + b] = actual[b]
    assert fixed == totals["online_cost"]
    assert changing == sum(offline_cost(left[b], [0] + [
        PRICE[b] * WEIGHT[t] for t in range(BIRTH[b]+1, len(events))]) for b in BIRTH)
    totals["offline_cost"] = fixed
    totals["offline_varying"] = changing
    totals["varying_strict"] = int(changing < totals["online_varying"])
    totals["orders"] = 1
    return totals


def study():
    total = Counter()
    for order in permutations(range(5)):
        total.update(trace(order))
    return {"budget": K, "width": D, "birth": BIRTH, "prices": PRICE,
            "step_multipliers": WEIGHT, "totals": dict(sorted(total.items()))}


class CohortsTest(unittest.TestCase):
    def test_exhaustive(self):
        res = study()["totals"]
        self.assertEqual(res["schedules"], 120 * 4096)
        self.assertEqual(res["queries"], 600)
        self.assertLess(res["offline_varying"], res["online_varying"])

    def test_higher_priority_arrivals_mask_old_knowledge(self):
        old = rows((6,[2]))
        arriving = rows((2,[0]), (4,[1]))
        separate = {"old": Snapshot.capture(old, [], 1, 1),
                    "new": Snapshot.capture(arriving, [], 1, 1)}
        merged = Snapshot.capture(arriving + old, [], 1, 1)
        self.assertEqual(merged, separate["new"])
        self.assertEqual(separate["old"].core, old)
        # If new records are known exactly, their dead state leaves the
        # old checkpoint sufficient. The joint core has lost this answer.
        self.assertEqual(frontier(separate["old"], {0,1}), inf)
        self.assertLess(frontier(merged, {0,1}), inf)

    def test_single_read_stops_second_read(self):
        src = {"a": rows((2,[1]), (6,[2])), "b": rows((8,[3]), (10,[4]))}
        views = {b: Snapshot.capture(rs, [], 0, 1) for b,rs in src.items()}
        ans = select(views, [1,3], src.__getitem__)
        self.assertEqual(ans.reads, ("a",))
        self.assertEqual(ans.winner.rank, 6)
        final = select(ans.snapshots, [1,2,3,4], src.__getitem__)
        self.assertIsNone(final.winner)
        self.assertEqual(final.reads, ("a","b"))
        self.assertIsNone(select({}, [], self.fail).winner)

    def test_inputs_and_prices(self):
        s = Snapshot.capture(rows((2,[1])), [0], 1, 1)
        with self.assertRaises(ValueError):
            select({"a":s}, [], self.fail)
        with self.assertRaises(ValueError):
            select({"a":s, "b":s}, [0], self.fail)
        self.assertEqual(offline_cost([0,0,1], [0,1,100]), 1)
        with self.assertRaises(ValueError):
            offline_cost([0,2], [0,1])


if __name__ == "__main__":
    print(json.dumps(study(), indent=2))
