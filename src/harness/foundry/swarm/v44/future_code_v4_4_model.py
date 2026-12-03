#!/usr/bin/env python3
"""Future-Code v4.4 companion model (spec §3, §3.2, §9.1, §11.1).

Run with Python 3.10+. Mirrors the TypeScript host helpers in
``src/harness/foundry/swarm/v44/calibration.ts`` so the two agree on the
definitions:

* Redirect benefit B is net critical-path minutes saved MINUS expected
  post-redirect recovery time; redirect only when the expected saving is
  positive.
* A learned redirect policy is eligible for conservative lower-bound pruning
  only after a minimum pilot sample (n >= 15 paired runs).
* Per-band Section 11.1 deadline gates pair the H_j throughput ratio with a
  per-band milestone-acceptance non-inferiority check.

Usage:
    python future_code_v4_4_model.py                 # self-check + demo table
    python future_code_v4_4_model.py --repo PATH     # tie R2 observations to
                                                     # pinned Git blobs
    python future_code_v4_4_model.py --calibration-data PATH
                                                     # score a frozen cohort
"""
from __future__ import annotations

import argparse
import json
import math
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterable, Mapping, Sequence


MIN_PILOT_PAIRS = 15
Z90 = 1.645


def redirect_threshold(F: float, g: float, B: float) -> float:
    # p*B > (1-p)*F + g  =>  p > (F+g)/(B+F); B=20,F=6,g=1 -> 7/26 = 26.9%.
    if B <= 0 or F < 0 or g < 0:
        raise ValueError("invalid redirect inputs")
    return (F + g) / (B + F)


def redirect_net(p: float, B: float, F: float, g: float) -> float:
    # p*B on a true detour minus (1-p)*F interruption cost minus overhead g.
    if not 0.0 <= p <= 1.0 or B <= 0 or F < 0 or g < 0:
        raise ValueError("invalid redirect inputs")
    return p * B - (1 - p) * F - g


@dataclass
class PairedRun:
    baseline_minutes: float
    candidate_minutes: float


@dataclass
class BenefitEstimate:
    mean_saving: float
    lower_bound: float
    n: int
    eligible: bool


def paired_benefit(runs: Sequence[PairedRun], z: float = Z90) -> BenefitEstimate:
    n = len(runs)
    savings = [r.baseline_minutes - r.candidate_minutes for r in runs]
    mean = 0.0 if n == 0 else sum(savings) / n
    if n < 2:
        var = 0.0
    else:
        var = sum((s - mean) ** 2 for s in savings) / (n - 1)
    se = math.inf if n == 0 else math.sqrt(var / n)
    lower = -math.inf if n == 0 else mean - z * se
    return BenefitEstimate(mean, lower, n, n >= MIN_PILOT_PAIRS and lower > 0)


def route_excluded(p0: float, t0: float, t1_lower: float) -> bool:
    if not 0.0 <= p0 <= 1.0 or t0 <= 0 or t1_lower <= 0:
        raise ValueError("invalid yield inputs")
    return p0 / t0 >= 1.0 / t1_lower


@dataclass
class DeadlineBandCell:
    band: str
    log_speed_ratios: list[float] = field(default_factory=list)
    accept_candidate: int = 0
    accept_baseline: int = 0


@dataclass
class BandGate:
    band: str
    n: int
    geometric_speedup: float
    lower_bound: float
    milestone_non_inferior: bool
    compare: bool
    ok: bool


def _mulberry32(seed: int):
    a = seed & 0xFFFFFFFF

    def rnd() -> float:
        nonlocal a
        a = (a + 0x6D2B79F5) & 0xFFFFFFFF
        t = a
        t = (t ^ (t >> 15)) * (t | 1) & 0xFFFFFFFF
        t ^= (t + ((t ^ (t >> 7)) * (t | 61) & 0xFFFFFFFF)) & 0xFFFFFFFF
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296.0

    return rnd


def deadline_band_gate(cell: DeadlineBandCell, draws: int = 20_000, alpha: float = 0.05, seed: int = 42) -> BandGate:
    ratios = cell.log_speed_ratios
    n = len(ratios)
    geo = 0.0 if n == 0 else math.exp(sum(ratios) / n)
    lower = 0.0
    if n:
        rnd = _mulberry32(seed)
        boots = []
        for _ in range(draws):
            s = 0.0
            for _i in range(n):
                s += ratios[int(rnd() * n)]
            boots.append(math.exp(s / n))
        boots.sort()
        lower = boots[int(alpha * len(boots))] if boots else 0.0
    non_inferior = cell.accept_candidate >= cell.accept_baseline
    compare = lower >= 1.0 / 1.05
    return BandGate(cell.band, n, geo, lower, non_inferior, compare, geo >= 1.0 and compare and non_inferior)


def exposed_share(t0_minutes: float, exposed: Sequence[tuple[float, float]]) -> float:
    if t0_minutes <= 0:
        raise ValueError("baseline T0 must be positive")
    return _union_length(exposed) / t0_minutes


def avoidable_share(exposed: Sequence[tuple[float, float]], avoidable: Sequence[tuple[float, float]]) -> float:
    e = _union_length(exposed)
    a = _union_length(_clip(avoidable, exposed))
    return 0.0 if e == 0 else a / e


def modelled_speedup(f: float, d: float, r: float, h: float) -> float:
    modelled = 1.0 - f * d * r + h
    return math.inf if modelled <= 0 else 1.0 / modelled


