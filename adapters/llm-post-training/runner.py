#!/usr/bin/env python3
"""Resident watchdog: supervise a training job out-of-band and auto-abort on pathology.

Event-driven (L3): the caller blocks in wait() and is woken ONLY on milestone,
circuit-breaker trip, or exit — zero polling turns. The abort conditions are
declared in the project audit config; this module implements the generic
mechanics (rolling median, breach counting, process-tree kill, snapshot).
"""
from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import signal
import subprocess
import sys
import threading
import time

import evidence as evidence_module
from plan import read_json, require, validate


class CircuitBreaker:
    """Generic threshold monitors; all thresholds are caller-declared."""

    def __init__(self, config):
        require(isinstance(config, dict), "breaker config must be an object")
        self.nan_keys = config.get("nanInfKeys", [])
        self.spike_keys = config.get("spikeKeys", [])
        self.spike_factor = config.get("spikeFactor", 10.0)
        self.spike_window = config.get("spikeWindow", 20)
        self.flatline_keys = config.get("flatlineKeys", [])
        self.flatline_zero_steps = config.get("flatlineZeroSteps", 10)
        self.history = {}
        self.trips = []

    def observe(self, sample):
        """Feed one step sample; return a list of trip records (empty = healthy)."""
        require(isinstance(sample, dict), "sample must be an object")
        for key in self.nan_keys:
            value = sample.get(key)
            if isinstance(value, float) and (value != value or value in (float("inf"), float("-inf"))):
                self._trip(key, "nan_inf", value)
        for key in self.spike_keys:
            value = sample.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                window = self.history.setdefault(key, [])
                window.append(float(value))
                del window[:-self.spike_window]
                if len(window) >= max(4, self.spike_window // 2):
                    import statistics
                    median = statistics.median(window[:-1])
                    if median > 0 and window[-1] > self.spike_factor * median:
                        self._trip(key, "spike", window[-1])
        for key in self.flatline_keys:
            value = sample.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                window = self.history.setdefault(key, [])
                window.append(float(value))
                if len(window) > self.flatline_zero_steps:
                    del window[:-self.flatline_zero_steps]
                if len(window) >= self.flatline_zero_steps and all(v == 0 for v in window):
                    self._trip(key, "flatline", 0.0)
        return self.trips

    def _trip(self, key, kind, value):
        if any(t["key"] == key and t["kind"] == kind for t in self.trips):
            return
        if isinstance(value, float) and not math.isfinite(value):
            value = str(value)
        self.trips.append({"key": key, "kind": kind, "value": value, "at": time.time()})


def _kill_tree(pid):
    """Kill the process group when the job was started in its own group."""
    try:
        os.killpg(os.getpgid(pid), signal.SIGKILL)
        return "killed_process_group"
    except (ProcessLookupError, PermissionError, OSError):
        pass
    try:
        os.kill(pid, signal.SIGKILL)
        return "killed_pid"
    except (ProcessLookupError, OSError):
        return "already_exited"


def supervise(argv, breaker_config, metric_keys, output_path, timeout_s, poll_s=1.0, env=None):
    """Run argv in a new process group; watch its log; abort on breaker trips."""
    require(isinstance(argv, list) and argv, "argv is required")
    output = Path(output_path)
    output.parent.mkdir(parents=True, exist_ok=True)
    breaker = CircuitBreaker(breaker_config)
    started = time.monotonic()
    with output.open("w") as log:
        child = subprocess.Popen(argv, stdout=log, stderr=subprocess.STDOUT,
                                 stdin=subprocess.DEVNULL, start_new_session=True, env=env)
        tail_bytes = 0
        incomplete_line = b""
        while True:
            code = child.poll()
            elapsed = time.monotonic() - started
            # Drain the trainer's last metrics before interpreting its exit.
            # Writes can split one metric across multiple reads.
            size = output.stat().st_size
            if size > tail_bytes or (code is not None and incomplete_line):
                with output.open("rb") as handle:
                    handle.seek(tail_bytes)
                    chunk = handle.read(size - tail_bytes)
                tail_bytes += len(chunk)
                lines = (incomplete_line + chunk).split(b"\n")
                incomplete_line = lines.pop() if code is None else b""
                for line in lines:
                    record = evidence_module.parse_step_line(line.decode("utf-8", errors="replace"), metric_keys)
                    if record:
                        breaker.observe(record)
            if breaker.trips:
                how = _kill_tree(child.pid) if code is None else "already_exited"
                child.wait(timeout=10)
                return {"verdict": "ABORTED", "elapsedS": round(elapsed, 1),
                        "trips": breaker.trips, "abort": how}
            if code is not None:
                return {"verdict": "EXIT", "exitCode": code, "elapsedS": round(elapsed, 1), "trips": breaker.trips}
            if elapsed >= timeout_s:
                how = _kill_tree(child.pid)
                child.wait(timeout=10)
                return {"verdict": "TIMEOUT", "elapsedS": round(elapsed, 1), "trips": breaker.trips, "abort": how}
            time.sleep(poll_s)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--audit", required=True)
    parser.add_argument("--project", default=".")
    parser.add_argument("--argv-json", required=True, help="JSON list: command to supervise")
    parser.add_argument("--log", required=True)
    parser.add_argument("--timeout-s", type=float, default=3600.0)
    args = parser.parse_args()
    try:
        audit = validate(read_json(Path(args.audit).read_text()))
        argv = json.loads(args.argv_json)
        breaker = audit["budget"].get("breaker", {})
        metric_keys = audit["budget"].get("metricKeys", ["loss"])
        result = supervise(argv, breaker, metric_keys, Path(args.project) / args.log, args.timeout_s)
        log_text = (Path(args.project) / args.log).read_text(errors="replace")
        result["health"] = evidence_module.health_receipt(log_text, metric_keys, max_bytes=4096)
        print(json.dumps(result, allow_nan=False))
        if result["verdict"] == "EXIT":
            code = result["exitCode"]
            return code if code >= 0 else 128 - code
        return {"ABORTED": 1, "TIMEOUT": 2}[result["verdict"]]
    except Exception as error:
        print(json.dumps({"schema": 1, "verdict": "UNKNOWN", "error": f"{type(error).__name__}: {error}"}))
        return 2


if __name__ == "__main__":
    sys.exit(main())
