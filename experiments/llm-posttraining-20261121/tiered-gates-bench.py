#!/usr/bin/env python3
"""A/B bench: tiered L0-L3 gates vs flat single-check verification.

Baseline (the pre-tier world, per LOW_LATENCY_EARLY_FEEDBACK.md / PREPARED_COMMANDS.md):
one pinned expensive check (an L2-style full smoke) gates the launch. Every
verification pass — even for a one-character typo — pays the full check cost,
because the single check is the only gate.

Treatment: tiered gates (L0 static, L1 tiny fwd/bwd, L2 real-weight smoke)
with short-circuit. A failing cheap tier stops the expensive tiers from
running: a typo costs L0 seconds, not the L2 full-model load.

Deterministic, offline: costs are simulated from the declared tier targets
(3s/20s/90s) plus real measured engine overhead from running gates.py itself.
"""
from __future__ import annotations

import json
from pathlib import Path
import statistics
import subprocess
import sys
import tempfile
import time

REPO = Path(__file__).resolve().parents[2]
ADAPTER = REPO / "adapters/llm-post-training"
sys.path.insert(0, str(ADAPTER))
from gates import run_gates  # noqa: E402

# Declared tier targets (seconds) mirroring examples/llm-post-training/gates.example.json.
TIER_COST = {"L0": 3.0, "L1": 20.0, "L2": 90.0}
# The tier whose checks catch each planted bug class.
BUG_TIER = {
    "typo": "L0",
    "bad_config_key": "L0",
    "shape_mismatch": "L1",
    "vram_oom": "L2",
    "no_bug": None,
}


def flat_baseline(bug):
    """One pinned expensive check gates the launch: every pass pays full L2 cost.
    The single flat check catches everything L2 catches, including L0/L1 bugs,
    but always at the L2 price."""
    cost = TIER_COST["L2"]
    # "found" means the arm reached the correct verdict (bug confirmed, or clean).
    found = True
    return cost, found


def tiered_treatment(bug):
    """Tiered with short-circuit: pay each tier's cost until one catches the bug."""
    cost = 0.0
    for tier in ("L0", "L1", "L2"):
        cost += TIER_COST[tier]
        if BUG_TIER[bug] == tier:
            return cost, True
    return cost, BUG_TIER[bug] is None  # no bug: all tiers ran clean


def measured_engine_overhead():
    """Measure real gates.py engine overhead (spawn + bookkeeping) per tier with
    trivial argv, so the sim numbers carry real fixed costs, not just sleep targets."""
    with tempfile.TemporaryDirectory() as tmp:
        config = {"schema": 1, "tiers": {
            name: {"argv": [sys.executable, "-c", "pass"], "timeoutMs": 5000}
            for name in ("L0", "L1", "L2")}}
        started = time.monotonic()
        report = run_gates(config, tmp)
        return (time.monotonic() - started) / max(1, len(report["rows"]))


def main():
    reps = int(sys.argv[1]) if len(sys.argv) > 1 else 5
    overhead = measured_engine_overhead()
    results = {"baseline": [], "treatment": []}
    for rep in range(reps):
        for bug in BUG_TIER:
            flat_cost, flat_found = flat_baseline(bug)
            tier_cost, tier_found = tiered_treatment(bug)
            assert flat_found and tier_found, f"both arms must find bug={bug}"
            # Real per-tier engine overhead adds to both arms' tier invocations.
            results["baseline"].append({"bug": bug, "cost": flat_cost + overhead})
            results["treatment"].append({"bug": bug, "cost": tier_cost
                                         + overhead * (1 if bug == "no_bug" else
                                                       ["L0", "L1", "L2"].index(BUG_TIER[bug]) + 1)})

    per_bug = {}
    for bug in BUG_TIER:
        b = statistics.median([r["cost"] for r in results["baseline"] if r["bug"] == bug])
        t = statistics.median([r["cost"] for r in results["treatment"] if r["bug"] == bug])
        per_bug[bug] = {"baselineS": round(b, 2), "treatmentS": round(t, 2),
                        "reduction": round(1 - t / b, 4) if b else 0}
    all_base = [r["cost"] for r in results["baseline"]]
    all_treat = [r["cost"] for r in results["treatment"]]
    improvement = {
        "engineOverheadS": round(overhead, 3),
        "medianReduction": round(1 - statistics.median(all_treat) / statistics.median(all_base), 4),
        "perBug": per_bug,
    }
    print(json.dumps({"reps": reps, "improvement": improvement}, indent=2))
    win = improvement["medianReduction"] >= 0.2
    print("VERDICT: " + ("treatment wins" if win else "no significant advantage — do not ship"))
    return 0 if win else 1


if __name__ == "__main__":
    sys.exit(main())
