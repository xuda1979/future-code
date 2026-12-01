"""Offline adapter tests: config audit, evidence extraction, watchdog aborts.

No model API, no GPU, no network — all failure scenarios are scripted fixtures.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest

REPO = Path(__file__).resolve().parents[2]
ADAPTER = REPO / "adapters/llm-post-training"
# Several adapter directories ship same-named modules (evidence/plan/runner/...).
# Under a single `pytest tests/` process the first one imported would otherwise be
# cached in sys.modules and shadow this adapter's own modules.
for _shared in ("evidence", "plan", "runner", "gates", "verify"):
    sys.modules.pop(_shared, None)
sys.path.insert(0, str(ADAPTER))
from evidence import deduplicate_ranks, health_receipt, parse_step_line, summarize_metrics
from plan import check_unique_output, flatten, load_yaml, read_json, validate
from runner import CircuitBreaker, supervise


def base_audit():
    return {
        "schema": 1,
        "name": "sft-qwen-smoke",
        "runConfig": "configs/sft.yaml",
        "invariants": [
            {"id": "unique-out", "rule": "unique_output_dir", "keys": ["output_dir"]},
            {"id": "bf16", "rule": "key_values", "values": {"bf16": True, "fp16": False}},
            {"id": "batch", "rule": "keys_present", "keys": ["micro_batch", "grad_accum"]},
        ],
        "smoke": {"maxSteps": 3, "evalSteps": 2, "saveSteps": 2},
        "budget": {"timeoutMs": 30000, "maxOutputBytes": 4096, "maxLogBytes": 8192},
    }


class PlanTests(unittest.TestCase):
    def test_load_yaml_nested_and_typed(self):
        text = """
# comment
model: qwen
train:
  micro_batch: 4
  grad_accum: 2
  bf16: true
lr: 1.0e-4
name: "dpo-run"
"""
        config = load_yaml(text)
        self.assertEqual(config["model"], "qwen")
        self.assertEqual(config["train"]["micro_batch"], 4)
        self.assertIs(config["train"]["bf16"], True)
        self.assertEqual(config["lr"], "1.0e-4")
        self.assertEqual(config["name"], "dpo-run")
        flat = flatten("", config, {})
        self.assertEqual(flat["train.grad_accum"], 2)

    def test_load_yaml_rejects_duplicates_and_tabs(self):
        for bad in ("key: 1\nkey: 2\n", "a:\n\tb: 1\n", "a: 1\n  b: 2\n"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                load_yaml(bad)

    def test_validate_rejects_bad_contracts(self):
        changes = [lambda a: a.update(schema=2),
                   lambda a: a.update(runConfig="../outside.yaml"),
                   lambda a: a["invariants"].append({"id": "x", "rule": "unknown_rule"}),
                   lambda a: a["budget"].update(timeoutMs=0),
                   lambda a: a["smoke"].update(maxSteps=0),
                   lambda a: a.update(name="")]
        validate(base_audit())
        for change in changes:
            audit = base_audit()
            change(audit)
            with self.subTest(audit=audit), self.assertRaises((ValueError, KeyError)):
                validate(audit)

    def test_check_unique_output_and_drift(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "configs").mkdir()
            (root / "configs/sft.yaml").write_text("output_dir: runs/qwen-v1\nbf16: true\nfp16: false\nmicro_batch: 4\ngrad_accum: 2\n")
            audit = validate(base_audit())
            result = check_unique_output(audit, root)
            self.assertEqual(result["errors"], [])
            # A completed run marker must block re-launch.
            (root / "runs/qwen-v1/.future-training-complete").parent.mkdir(parents=True)
            (root / "runs/qwen-v1/.future-training-complete").write_text("done")
            result = check_unique_output(audit, root)
            self.assertTrue(any("completed run" in e["error"] for e in result["errors"]))
            # Precision drift (fp16 sneaking back) must be caught.
            (root / "configs/sft.yaml").write_text("output_dir: runs/qwen-v2\nbf16: true\nfp16: true\nmicro_batch: 4\ngrad_accum: 2\n")
            result = check_unique_output(audit, root)
            self.assertTrue(any("fp16" in e["error"] for e in result["errors"]))

    def test_baseline_drift_invariant(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "configs").mkdir()
            (root / "configs/baseline.yaml").write_text("lr: 0.0001\nwarmup: 10\n")
            (root / "configs/sft.yaml").write_text("output_dir: runs/a\nlr: 0.0001\nwarmup: 40\n")
            audit = base_audit()
            audit["baseline"] = {"config": "configs/baseline.yaml", "overrides": {"warmup": 10}}
            audit["invariants"].append({"id": "no-drift", "rule": "no_override_baseline"})
            validate(audit)
            result = check_unique_output(audit, root)
            self.assertTrue(any("drifts from healthy baseline" in e["error"] for e in result["errors"]))


class EvidenceTests(unittest.TestCase):
    MULTI_RANK = """
