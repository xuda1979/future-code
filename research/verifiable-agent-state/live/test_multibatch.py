"""Randomized check of the complete set of forced multi-batch reads.

Run python3 -m unittest -v live.test_multibatch from the research directory.
No models, internet or source archives are required.
"""
from itertools import combinations
from math import inf
import random
import unittest

from live.cohorts import Snapshot, frontier, select
from state import Row, first

SEED = 192771
TRIALS = 10000
U = frozenset(range(4))


def subsets(atoms, limit):
    for n in range(limit+1):
        yield from map(frozenset, combinations(sorted(atoms), n))


def direct_core(rows, failed, k):
    # Calculate all probe winners, without calling the producer or decoder.
    winners = {first(rows, failed | t) for t in subsets(U - failed, k)}
    return tuple(row for row in rows if row in winners)


def possible_insertion(rows, past, k, d, failed, cutoff):
    # Test against the ACTUAL uncompressed batch, including its omitted rows.
    # One representative per priority gap suffices. All stored ranks are
    # even, so insertion directly after any row uses a fresh global rank.
    for pos in range(len(rows)+1):
        rank = rows[pos-1].rank + 1 if pos else -1
        if rank >= cutoff:
            break
        for support in subsets(U-failed, d):
            trial = rows[:pos] + [Row(rank, support)] + rows[pos:]
            if all(direct_core(trial, h, k) == c for h,c in past):
                return True
    return False


class MultiBatchTest(unittest.TestCase):
    def sample(self, rng):
        batches = {str(i): [] for i in range(rng.randint(2,4))}
        limits = {b: (rng.randrange(3), rng.randrange(4)) for b in batches}
        pools = {b: list(subsets(U,d)) for b,(_,d) in limits.items()}
        # Uniform batch assignment permits empty batches and repeated supports.
        for rank in range(0, rng.randrange(1,17)*2, 2):
            b = rng.choice(list(batches))
            batches[b].append(Row(rank, rng.choice(pools[b])))
        order = rng.sample(sorted(U), 4)
        stages = [frozenset(order[:j]) for j in range(5)]
        t = rng.randrange(5)
        failed = stages[t]
        winner = min((r for rows in batches.values() for r in rows
                      if not r.support & failed), default=None)
        cutoff = winner.rank if winner is not None else inf

        views, needed = {}, set()
        hidden = False
        for b, rows in batches.items():
            k,d = limits[b]
            anchors = sorted(rng.sample(range(t+1), rng.randint(1,t+1)))
            past = [(stages[i], direct_core(rows, stages[i], k)) for i in anchors]
            anchor, core = past[-1]
            views[b] = Snapshot(core, anchor, k, d)
            possible = possible_insertion(rows, past, k, d, failed, cutoff)
            if winner in rows and winner not in core:
                hidden = True
                shortened = [r for r in rows if r != winner]
                self.assertTrue(all(direct_core(shortened,h,k) == c for h,c in past))
                possible = True
            self.assertEqual(possible, frontier(views[b], failed) < cutoff)
            if possible:
                needed.add(b)
        result = select(views, failed, batches.__getitem__)
        self.assertEqual(result.winner, winner)
        self.assertCountEqual(result.reads, needed)
        return hidden, len(needed) >= 2, winner is None

    def test_prior_observations(self):
        rng = random.Random(SEED)
        counts = [0,0,0]
        for _ in range(TRIALS):
            counts = [a + b for a,b in zip(counts, self.sample(rng))]
        self.assertEqual(counts, [108,11,850])  # hidden, multiple reads, empty


if __name__ == "__main__":
    unittest.main()
