"""Independent finite oracles and regression tests. Run python3 -m unittest -v."""
import json
import unittest
from itertools import chain, combinations, permutations
from math import comb
from copy import deepcopy

from state import audit, build_proofs, Row, first, compact, decode, check, cheap
from replay import fixture, clustered


def subsets(u, max_size):
    return [frozenset(x) for size in range(max_size + 1) for x in combinations(u, size)]


def oracle(rows, masks):
    # A deliberately direct reference, with no transversal logic.
    winners = {next((r.rank for r in rows if not f & r.support), None) for f in masks}
    return tuple(r for r in rows if r.rank in winners)


def rows_of(supports):
    return tuple(Row(2*i+2, frozenset(s)) for i, s in enumerate(supports))


class StateTest(unittest.TestCase):
    def test_small_models(self):
        # 1+7+42+210+840=1100 ordered catalogs. For each core and F, try
        # inserting every admissible support at every gap, then recompute the
        # summary by enumerating all admissible failure masks from scratch.
        u = range(3)
        pool = subsets(u, 2)
        queries = subsets(u, 3)
        count = 0
        histories = list(chain.from_iterable(permutations(pool, n) for n in range(5)))
        self.assertEqual(len(histories), 1100)
        for k in range(3):
            valid = subsets(u, k)
            for supports in histories:
                h = rows_of(supports)
                c = compact(h, k)
                self.assertEqual(oracle(h, valid), c)
                self.assertLessEqual(len(c), comb(2+k, 2))
                self.assertEqual(compact(c, k), c)
                split = len(h)//2
                self.assertEqual(c, compact(compact(h[:split], k) + compact(h[split:], k), k))
                rivals = []
                for pos in range(len(c)+1):
                    priority = c[pos].rank-1 if pos < len(c) else 11
                    for supp in pool:
                        other = c[:pos] + (Row(priority, supp),) + c[pos:]
                        if oracle(other, valid) == c:
                            rivals.append(other)
                for f in queries:
                    candidate = first(c, f)
                    exact = all(first(r, f) == candidate for r in rivals)
                    cert = decode(c, f, k, 2)
                    self.assertEqual(exact, cert['exact'])
                    self.assertTrue(check(c, f, k, 2, json.loads(json.dumps(cert))))
                    if exact:
                        self.assertEqual(first(h, f), candidate)
                    else:
                        disabled = frozenset(cert['proof'][0])
                        i = c.index(candidate) if candidate else len(c)
                        rank = candidate.rank - 1 if candidate else 11
                        twin = c[:i] + (Row(rank, disabled),) + c[i:]
                        self.assertEqual(oracle(twin, valid), c)
                        self.assertNotEqual(first(twin, f), candidate)
                    count += 1
        self.assertEqual(count, 26400)

    def test_tightness(self):
        for d in range(5):
            for k in range(5):
                h = rows_of(combinations(range(d+k), d))
                self.assertEqual(len(h), comb(d+k, k))
                self.assertEqual(compact(h, k), h)

    def test_deleting_then_resetting_is_wrong(self):
        h = rows_of([{0}, {1}, {2}])
        c = compact(h, 1)
        self.assertEqual(c, h[:2])
        self.assertIsNone(first(compact(c[1:], 1), {1}))
        self.assertEqual(first(h, {0, 1}), h[2])
        self.assertFalse(decode(c, {0, 1}, 1, 1)['exact'])

    def test_strict_improvement_and_tampering(self):
        c = compact(clustered(3), 5)
        f = set(range(6))
        self.assertFalse(cheap(c, f, 5))
        proof = decode(c, f, 5, 2)
        self.assertTrue(proof['exact'] and check(c, f, 5, 2, proof))
        for key, value in (('exact', False), ('candidate', 0), ('proof', [[], []])):
            self.assertFalse(check(c, f, 5, 2, {**proof, key: value}))
        changed = deepcopy(proof)
        changed['proof'][1].pop()
        self.assertFalse(check(c, f, 5, 2, changed))

    def test_external_witness(self):
        h = rows_of([{6,14}, {6,16}, {6,20}, {13,21}, {14,16}, {14,20}, {16,20}])
        c = compact(h, 1)
        self.assertEqual([r.rank for r in c], [2, 4, 8])
        f = {14, 16}
        self.assertEqual(first(h, f).rank, 6)
        cert = decode(c, f, 1, 2)
        self.assertFalse(cert['exact'])
        self.assertTrue(check(c, f, 1, 2, cert))
        self.assertEqual(cert['candidate'], 8)
        self.assertEqual(cert['proof'][0], [6])
        for bad in ([14], [], [6, 6], [False], [99]):
            changed = deepcopy(cert)
            changed['proof'][0] = bad
            self.assertFalse(check(c, f, 1, 2, changed))
        changed = deepcopy(cert)
        changed['proof'][1][1] = []
        self.assertFalse(check(c, f, 1, 2, changed))

    def test_fixture(self):
        rows, queries = fixture()
        self.assertEqual(len(queries), 256)
        self.assertEqual(len(set(first(rows, f) for f in queries)), 33)
        for k in range(6):
            self.assertEqual(oracle(rows, [f for f in queries if len(f) <= k]), compact(rows, k))

    def test_threshold_construction(self):
        # Distinct live edge IDs, a failed private atom at every vertex.
        # Pair consecutive slots in the cyclic vertex sequence.
        tested = 0
        for d in range(2, 8):
            for k in range(2, 8):
                if (k-1)*(d-1) < 4:
                    continue
                failed = set(range(k+1))
                supports = [{i} for i in range(k+1)]
                for i in range(2*(d+1)):
                    supports[i % (k+1)].add(k+1 + i//2)
                h = rows_of(supports + [{k+d+2}])
                self.assertLessEqual(max(map(len, supports)), d)
                self.assertEqual(compact(h, k), h)
                self.assertFalse(cheap(h, failed, k))
                proof = decode(h, failed, k, d)
                self.assertTrue(check(h, failed, k, d, proof) and proof["exact"])
                tested += 1
        self.assertEqual(tested, 31)

    def test_builder(self):
        rows, queries = fixture()
        for k in range(4):
            proofs = list(build_proofs(iter(rows), k, 3))
            self.assertEqual(audit(iter(rows), k, 3, iter(proofs)), compact(rows, k))
            for bad in (proofs[:-1], proofs + proofs[:1], [[False, [0, []]]] + proofs[1:],
                        [[True, [0]]] + proofs[1:], [[True, []] for _ in rows]):
                with self.assertRaises(ValueError):
                    audit(rows, k, 3, bad)
        with self.assertRaises(ValueError):
            audit(rows, 1, 2, build_proofs(rows, 1, 3))

    def test_reject_invalid(self):
        with self.assertRaises(ValueError):
            compact(rows_of([{0}]), -1)
        with self.assertRaises(ValueError):
            compact(rows_of([{0}, {1}])[::-1], 1)
        with self.assertRaises(ValueError):
            decode(rows_of([{0, 1}]), set(), 1, 1)
        self.assertFalse(check([], [], 0, 0, {'proof': []}))


if __name__ == '__main__':
    unittest.main()
