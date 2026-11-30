"""Score matched trials by independently accepted original milestones."""
from __future__ import annotations

import argparse
from collections import defaultdict
from dataclasses import dataclass
from fractions import Fraction
import json
from math import ceil, inf, isfinite, log
from pathlib import Path
from random import Random
from statistics import median
from typing import Sequence

from completion_gates import Stratum, binomial_cdf, completion_gate


@dataclass(frozen=True)
class Arm:
    root_accepted: bool | None
    acceptance_ms: int | None
    accepted_milestones: tuple[str, ...]
    reworked_modules: tuple[str, ...]

    def validate(self, pair: Pair) -> None:
        if self.root_accepted is not None and type(self.root_accepted) is not bool:
            raise ValueError("Root verdict must be independent PASS, FAIL or unknown")
        if self.acceptance_ms is not None and (
            self.root_accepted is not True or type(self.acceptance_ms) is not int or
            not 0 < self.acceptance_ms <= pair.deadline_ms
        ):
            raise ValueError("Acceptance time must describe independent root PASS by the deadline")
        if not set(self.accepted_milestones) <= set(pair.original_milestones):
            raise ValueError("Only accepted original milestones count")
        if not set(self.reworked_modules) <= set(pair.original_modules):
            raise ValueError("Only original modules count")

    def charged_ms(self, deadline_ms: int) -> int:
        # Unknown timing is conservative. An early failed exit always pays the horizon.
        return self.acceptance_ms if self.root_accepted and self.acceptance_ms is not None else deadline_ms


@dataclass(frozen=True)
class Pair:
    project: str
    stratum: str
    deadline_ms: int
    original_milestones: tuple[str, ...]
    original_modules: tuple[str, ...]
    baseline: Arm
    candidate: Arm

    def __post_init__(self) -> None:
        if not self.project or not self.stratum or type(self.deadline_ms) is not int or self.deadline_ms < 300_000:
            raise ValueError("Expected a named matched pair with a deadline of at least five minutes")
        if not self.original_modules:
            raise ValueError("Expected the pinned original module inventory")
        self.baseline.validate(self)
        self.candidate.validate(self)


def effects(pairs: Sequence[Pair]) -> dict:
    a = sum(len(set(pair.baseline.accepted_milestones)) for pair in pairs)
    b = sum(len(set(pair.candidate.accepted_milestones)) for pair in pairs)
    ta = sum(pair.baseline.charged_ms(pair.deadline_ms) for pair in pairs)
    tb = sum(pair.candidate.charged_ms(pair.deadline_ms) for pair in pairs)
    late = sum(len(set(pair.baseline.reworked_modules)) - len(set(pair.candidate.reworked_modules)) for pair in pairs)
    modules = sum(len(set(pair.original_modules)) for pair in pairs)
    return {"baseline_rate_per_hour": 3_600_000 * a / ta, "candidate_rate_per_hour": 3_600_000 * b / tb,
            "throughput_ratio": b * ta / (a * tb) if a else None, "rework_reduction": late / modules}


def latency_order(pair: Pair) -> float | None:
    a, b = pair.baseline, pair.candidate
    verdicts = a.root_accepted, b.root_accepted
    if verdicts == (True, False):
        return inf
    if verdicts == (False, True):
        return -inf
    if verdicts == (True, True) and a.acceptance_ms is not None and b.acceptance_ms is not None:
        return log(b.acceptance_ms / a.acceptance_ms)
    return None


def ordinal_json(n: float | None) -> float | str | None:
    if n is None or isfinite(n):
        return n
    return "+inf" if n > 0 else "-inf"


def latency(pairs: Sequence[Pair]) -> dict:
    values = [latency_order(pair) for pair in pairs]
    n = len(values)
    # Unknowns rank worst for the one-sided upper bound.
    sorted_upper = sorted(value if value is not None else inf for value in values)
    rank = next((k for k in range(n) if binomial_cdf(n, k, Fraction(1, 2)) >= Fraction(19, 20)), n)
    upper = sorted_upper[rank] if rank < n else inf
    if None not in values:
        center = sorted_upper[(n - 1) // 2:n // 2 + 1]
        point = median(center) if all(isfinite(value) for value in center) or center[0] == center[-1] else None
    else:
        point = None
    return {"median_log_ratio": ordinal_json(point), "upper_95_log_ratio": ordinal_json(upper),
            "unknown_pairs": values.count(None), "margin_pass": upper < log(1.05)}


def clustered_lower(pairs: Sequence[Pair], draws: int, seed: int) -> dict:
    groups: dict[str, list[Pair]] = defaultdict(list)
    for pair in pairs:
        groups[pair.project].append(pair)
    if len(groups) < 2:
        return {"throughput_lower_95": None, "rework_lower_95": None}
    rng = Random(seed)
    clusters = list(groups.values())
    ratios, improvements = [], []
    for _ in range(draws):
        sample = [pair for cluster in rng.choices(clusters, k=len(clusters)) for pair in cluster]
        stats = effects(sample)
        ratios.append(stats["throughput_ratio"] if stats["throughput_ratio"] is not None else 0)
        improvements.append(stats["rework_reduction"])
    at = max(0, ceil(draws * .05) - 1)
    return {"throughput_lower_95": sorted(ratios)[at], "rework_lower_95": sorted(improvements)[at]}


def report(pairs: Sequence[Pair], *, confirm: bool = False, draws: int = 4000, seed: int = 20261129) -> dict:
    if not pairs or draws < 1000:
        raise ValueError("Expected paired observations and at least 1000 cluster-bootstrap draws")
    strata: dict[str, list[Pair]] = defaultdict(list)
    for pair in pairs:
        strata[pair.stratum].append(pair)
    status = None
    if confirm:
        if len({pair.project for pair in pairs}) != len(pairs):
            raise ValueError("Exact completion inference requires independent project pairs")
        if any(None in (pair.baseline.root_accepted, pair.candidate.root_accepted) for pair in pairs):
            raise ValueError("Resolve independent root verdicts before confirmation")
        status = completion_gate([Stratum(len(group),
            sum(p.baseline.root_accepted and not p.candidate.root_accepted for p in group),
            sum(p.candidate.root_accepted and not p.baseline.root_accepted for p in group))
            for group in strata.values()])
    return {"effects": effects(pairs), "cluster_bootstrap": clustered_lower(pairs, draws, seed),
            "latency_by_stratum": {name: latency(group) for name, group in strata.items()}, "completion": status}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("pairs", type=Path)
    cli.add_argument("--confirm", action="store_true")
    args = cli.parse_args()
    pairs = []
    for row in json.loads(args.pairs.read_text()):
        for arm in ("baseline", "candidate"):
            row[arm] = Arm(**row[arm])
        pairs.append(Pair(**row))
    print(json.dumps(report(pairs, confirm=args.confirm), indent=2, allow_nan=False))
