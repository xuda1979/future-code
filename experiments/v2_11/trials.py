"""Score matched trials by independently accepted original milestones."""
from __future__ import annotations

import argparse
from collections import defaultdict
from dataclasses import dataclass, fields
from fractions import Fraction
from hashlib import sha256
import json
from math import ceil, inf, isfinite, log
from pathlib import Path
from random import Random
import re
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
class Assignment:
    project: str
    stratum: str
    deadline_ms: int
    original_milestones: tuple[str, ...]
    original_modules: tuple[str, ...]

    def __post_init__(self) -> None:
        if (not isinstance(self.project, str) or not self.project or not isinstance(self.stratum, str) or
                not self.stratum or type(self.deadline_ms) is not int or self.deadline_ms < 300_000):
            raise ValueError("Expected a named matched pair with a deadline of at least five minutes")
        for field in ("original_milestones", "original_modules"):
            values = getattr(self, field)
            if (not isinstance(values, (list, tuple)) or not values or
                    any(not isinstance(value, str) or not value for value in values) or len(set(values)) != len(values)):
                raise ValueError("Expected a unique pinned inventory for " + field)
            object.__setattr__(self, field, tuple(values))


@dataclass(frozen=True)
class Pair(Assignment):
    baseline: Arm
    candidate: Arm

    def __post_init__(self) -> None:
        super().__post_init__()
        self.baseline.validate(self)
        self.candidate.validate(self)


@dataclass(frozen=True)
class Cohort:
    baseline: dict[str, str]
    candidate: dict[str, str]
    assignments: tuple[Assignment, ...]
    sha256: str

    @classmethod
    def load(cls, raw: bytes, pinned_sha256: str) -> Cohort:
        if sha256(raw).hexdigest() != pinned_sha256:
            raise ValueError("Cohort must match the digest preregistered before confirmation")
        spec = json.loads(raw)
        if (not isinstance(spec, dict) or set(spec) != {"schema", "baseline", "candidate", "pairs"} or
                type(spec["schema"]) is not int or spec["schema"] != 1 or not isinstance(spec["pairs"], list)):
            raise ValueError("Expected a versioned confirmatory cohort")
        for arm in ("baseline", "candidate"):
            pin = spec[arm]
            if (not isinstance(pin, dict) or set(pin) != {"revision", "profile_sha256"} or
                    not all(isinstance(value, str) for value in pin.values()) or
                    not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", pin["revision"]) or
                    not re.fullmatch(r"[0-9a-f]{64}", pin["profile_sha256"])):
                raise ValueError("Pin the exact revision and profile of each arm")
        if spec["baseline"] == spec["candidate"]:
            raise ValueError("Baseline and candidate require distinct pinned arms")
        assignments = tuple(Assignment(**row) for row in spec["pairs"])
        if (len(assignments) < 180 or len({row.stratum for row in assignments}) != 3 or
                len({row.project for row in assignments}) != len(assignments) or
                any(row.deadline_ms > 7_200_000 for row in assignments)):
            raise ValueError("Confirmatory cohort requires three fixed strata, at least 180 independent pairs, and deadlines up to two hours")
        return cls(spec["baseline"], spec["candidate"], assignments, pinned_sha256)

    def match(self, pairs: Sequence[Pair]) -> None:
        expected = {row.project: row for row in self.assignments}
        keys = [field.name for field in fields(Assignment)]
        observed = {row.project: Assignment(**{key: getattr(row, key) for key in keys}) for row in pairs}
        if len(expected) != len(pairs) or observed != expected:
            raise ValueError("Confirmatory results must match every preregistered project, deadline and inventory")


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


def report(pairs: Sequence[Pair], *, cohort: Cohort | None = None, draws: int = 4000, seed: int = 20261129) -> dict:
    if not pairs or draws < 1000:
        raise ValueError("Expected paired observations and at least 1000 cluster-bootstrap draws")
    strata: dict[str, list[Pair]] = defaultdict(list)
    for pair in pairs:
        strata[pair.stratum].append(pair)
    status = None
    if cohort:
        cohort.match(pairs)
        if any(None in (pair.baseline.root_accepted, pair.candidate.root_accepted) for pair in pairs):
            raise ValueError("Resolve independent root verdicts before confirmation")
        labels = sorted(strata)
        status = completion_gate([Stratum(len(group),
            sum(p.baseline.root_accepted and not p.candidate.root_accepted for p in group),
            sum(p.candidate.root_accepted and not p.baseline.root_accepted for p in group))
            for group in (strata[label] for label in labels)])
        for label, row in zip(labels, status["strata"], strict=True):
            row["stratum"] = label
        status["preregistration"] = {"sha256": cohort.sha256, "baseline": cohort.baseline, "candidate": cohort.candidate}
    return {"effects": effects(pairs), "cluster_bootstrap": clustered_lower(pairs, draws, seed),
            "latency_by_stratum": {name: latency(group) for name, group in strata.items()}, "completion": status}


def observations(raw: bytes, cohort: Cohort | None = None) -> list[Pair]:
    data = json.loads(raw)
    if cohort is not None:
        if (not isinstance(data, dict) or data.get("cohort_sha256") != cohort.sha256 or
                data.get("baseline") != cohort.baseline or data.get("candidate") != cohort.candidate):
            raise ValueError("Observed arms must match the preregistered revisions, profiles and cohort digest")
        data = data.get("pairs")
    if not isinstance(data, list):
        raise ValueError("Expected a list of matched outcomes")
    return [Pair(**{**row, "baseline": Arm(**row["baseline"]), "candidate": Arm(**row["candidate"])}) for row in data]


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("pairs", type=Path)
    cli.add_argument("--confirm", action="store_true")
    cli.add_argument("--cohort", type=Path)
    cli.add_argument("--cohort-sha256", help="digest recorded before collecting the confirmatory outcomes")
    args = cli.parse_args()
    if args.confirm and (args.cohort is None or args.cohort_sha256 is None):
        cli.error("--confirm requires --cohort and --cohort-sha256")
    if not args.confirm and (args.cohort is not None or args.cohort_sha256 is not None):
        cli.error("Use cohort arguments with --confirm")
    cohort = Cohort.load(args.cohort.read_bytes(), args.cohort_sha256) if args.confirm else None
    pairs = observations(args.pairs.read_bytes(), cohort)
    print(json.dumps(report(pairs, cohort=cohort), indent=2, allow_nan=False))
