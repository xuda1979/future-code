"""Check the price certificate for the multi-batch minimum.

From the research directory run:
    python3 -m live.price_study > live/price_results.json

The online bound uses only observed prices and read times. A separate
retrospective DP uses complete catalogs and explicit insertion probes.
"""
from collections import Counter
from fractions import Fraction
from itertools import permutations
import json
from math import inf

from live.cohorts import Snapshot, select
from live.test_cohorts import (BIRTH, CATALOGS, D, K, PRICE, WEIGHT,
                               brute_core, brute_frontier, rows)


def offline(birth, prices, allowed):
    """Partition by the last paid refresh, without using an interval cutoff.

    allowed[i,t] is precomputed by direct enumeration of masks and rival
    insertions. The same anchor must certify *every* query it covers.
    """
    cost = {}
    for t in range(birth, len(prices)):
        cost[t] = min(0 if i == birth else cost[i-1] + prices[i]
                      for i in range(birth, t+1)
                      if all(allowed[i,h] for h in range(i, t+1)))
    return cost[len(prices)-1]


def analyze(order, multipliers):
    cuts = [frozenset(order[:t]) for t in range(len(order)+1)]
    views, minima = {}, {}
    lower, online = Counter(), Counter()
    intervals = []
    previous = dict(BIRTH)
    for t, f in enumerate(cuts):
        for b in BIRTH:
            if t == BIRTH[b]:
                views[b] = Snapshot.capture(CATALOGS[b], f, K, D)
                minima[b] = inf
            elif t > BIRTH[b]:
                minima[b] = min(minima[b], PRICE[b]*multipliers[t])
        answer = select(views, f, CATALOGS.__getitem__)
        views = answer.snapshots
        for b in answer.reads:
            lower[b] += minima[b]
            online[b] += PRICE[b]*multipliers[t]
            intervals.append((b, previous[b], t))
            previous[b], minima[b] = t, inf

    # The oracle sees complete results only for retrospective verification.
    winner = [min((r.rank for b in BIRTH if BIRTH[b] <= t for r in CATALOGS[b]
                   if not r.support & f), default=inf) for t,f in enumerate(cuts)]
    optimum = Counter()
    for b, birth in BIRTH.items():
        prices = [PRICE[b]*p for p in multipliers]
        allowed = {}
        for i in range(birth, len(cuts)):
            c = brute_core(CATALOGS[b], cuts[i])
            for t in range(i, len(cuts)):
                allowed[i,t] = brute_frontier(c, cuts[i], cuts[t]) >= winner[t]
        for block, last, t in intervals:
            if block == b:
                # Every feasible schedule must pay at least once in (last,t].
                assert not any(allowed[i,t] for i in range(birth,last+1))
        optimum[b] = offline(birth, prices, allowed)
        assert lower[b] <= optimum[b] <= online[b]
    return len(intervals), sum(lower.values()), sum(optimum.values()), sum(online.values())


def evaluate(weights):
    totals = Counter()
    realized = certificate = Fraction(1)
    for order in permutations(range(5)):
        count, low, opt, pay = analyze(order, weights)
        totals.update(orders=1, intervals=count, lower=low, optimum=opt, online=pay,
                      tight_lower=int(low == opt), optimal_online=int(pay == opt),
                      zero_cost=int(pay == 0))
        if pay:
            assert low > 0
            realized = max(realized, Fraction(pay,opt))
            certificate = max(certificate, Fraction(pay,low))
    assert realized <= certificate <= Fraction(max(weights[1:]),min(weights[1:]))
    return dict(multipliers=weights[1:], **totals,
                worst_online_over_optimum=str(realized),
                worst_online_over_lower=str(certificate))


def sharp_example(ratio=10):
    """Check both terminal outcomes of the two-price, three-row example."""
    source = {"X": rows((2,[0]),(4,[1]),(6,[2]))}
    old = Snapshot.capture(source["X"], [], 1, 1)
    first = select({"X": old}, {0}, source.__getitem__)
    assert first.winner.rank == 4 and not first.reads
    refreshed = Snapshot.capture(source["X"], {0}, 1, 1)
    assert old == Snapshot.capture(source["X"][:2], [], 1, 1)
    cases = []
    for demand in (False, True):
        f = {0,1} if demand else {0}
        late = select(first.snapshots, f, source.__getitem__)
        early = select({"X": refreshed}, f, source.__getitem__)
        assert late.winner == early.winner and not early.reads
        assert bool(late.reads) == demand
        cases.append(dict(demand=demand, waiting=ratio*len(late.reads), early=1))
    # Under Pr(demand)=1/ratio any mixture of early vs waiting costs
    # one in expectation. A clairvoyant schedule buys early only on demand.
    return dict(ratio=ratio, cases=cases, demand_probability=str(Fraction(1,ratio)),
                expected_wait=1, expected_early=1, expected_offline=str(Fraction(1,ratio)))


def study():
    fixed = evaluate((1,1,1,1,1,1))
    falling = evaluate((1,5,4,3,2,1))
    varying = evaluate(WEIGHT)
    assert fixed["tight_lower"] == falling["tight_lower"] == 120
    assert fixed["optimal_online"] == falling["optimal_online"] == 120
    return dict(prices=PRICE, fixed=fixed, falling=falling, varying=varying,
                two_price_example=sharp_example())


if __name__ == "__main__":
    print(json.dumps(study(), indent=2))
