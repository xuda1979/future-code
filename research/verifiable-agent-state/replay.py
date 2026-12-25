"""Reproducible checkpoint and rolling-recovery experiments (no network)."""
import json
import random
from collections import Counter
from functools import lru_cache
from itertools import permutations
from pathlib import Path

from state import Row, compact, first, cheap, decode, check

HERE = Path(__file__).resolve().parent


def fixture():
    data = json.loads((HERE / 'fixture.json').read_text())

    def atoms(names):
        return frozenset(data['domains'].index(x) for x in names)
    rows = tuple(Row(2*i, atoms(s)) for i, s in enumerate(data['supports']))
    queries = []
    for event in data['cases']:
        f = atoms(event['failed'])
        w = first(rows, f)
        assert event['winner'] == (None if w is None else w.rank // 2)
        queries.append(f)
    return rows, queries


def compare(rows, masks, k, d):
    c = compact(rows, k)
    b = Counter(queries=len(masks), rows=len(rows), kept=len(c))
    for f in masks:
        proof = decode(c, f, k, d)
        assert check(c, f, k, d, proof)
        w = first(rows, f)
        a = first(c, f)
        simple = cheap(c, f, k)
        assert (len(f) <= k) <= simple <= proof['exact'] <= (w == a)
        b.update(budget=int(len(f) <= k), cheap=int(simple), exact=int(proof['exact']),
                 errors=int(a != w), top_errors=int(first(rows[:len(c)], f) != w),
                 exact_nonempty=int(proof['exact'] and w is not None))
    return dict(b)


def rolling(rows, d, k, traces):
    """State at t is the cumulative set of disabled domains. Reopen at query t
    means read the full surviving catalog then issue a new core for free use
    at t. Its anchor is thereafter t, not the previous anchor.
    """
    @lru_cache(None)
    def core(anchor):
        return compact([r for r in rows if r.support.isdisjoint(anchor)], k)

    @lru_cache(None)
    def decision(anchor, current):
        c = core(anchor)
        f = current - anchor
        proof = decode(c, f, k, d)
        assert check(c, f, k, d, proof)
        w = first(rows, current)
        candidate = first(c, f)
        assert not proof['exact'] or candidate == w
        flags = (len(f) <= k, cheap(c, f, k), proof['exact'])
        assert flags[0] <= flags[1] <= flags[2]
        return flags

    counts = Counter()
    histogram = Counter()
    for order in traces:
        states = [frozenset()]
        for x in order:
            states.append(states[-1] | {x})
        costs = [0]
        anchors = [0, 0, 0]
        reads = [0, 0, 0]
        for t in range(1, len(states)):
            # dp[t] is the minimum number of rebuilds to serve through t.
            # Rebuild at t is optional even when the current query is certain.
            # For each possible last rebuild i, all visits i+1..t must be safe.
            for j, a in enumerate(anchors):
                if not decision(states[a], states[t])[j]:
                    anchors[j] = t
                    reads[j] += 1
            costs.append(1 + costs[-1])
            certain_later = True
            for i in range(t-1, -1, -1):
                can = decision(states[i], states[t])[2]
                assert not can or certain_later
                certain_later = can
                if can and all(decision(states[i], states[h])[2] for h in range(i+1, t)):
                    costs[t] = min(costs[t], 0 if i == 0 else 1 + costs[i-1])
            assert costs[t] == reads[2]
        counts.update(traces=1, steps=len(order), budget=reads[0], cheap=reads[1],
                      exact=reads[2], offline=costs[-1])
        histogram[reads[2]] += 1
    return {**counts, 'exact_histogram': dict(sorted(histogram.items()))}


def clustered(m):
    # Two checks per shared prerequisite. Revocations target only individual
    # check receipts. Append a fallback with its own independent support.
    return tuple([Row(2*i, frozenset((i, 2*m + i//2))) for i in range(2*m)]
                 + [Row(4*m, frozenset([3*m]))])


def long_run(k, seeds=60, n=1000):
    # An artificial deletion stream with both shared and private failures.
    # Each paired candidate has one group and one individual prerequisite.
    # Retire the leading candidate via its private prerequisite or group.
    rows = clustered(n//2)[:-1]
    out = Counter(seeds=seeds, rows=n, kept=len(compact(rows, k)))
    for seed in range(seeds):
        rng = random.Random(seed)
        failed = set()
        active = [compact(rows, k)] * 3
        anchors = [set() for _ in range(3)]
        idx = 0
        while idx < n:
            target = idx if rng.random() < 0.8 else n + idx//2
            failed.add(target)
            while idx < n and not rows[idx].support.isdisjoint(failed):
                idx += 1
            w = rows[idx] if idx < n else None
            out.update(queries=1)
            for j, name in enumerate(('budget', 'cheap', 'exact')):
                c, f = active[j], failed - anchors[j]
                if j == 0:
                    ok = len(f) <= k
                elif j == 1:
                    ok = cheap(c, f, k)
                else:
                    proof = decode(c, f, k, 2)
                    assert check(c, f, k, 2, proof)
                    ok = proof['exact']
                if not ok:
                    out[name] += 1
                    # Here surviving rows are exactly a suffix. No atom of
                    # failed occurs later, so no full scan for membership.
                    # m'=k+1 complete, disjoint groups already require >k
                    # hits. Include one extra group for a partial first pair.
                    active[j] = compact(rows[idx:idx+2*(k+2)], k)
                    anchors[j] = failed.copy()
                assert first(active[j], failed - anchors[j]) == w
    return dict(out)


def main():
    rows, queries = fixture()
    report = {'snapshot': {k: compare(rows, queries, k, 3) for k in range(6)},
              'ordering': {}, 'rolling': {}, 'long': {}, 'paired': {}}
    for k in (1, 2, 3):
        totals = Counter()
        for seed in range(100):
            shuffled = list(rows)
            random.Random(seed).shuffle(shuffled)
            alt = [Row(2*i, r.support) for i, r in enumerate(shuffled)]
            totals.update(compare(alt, queries, k, 3))
        report['ordering'][k] = dict(totals)
        report['rolling'][k] = rolling(rows, 3, k, permutations(range(8)))
        print(k, report['rolling'][k], flush=True)
    for m in (3, 4, 5):
        report['paired'][m] = compare(clustered(m), [set(range(2*m))], m+2, 2)
    for k in (2, 5, 8):
        report['long'][k] = long_run(k)
        print(k, report['long'][k], flush=True)
    (HERE / 'results.json').write_text(json.dumps(report, indent=2) + '\n')


if __name__ == '__main__':
    main()