[rank 0] Traceback (most recent call last):
[rank 0]   File "train.py", line 10, in <module>
[rank 0] RuntimeError: CUDA out of memory. Tried to allocate 2.00 GiB
step 5 loss=2.3 grad_norm=1.1
step 6 loss=2.1 grad_norm=0.9
[rank 1] Traceback (most recent call last):
[rank 1] RuntimeError: CUDA out of memory. Tried to allocate 2.00 GiB
[rank 2] Traceback (most recent call last):
[rank 2] RuntimeError: CUDA out of memory. Tried to allocate 2.00 GiB
"""
    JSON_LOG = """
{"step": 1, "loss": 2.5, "kl_div": 0.01, "reward": 0.1}
{"step": 2, "loss": 2.2, "kl_div": 0.02, "reward": 0.2}
{"step": 3, "loss": 2.0, "kl_div": 0.04, "reward": 0.3}
"""

    def test_rank_deduplication(self):
        result = deduplicate_ranks(self.MULTI_RANK.strip())
        self.assertEqual(result["duplicateTraces"], 2)
        self.assertIn("CUDA out of memory", result["rootCause"])
        self.assertEqual(result["ranksSeen"], ["rank 0", "rank 1", "rank 2"])
        self.assertNotIn("[rank 2]", result["rootCause"])

    def test_health_receipt_from_keyvalue_log(self):
        receipt = health_receipt(self.MULTI_RANK, ["loss", "grad_norm"])
        self.assertEqual(receipt["steps"], 2)
        self.assertEqual(receipt["metrics"]["loss"]["last"], 2.1)
        self.assertEqual(receipt["metrics"]["grad_norm"]["max"], 1.1)
        self.assertEqual(receipt["trace"]["duplicateTraces"], 2)

    def test_health_receipt_from_json_log(self):
        receipt = health_receipt(self.JSON_LOG, ["loss", "kl_div", "reward"])
        self.assertEqual(receipt["steps"], 3)
        self.assertEqual(receipt["metrics"]["kl_div"]["trend"], "up")
        self.assertEqual(receipt["metrics"]["loss"]["min"], 2.0)

    def test_parse_step_line_rejects_garbage(self):
        self.assertIsNone(parse_step_line("random text no metrics", ["loss"]))
        self.assertIsNone(parse_step_line('{"loss": "high"}', ["loss"]))
        self.assertEqual(parse_step_line("loss=1.5", ["loss"]), {"loss": 1.5})
        self.assertEqual(parse_step_line("nan garbage", ["loss"]), None)

    def test_summarize_metrics_skips_nan_and_bool(self):
        samples = [{"loss": 1.0}, {"loss": float("nan")}, {"loss": 2.0}, {"loss": True}, {"loss": 3.0}]
        receipt = summarize_metrics(samples, ["loss"])
        self.assertEqual(receipt["loss"]["last"], 3.0)
        self.assertEqual(receipt["loss"]["min"], 1.0)


class WatchdogTests(unittest.TestCase):
    def run_watchdog(self, child_code, budget=None):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            audit = base_audit()
            audit["budget"].update(budget or {})
            (root / "audit.json").write_text(json.dumps(audit))
            return subprocess.run([sys.executable, str(ADAPTER / "runner.py"),
                                   "--audit", str(root / "audit.json"), "--project", str(root),
                                   "--log", "train.log", "--argv-json", json.dumps([sys.executable, "-c", child_code])],
                                  capture_output=True, text=True, timeout=10)

    def test_cli_propagates_training_failure(self):
        result = self.run_watchdog("raise SystemExit(17)")
        receipt = json.loads(result.stdout)
        self.assertEqual(receipt["exitCode"], 17)
        self.assertEqual(result.returncode, 17)

    def test_cli_detects_nonfinite_final_metric_on_clean_child_exit(self):
        result = self.run_watchdog("print('step 1 grad_norm=nan')", {
            "metricKeys": ["grad_norm"], "breaker": {"nanInfKeys": ["grad_norm"]},
        })
        receipt = read_json(result.stdout)
        self.assertEqual(result.returncode, 1, receipt)
        self.assertEqual(receipt["verdict"], "ABORTED")
        self.assertEqual(receipt["trips"][0]["kind"], "nan_inf")
        self.assertEqual(receipt["trips"][0]["value"], "nan")

    def test_cli_reassembles_metric_split_across_reads(self):
        result = self.run_watchdog("import time\nprint('step 1 loss=', end='', flush=True)\n"
                                   "time.sleep(1.5)\nprint('nan', flush=True)",
                                   {"breaker": {"nanInfKeys": ["loss"]}})
        receipt = json.loads(result.stdout)
        self.assertEqual(result.returncode, 1, receipt)
        self.assertEqual(receipt["verdict"], "ABORTED")

    def test_breaker_trips_on_nan(self):
        breaker = CircuitBreaker({"nanInfKeys": ["loss"]})
        self.assertEqual(breaker.observe({"loss": 2.0}), [])
        trips = breaker.observe({"loss": float("nan")})
        self.assertEqual(len(trips), 1)
        self.assertEqual(trips[0]["kind"], "nan_inf")
        # Idempotent: same trip is not recorded twice.
        breaker.observe({"loss": float("nan")})
        self.assertEqual(len(breaker.trips), 1)

    def test_breaker_trips_on_spike(self):
        breaker = CircuitBreaker({"spikeKeys": ["grad_norm"], "spikeFactor": 10, "spikeWindow": 6})
        for value in (1.0, 1.1, 0.9, 1.0, 1.2):
            self.assertEqual(breaker.observe({"grad_norm": value}), [])
        trips = breaker.observe({"grad_norm": 50.0})
        self.assertEqual(trips[0]["kind"], "spike")

    def test_breaker_grad_norm_spike_needs_median_history(self):
        # A single large value with no history must NOT trip (first-step noise).
        breaker = CircuitBreaker({"spikeKeys": ["grad_norm"], "spikeFactor": 10, "spikeWindow": 6})
        self.assertEqual(breaker.observe({"grad_norm": 100.0}), [])

    def test_breaker_flatline_on_gpu_zero(self):
        breaker = CircuitBreaker({"flatlineKeys": ["gpu_util"], "flatlineZeroSteps": 3})
        breaker.observe({"gpu_util": 90.0})
        breaker.observe({"gpu_util": 0.0})
        self.assertEqual(breaker.trips, [])
        breaker.observe({"gpu_util": 0.0})
        trips = breaker.observe({"gpu_util": 0.0})
        self.assertEqual(trips[0]["kind"], "flatline")

    def test_supervise_aborts_on_nan_and_kills_tree(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "train.log"
            # Fixture job: prints healthy loss twice, then NaN, then sleeps forever.
            argv = [sys.executable, "-c",
                    "import sys,time\n"
                    "print('step 1 loss=2.0', flush=True)\n"
                    "print('step 2 loss=1.8', flush=True)\n"
                    "print('step 3 loss=nan', flush=True)\n"
                    "time.sleep(60)\n"]
            started = time.monotonic()
            result = supervise(argv, {"nanInfKeys": ["loss"]}, ["loss"], log, timeout_s=30, poll_s=0.2)
            elapsed = time.monotonic() - started
            self.assertEqual(result["verdict"], "ABORTED")
            self.assertEqual(result["trips"][0]["kind"], "nan_inf")
            self.assertLess(elapsed, 15, "abort must fire promptly, not at timeout")
            self.assertIn("step 3", log.read_text())

    def test_supervise_clean_exit(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "train.log"
            result = supervise([sys.executable, "-c", "print('step 1 loss=2.0')"], {}, ["loss"], log, timeout_s=20)
            self.assertEqual(result["verdict"], "EXIT")
            self.assertEqual(result["exitCode"], 0)
            self.assertEqual(result["trips"], [])

    def test_supervise_timeout_kills_job(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "train.log"
            argv = [sys.executable, "-c", "import time; time.sleep(60)"]
            started = time.monotonic()
            result = supervise(argv, {}, ["loss"], log, timeout_s=1.0, poll_s=0.2)
            self.assertEqual(result["verdict"], "TIMEOUT")
            self.assertLess(time.monotonic() - started, 10)


class VerifyCLITests(unittest.TestCase):
    def test_config_only_blocks_on_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "configs").mkdir()
            (root / "configs/sft.yaml").write_text("output_dir: runs/x\nfp16: true\n")
            (root / "audit.json").write_text(json.dumps(base_audit()))
            result = subprocess.run([sys.executable, str(ADAPTER / "verify.py"),
                                     "--audit", str(root / "audit.json"), "--project", str(root),
                                     "--config-only"], capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 1)
            report = json.loads(result.stdout)
            self.assertEqual(report["verdict"], "BLOCKED")

    def test_unknown_audit_is_exit_2(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "audit.json").write_text("{}")
            result = subprocess.run([sys.executable, str(ADAPTER / "verify.py"),
                                     "--audit", str(Path(tmp) / "audit.json"),
                                     "--project", tmp, "--config-only"], capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 2)


if __name__ == "__main__":
    unittest.main()
