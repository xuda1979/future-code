#!/usr/bin/env python3
"""Mandatory pre-launch smoke gate; standard library only.

Usage:
  verify.py --audit audit.json --project .
  verify.py --audit audit.json --project . --config-only

Exit 0 = safe to launch, 1 = blocked, 2 = unknown (audit/infrastructure error).
"""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import time

from plan import check_unique_output, read_json, validate
import evidence as evidence_module


def _run_smoke(audit, project):
    """Run the project's declared micro-run (max_steps=3 style) with budgets."""
    smoke = audit["smoke"]
    budget = audit["budget"]
    if "argv" not in smoke:
        return {"verdict": "SKIP", "reason": "no smoke argv declared"}
    started = time.monotonic()
    try:
        result = subprocess.run(smoke["argv"], cwd=project,
                                capture_output=True, text=True, timeout=budget["timeoutMs"] / 1000,
                                stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        return {"verdict": "FAIL", "error": "TIMEOUT",
                "receipt": evidence_module.deduplicate_ranks("", max_bytes=budget["maxLogBytes"])}
    elapsed = round(time.monotonic() - started, 3)
    output = (result.stdout or "") + (result.stderr or "")
    if len(output) > budget["maxLogBytes"]:
        output = output[-budget["maxLogBytes"]:]
    receipt = evidence_module.deduplicate_ranks(output, max_bytes=4096)
    metrics = None
    if result.returncode == 0 and "gateScript" in smoke:
        gate = subprocess.run([sys.executable, str(Path(project) / smoke["gateScript"])],
                              cwd=project, capture_output=True, text=True,
                              timeout=min(120, budget["timeoutMs"] / 1000), stdin=subprocess.DEVNULL)
        if gate.returncode != 0:
            return {"verdict": "FAIL", "error": "GATE_SCRIPT",
                    "gateOutput": (gate.stdout or gate.stderr or "")[-2048:],
                    "elapsedS": elapsed, "receipt": receipt}
        try:
            metrics = json.loads(gate.stdout) if gate.stdout.strip() else None
        except json.JSONDecodeError:
            metrics = None
    verdict = "PASS" if result.returncode == 0 else "FAIL"
    return {"verdict": verdict, "exitCode": result.returncode, "elapsedS": elapsed,
            "receipt": receipt, "metrics": metrics}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--audit", required=True)
    parser.add_argument("--project", default=".")
    parser.add_argument("--config-only", action="store_true")
    args = parser.parse_args()
    try:
        audit = validate(read_json(Path(args.audit).read_text()))
        config_check = check_unique_output(audit, args.project)
        blocked = bool(config_check["errors"])
        report = {"schema": 1, "audit": audit["name"], "configCheck": config_check}
        if args.config_only:
            report["verdict"] = "BLOCKED" if blocked else "PASS"
            print(json.dumps(report))
            return 1 if blocked else 0
        if blocked:
            report["verdict"] = "BLOCKED"
            print(json.dumps(report))
            return 1
        smoke = _run_smoke(audit, args.project)
        report["smoke"] = smoke
        report["verdict"] = "PASS" if smoke["verdict"] == "PASS" else "BLOCKED"
        print(json.dumps(report))
        return 0 if report["verdict"] == "PASS" else 1
    except Exception as error:
        print(json.dumps({"schema": 1, "verdict": "UNKNOWN", "error": f"{type(error).__name__}: {error}"}))
        return 2


if __name__ == "__main__":
    sys.exit(main())