def _union_length(intervals: Sequence[tuple[float, float]]) -> float:
    if not intervals:
        return 0.0
    merged = _merge(intervals)
    return sum(b - a for a, b in merged)


def _merge(intervals: Sequence[tuple[float, float]]) -> list[tuple[float, float]]:
    out: list[tuple[float, float]] = []
    for a, b in sorted(intervals):
        if out and a <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], b))
        else:
            out.append((a, b))
    return out


def _clip(inner: Sequence[tuple[float, float]], outer: Sequence[tuple[float, float]]) -> list[tuple[float, float]]:
    merged = _merge(outer)
    out: list[tuple[float, float]] = []
    for a, b in inner:
        for oa, ob in merged:
            lo, hi = max(a, oa), min(b, ob)
            if hi > lo:
                out.append((lo, hi))
    return out


def git_blob_sha(repo: Path, path: str) -> str:
    """Return the pinned blob SHA-1 the R2 observations refer to."""
    out = subprocess.run(
        ["git", "-C", str(repo), "rev-parse", f"HEAD:{path}"],
        capture_output=True, text=True, check=True,
    )
    return out.stdout.strip()


def score_cohort(data: Mapping) -> dict:
    """Score a frozen activation cohort from ``--calibration-data`` JSON.

    Expected shape:
        {
          "redirect": {"runs": [{"baselineMinutes": 12, "candidateMinutes": 10}, ...]},
          "route": {"p0": 0.66, "t0": 110.5, "t1Lower": 196.8},
          "bands": [{"band": "5-10", "logSpeedRatios": [...],
                     "milestones": {"candidate": 4, "baseline": 3}}]
        }
    """
    result: dict = {}
    redirect = data.get("redirect")
    if redirect:
        runs = [PairedRun(float(r["baselineMinutes"]), float(r["candidateMinutes"])) for r in redirect.get("runs", [])]
        est = paired_benefit(runs)
        result["redirect"] = {
            "meanSaving": est.mean_saving, "lowerBound": est.lower_bound,
            "n": est.n, "eligible": est.eligible,
        }
    route = data.get("route")
    if route:
        result["route"] = {"excluded": route_excluded(float(route["p0"]), float(route["t0"]), float(route["t1Lower"]))}
    bands = data.get("bands")
    if bands:
        gates = []
        for b in bands:
            cell = DeadlineBandCell(
                band=str(b["band"]),
                log_speed_ratios=[float(x) for x in b.get("logSpeedRatios", [])],
                accept_candidate=int(b.get("milestones", {}).get("candidate", 0)),
                accept_baseline=int(b.get("milestones", {}).get("baseline", 0)),
            )
            g = deadline_band_gate(cell)
            gates.append({"band": g.band, "n": g.n, "geometricSpeedup": g.geometric_speedup,
                          "lowerBound": g.lower_bound, "milestoneNonInferior": g.milestone_non_inferior,
                          "compare": g.compare, "pass": g.ok})
        result["bands"] = gates
    return result


def _self_check() -> None:
    # Counter ordering must be numeric, never lexicographic.
    assert int("10") > int("9")
    # Redirect threshold with B=20, F=6, g=1 -> 7/26 = 26.9%.
    assert abs(redirect_threshold(6, 1, 20) - (7 / 26)) < 1e-12
    # Modelled 168h project: f=.6 d=.9 r=.8 h=.02 -> 1.70x.
    assert abs(modelled_speedup(0.6, 0.9, 0.8, 0.02) - 1.70) < 0.01
    # Pilot gate: 14 pairs never eligible even at large saving.
    small = [PairedRun(100, 80) for _ in range(14)]
    assert not paired_benefit(small).eligible
    big = [PairedRun(100, 80) for _ in range(15)]
    assert paired_benefit(big).eligible
    # Yield ceiling: baseline 0.66/110.5 ~ 0.006 meets 1/196.8 ~ 0.00508.
    assert route_excluded(0.66, 110.53, 196.77)
    # Union length counts overlap once.
    assert _union_length([(0, 10), (5, 15)]) == 15


def main(argv: Iterable[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Future-Code v4.4 companion model")
    parser.add_argument("--repo", type=Path, help="tie R2 observations to pinned Git blobs")
    parser.add_argument("--path", default="src/harness/foundry/swarm/v44/future_code_v4_4_model.py",
                        help="repo-relative path to pin (with --repo)")
    parser.add_argument("--calibration-data", type=Path, help="frozen activation cohort JSON to score")
    args = parser.parse_args(list(argv) if argv is not None else None)

    _self_check()
    if args.repo:
        sha = git_blob_sha(args.repo, args.path)
        print(json.dumps({"pinned": {"path": args.path, "blob": sha}}, indent=2))
    if args.calibration_data:
        data = json.loads(args.calibration_data.read_text())
        print(json.dumps(score_cohort(data), indent=2))
        return 0

    print("f = exposed share, d = avoidable share; removal 80%, overhead 2%")
    for f in (0.2, 0.6, 0.9):
        print(f"  f={f:.0%}  hours={168 * (1 - f * 0.9 * 0.8 + 0.02):.1f}  "
              f"speedup={modelled_speedup(f, 0.9, 0.8, 0.02):.2f}x")
    return 0


if __name__ == "__main__":
    sys.exit(main())
