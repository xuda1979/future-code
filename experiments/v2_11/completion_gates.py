#!/usr/bin/env python3
"""Exact paired completion gates for the fixed Future Code v2.11 cohort."""
from __future__ import annotations

import argparse
from dataclasses import dataclass
from fractions import Fraction
from functools import lru_cache
import heapq
import json
from math import comb, isqrt
from pathlib import Path
from typing import Sequence

ALPHA = Fraction(1, 20)
NET_MARGIN = Fraction(1, 20)
LOCAL_HARM = Fraction(3, 20)
POOLED_HARM = Fraction(1, 10)


def ordering(harm: int, benefit: int) -> int:
    return 100 * (harm - benefit) + isqrt(40_000 * (1 + harm + benefit))


@dataclass(frozen=True)
class Stratum:
    pairs: int
    harm: int
    benefit: int

    def __post_init__(self) -> None:
        if any(type(n) is not int or n < 0 for n in (self.pairs, self.harm, self.benefit)):
            raise ValueError("Expected nonnegative integer counts")
        if self.pairs == 0 or self.harm + self.benefit > self.pairs:
            raise ValueError("Invalid stratum counts")


def binomial_weights(n: int, p: Fraction) -> list[int]:
    a, d = p.numerator, p.denominator
    return [comb(n, k) * a**k * (d - a)**(n - k) for k in range(n + 1)]


def binomial_cdf(n: int, k: int, p: Fraction) -> Fraction:
    return Fraction(sum(binomial_weights(n, p)[:max(0, k + 1)]), p.denominator**n)


def harm_cap(n: int, p: Fraction, *, heterogeneous: bool = False) -> int:
    limit = min(n, (n * p - 1).__floor__()) if heterogeneous else n
    total = 0
    den = p.denominator**n
    cap = -1
    for k, weight in enumerate(binomial_weights(n, p)):
        total += weight
        if k > limit or total * ALPHA.denominator > ALPHA.numerator * den:
            break
        cap = k
    return cap


@lru_cache(maxsize=16)
def endpoint_rows(n: int, delta: Fraction) -> tuple[list[list[int]], list[list[int]], int]:
    # Use the same denominator per draw for both endpoints.
    d = 2 * delta.denominator
    left, right = [], []
    for m in range(n + 1):
        cumulative = [0]
        for weight in binomial_weights(m, abs(delta)):
            cumulative.append(cumulative[-1] + weight * 2**m)
        left.append(cumulative)
        right.append([
            comb(m, k) * (delta.denominator + delta.numerator)**k *
            (delta.denominator - delta.numerator)**(m - k)
            for k in range(m + 1)
        ])
    return left, right, d**n


def tail_coefficients(stratum: Stratum, delta: Fraction) -> tuple[list[int], int]:
    n = stratum.pairs
    threshold = ordering(stratum.harm, stratum.benefit)
    left, right, den = endpoint_rows(n, delta)
    coefficients = []
    for j in range(n + 1):
        m = n - j
        total = 0
        for h, weight in enumerate(right[j]):
            if not weight:
                continue
            b = j - h
            low, high = 0, m + 1
            # Find the first left-endpoint count outside the lower-tail event.
            # At negative delta the left discordance is all benefits.
            while low < high:
                mid = (low + high) // 2
                if delta >= 0:
                    inside = ordering(h + mid, b) <= threshold
                else:
                    inside = ordering(h, b + (m - mid)) <= threshold
                if inside:
                    low = mid + 1
                else:
                    high = mid
            subtotal = left[m][low] if delta >= 0 else left[m][-1] - left[m][m + 1 - low]
            total += weight * subtotal
        coefficients.append(total)
    return coefficients, den


def split_half(coeff: list[int]) -> tuple[list[int], list[int]]:
    n = len(coeff) - 1
    left, right = [], []
    for level in range(n + 1):
        left.append(coeff[0] << (n - level))
        right.append(coeff[-1] << (n - level))
        coeff = [a + b for a, b in zip(coeff, coeff[1:])]
    return left, right[::-1]


