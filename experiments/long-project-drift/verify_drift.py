#!/usr/bin/env python3
"""Out-of-process paired gate for the long-project drift guard.

Reads the JSON emitted by harness-runner.mjs and decides whether the treatment
arm shows a directional win with no false blocks on legitimate work. Exits 0 on
PASS, 1 on FAIL, 2 on INVALID input. No model, no network.
"""
import json
import math
import sys
from pathlib import Path
from statistics import median

FALSE_BLOCK_RATE_MAX = 0.10


def load(path: Path) -> dict:
    if not path.is_file():
        raise SystemExit(f"INVALID: missing {path}")
    data = json.loads(path.read_text())
    if data.get("schema") != 1 or data.get("kind") != "LONG_PROJECT_DRIFT_PAIRED":
        raise SystemExit("INVALID: unexpected payload")
    return data


def grouped(results):
    by = {}
    for r in results:
        by.setdefault(r["scenario"], {}).setdefault(r["arm"], []).append(r)
    return by


def paired_interval(deltas):
    """Bootstrap-free 95% interval via normal approximation on the paired
    deltas. With 5 repeats this is a heuristic bound; the exit decision also
    requires a strict majority of repeats to move in the right direction."""
    n = len(deltas)
    if n == 0:
        return (0.0, 0.0)
    mean = sum(deltas) / n
    if n < 2:
        return (mean, mean)
    var = sum((d - mean) ** 2 for d in deltas) / (n - 1)
    se = math.sqrt(var / n)
    return (mean - 1.96 * se, mean + 1.96 * se)


def main() -> int:
    path = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/long-project-drift.json")
    data = load(path)
    by = grouped(data["results"])
    lines = []
    failures = []

    for scenario, arms in sorted(by.items()):
        base = arms.get("baseline", [])
        treat = arms.get("treatment", [])
        if len(base) != len(treat) or not base:
            failures.append(f"{scenario}: unpaired repeats")
            continue
        base_sort = sorted(base, key=lambda r: r["repeat"])
        treat_sort = sorted(treat, key=lambda r: r["repeat"])
        deltas = [t["drift_actions"] - b["drift_actions"] for b, t in zip(base_sort, treat_sort)]
        lo, hi = paired_interval(deltas)
        moved = sum(1 for d in deltas if d > 0)
        base_evidence = [r["groups_to_evidence"] for r in base_sort if r["groups_to_evidence"] is not None]
        treat_evidence = [r["groups_to_evidence"] for r in treat_sort if r["groups_to_evidence"] is not None]
        line = {
            "scenario": scenario,
            "baseline_drift_actions_median": median([r["drift_actions"] for r in base_sort]),
            "treatment_drift_actions_median": median([r["drift_actions"] for r in treat_sort]),
            "paired_delta_mean": round(sum(deltas) / len(deltas), 3),
            "paired_delta_ci95": [round(lo, 3), round(hi, 3)],
            "repeats_moved_positive": moved,
            "baseline_groups_to_evidence_median": median(base_evidence) if base_evidence else None,
            "treatment_groups_to_evidence_median": median(treat_evidence) if treat_evidence else None,
        }
        # The claim being gated: the treatment executes fewer *invalid* groups
        # and reaches the first piece of objective evidence at least as soon.
        wasted = [b["executed_groups"] - t["executed_groups"] for b, t in zip(base_sort, treat_sort)]
        wasted_lo, _ = paired_interval(wasted)
        waste_moved = sum(1 for d in wasted if d > 0)
        slow = [t["groups_to_evidence"] - b["groups_to_evidence"] for b, t in zip(base_sort, treat_sort)
                if b["groups_to_evidence"] is not None and t["groups_to_evidence"] is not None]
        not_slower = all(d <= 0 for d in slow)
        completed_both = all(b["completed"] for b in base_sort) and all(t["completed"] for t in treat_sort)

        line["paired_executed_reduction_ci95"] = [round(wasted_lo, 3), round(max(wasted), 3)]
        line["repeats_wasted_run_reduced"] = waste_moved
        lines.append(line)
        if not (lo > 0):
            failures.append(f"{scenario}: paired 95% lower bound {lo:.3f} is not above baseline")
        if moved < math.ceil(len(deltas) / 2):
            failures.append(f"{scenario}: fewer than half the repeats moved toward the treatment")
        if not (wasted_lo > 0):
            failures.append(f"{scenario}: treatment does not reduce executed invalid groups (lower bound {wasted_lo:.3f})")
        if not not_slower:
            failures.append(f"{scenario}: treatment reaches evidence later than baseline on some repeat")
        if not completed_both:
            failures.append(f"{scenario}: treatment failed to complete the scenario")

    legit_by = grouped(data["legitimate"])
    false_blocks = 0
    legit_runs = 0
    for scenario, arms in legit_by.items():
        for r in arms.get("treatment", []):
            legit_runs += 1
            if r["drift_actions"] > 0:
                false_blocks += 1
    false_rate = false_blocks / legit_runs if legit_runs else 0.0

    verdict = {
        "verdict": "PASS" if not failures and false_rate <= FALSE_BLOCK_RATE_MAX else "FAIL",
        "scenarios": lines,
        "false_block_rate": round(false_rate, 4),
        "false_block_rate_max": FALSE_BLOCK_RATE_MAX,
        "failures": failures,
    }
    print(json.dumps(verdict, indent=2))
    return 0 if verdict["verdict"] == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main())
