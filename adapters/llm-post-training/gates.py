#!/usr/bin/env python3
"""Tiered verification gates (L0-L3) over the project-neutral prepared-command engine.

Tiers kill turnaround latency by catching whole bug classes before the next,
more expensive tier runs. All commands are declared in the project's gate
config; this module contributes no domain policy and executes only declared
argv through src/harness/foundry/prepared_commands.py (budgets, deadlines,
output caps, process-tree kill).

L0  static + tokenizer        < 3s    CPU only: lint, config schema, unit tests
L1  tiny/meta forward-backward < 20s   1 GPU: 2-layer/64-dim surrogate config
L2  real-weight smoke gate     45-90s  target GPUs: max_steps=3 full weights
L3  event-driven resident run  async   supervised by runner.py circuit breaker

A failing tier short-circuits: later tiers never run, so a typo costs 3
seconds, not a full cold model load.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
from pathlib import Path
import sys
import time

from plan import read_json, relative, require, validate

CORE = Path(__file__).resolve().parents[2] / "src/harness/foundry/prepared_commands.py"
_spec = importlib.util.spec_from_file_location("future_prepared_commands", CORE)

# Load this adapter's own `evidence` sibling by path. A bare `import evidence`
# can resolve to another adapter's same-named module when several adapters are
# imported in one process (e.g. a single `pytest tests/` run).
_evidence_spec = importlib.util.spec_from_file_location(
    "llm_post_training_evidence", Path(__file__).resolve().parent / "evidence.py")
evidence_module = importlib.util.module_from_spec(_evidence_spec)
_evidence_spec.loader.exec_module(evidence_module)
_commands = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_commands)

TIERS = ("L0", "L1", "L2", "L3")


def _validate_gate_config(config):
    require(isinstance(config, dict), "gate config must be an object")
    require(set(config) <= {"schema", "project", "tiers"}, "unknown gate config fields")
    require(config.get("schema") == 1, "gate config schema must be 1")
    tiers = config.get("tiers")
    require(isinstance(tiers, dict) and 0 < len(tiers) <= 4, "invalid tiers")
    for name in tiers:
        require(name in TIERS, f"unknown tier: {name}")
    for name, tier in tiers.items():
        require(isinstance(tier, dict), f"tier {name} must be an object")
        require(set(tier) <= {"argv", "timeoutMs", "targetSeconds"}, f"unknown fields in tier {name}")
        require(isinstance(tier.get("argv"), list) and 0 < len(tier["argv"]) <= 64
                and all(isinstance(x, str) and x and "\0" not in x for x in tier["argv"]),
                f"invalid argv in tier {name}")
        require(Path(tier["argv"][0]).is_absolute(), f"tier {name} executable must be absolute")
        timeout = tier.get("timeoutMs")
        require(type(timeout) is int and 100 <= timeout <= 3_600_000, f"invalid timeout in tier {name}")
        target = tier.get("targetSeconds")
        require(target is None or type(target) is int and target > 0, f"invalid target in tier {name}")
    # Execution order is fixed by construction (L0 -> L1 -> L2 -> L3 in
    # run_gates); declaration order in the JSON cannot reorder tiers.
    return config


def run_tier(tier, name, project, deadline, log_root):
    """Run one tier's argv through the prepared-command engine with budgets.

    Each tier gets its own log directory: the engine creates step logs with
    exclusive-create, so tiers cannot share a directory.
    """
    started = time.monotonic()
    log_dir = Path(log_root) / name.lower()
    log_dir.mkdir(parents=True, exist_ok=True)
    result = _commands.run_steps(
        [{"argv": tier["argv"], "timeoutMs": tier["timeoutMs"]}],
        log_dir, {"PATH": __import__("os").environ.get("PATH", ""), "LANG": "C.UTF-8",
                  "HOME": str(log_dir), "TMPDIR": str(log_dir)},
        {"project": Path(project).resolve()}, deadline, 4 * 1024 * 1024)
    elapsed = time.monotonic() - started
    row = {"tier": name, "verdict": result["verdict"], "elapsedS": round(elapsed, 2),
           "targetS": tier.get("targetSeconds")}
    if result["verdict"] != "PASS":
        row["error"] = result.get("error")
        if result["steps"]:
            diagnostic = (Path(log_root) / name.lower() / result["steps"][0]["log"]).read_text(errors="replace")
            # Keep the rank-deduplicated root cause, not megabytes of progress bars.
            row["diagnostic"] = evidence_module.deduplicate_ranks(diagnostic, max_bytes=2048)["rootCause"][-2048:]
        else:
            row["diagnostic"] = "tier never started (deadline or setup failure)"
    return row


def run_gates(config, project, stop_after=None, only=None):
    """Run tiers in order; a failing tier short-circuits all later tiers."""
    _validate_gate_config(config)
    require(__import__("os").name == "posix", "local gates require POSIX")
    project = Path(project).resolve()
    import tempfile
    log_dir = Path(tempfile.mkdtemp(prefix="llm-gates-"))
    deadline = time.monotonic() + max(t["timeoutMs"] for t in config["tiers"].values()) / 1000 + 60
    rows = []
    verdict = "PASS"
    for name in TIERS:
        if name not in config["tiers"]:
            continue
        if only is not None and name != only:
            continue
        row = run_tier(config["tiers"][name], name, project, deadline, log_dir)
        rows.append(row)
        if row["verdict"] != "PASS":
            verdict = row["verdict"]
            break
        if stop_after is not None and name == stop_after:
            break
    total = round(sum(r["elapsedS"] for r in rows), 2)
    return {"schema": 1, "verdict": verdict, "tiersRun": [r["tier"] for r in rows],
            "rows": rows, "totalS": total, "logDirectory": str(log_dir)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, help="project gate config JSON")
    parser.add_argument("--project", default=".")
    parser.add_argument("--stop-after", choices=TIERS)
    parser.add_argument("--only", choices=TIERS)
    args = parser.parse_args()
    try:
        config = _validate_gate_config(read_json(Path(args.config).read_text()))
        if "project" in config:
            relative(config["project"])
        report = run_gates(config, args.project, args.stop_after, args.only)
        print(json.dumps(report))
        return {"PASS": 0, "FAIL": 1, "UNKNOWN": 2}[report["verdict"]]
    except Exception as error:
        print(json.dumps({"schema": 1, "verdict": "UNKNOWN", "error": f"{type(error).__name__}: {error}"}))
        return 2


if __name__ == "__main__":
    sys.exit(main())