def net_bounds(stratum: Stratum, delta: Fraction = NET_MARGIN, *,
               tolerance: Fraction | None = None, max_splits: int = 1024) -> tuple[Fraction, Fraction]:
    """Return rigorous lower and upper bounds on the nuisance-parameter supremum.

    With no tolerance, subdivide only as needed to decide the exact gate.
    Exhausting the split budget leaves an undecided interval.
    """
    if not -1 <= delta <= 1:
        raise ValueError("Risk difference outside [-1, 1]")
    coeff, den = tail_coefficients(stratum, delta)
    n = stratum.pairs
    lower = Fraction(max(coeff[0], coeff[-1]), den)
    intervals: list[tuple[Fraction, int, list[int], int]] = [(-Fraction(max(coeff), den), 0, coeff, den)]
    serial = 0
    while intervals and serial < 2 * max_splits:
        upper = -intervals[0][0]
        if (tolerance is None and (upper <= ALPHA or lower > ALPHA)) or (
            tolerance is not None and upper - lower <= tolerance
        ):
            return lower, upper
        _, _, selected, selected_den = heapq.heappop(intervals)
        child_den = selected_den << n
        for child in split_half(selected):
            lower = max(lower, Fraction(max(child[0], child[-1]), child_den))
            child_upper = Fraction(max(child), child_den)
            if child_upper > lower:
                serial += 1
                heapq.heappush(intervals, (-child_upper, serial, child, child_den))
        # Discard any interval already dominated by the improved lower bound.
        while intervals and -intervals[0][0] <= lower:
            heapq.heappop(intervals)
    return lower, max(lower, -intervals[0][0]) if intervals else lower


def completion_gate(strata: Sequence[Stratum]) -> dict:
    n = sum(s.pairs for s in strata)
    if len(strata) != 3 or n < 180:
        raise ValueError("Confirmatory cohort requires three fixed strata and at least 180 pairs")
    local = []
    for s in strata:
        lower, upper = net_bounds(s)
        raw = binomial_cdf(s.pairs, s.harm, LOCAL_HARM)
        net = "PASS" if upper <= ALPHA else "HOLD" if lower > ALPHA else "UNRESOLVED"
        local.append({"pairs": s.pairs, "harm": s.harm, "benefit": s.benefit,
                      "net": net, "net_interval": [str(lower), str(upper)],
                      "raw_p": str(raw), "raw_pass": raw <= ALPHA})
    cap = harm_cap(n, POOLED_HARM, heterogeneous=True)
    harm = sum(s.harm for s in strata)
    pooled_pass = harm <= cap
    verdict = "PASS"
    if not pooled_pass or any(s["net"] == "HOLD" or not s["raw_pass"] for s in local):
        verdict = "HOLD"
    elif any(s["net"] == "UNRESOLVED" for s in local):
        verdict = "UNRESOLVED"
    return {"completion": verdict, "strata": local, "pooled": {"pairs": n, "harm": harm, "harm_cap": cap, "pass": pooled_pass}}


def minimum_benefit(n: int, harm: int) -> int:
    low, high = 0, n - harm + 1
    while low < high:
        mid = (low + high) // 2
        lower, upper = net_bounds(Stratum(n, harm, mid))
        if lower <= ALPHA < upper:
            raise ArithmeticError("Unresolved exact comparison in power calculation")
        if upper <= ALPHA:
            high = mid
        else:
            low = mid + 1
    return low


def joint_power(cohort: Sequence[tuple[int, Fraction, Fraction]]) -> Fraction:
    """Probability all completion gates pass under the given trinomial rates."""
    total = sum(n for n, _, _ in cohort)
    if len(cohort) != 3 or total < 180:
        raise ValueError("Power requires three fixed strata and at least 180 pairs")
    cap = harm_cap(total, POOLED_HARM, heterogeneous=True)
    coefficients = [Fraction(1)]
    for n, p, q in cohort:
        if n <= 0 or min(p, q) < 0 or p + q > 1 or p == 1:
            raise ValueError("Invalid planning population")
        local_cap = min(cap, harm_cap(n, LOCAL_HARM))
        if local_cap < 0:
            return Fraction(0)
        masses = []
        h_weights = binomial_weights(n, p)
        for h in range(local_cap + 1):
            b = minimum_benefit(n, h)
            benefit_tail = 1 - binomial_cdf(n - h, b - 1, q / (1 - p))
            masses.append(Fraction(h_weights[h], p.denominator**n) * benefit_tail)
        combined = [Fraction(0)] * (min(cap, len(coefficients) + len(masses) - 2) + 1)
        for i, x in enumerate(coefficients):
            for j, y in enumerate(masses[:len(combined) - i]):
                combined[i + j] += x * y
        coefficients = combined
    return sum(coefficients, Fraction(0))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cohort_json", type=Path, help="Array of {pairs, harm, benefit} from independent root verdicts")
    data = json.loads(parser.parse_args().cohort_json.read_text())
    print(json.dumps(completion_gate([Stratum(**row) for row in data]), indent=2))
