"""Tiered gate tests: short-circuit on first failure, budget enforcement, L0-L3 order."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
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
from gates import _validate_gate_config, run_gates


def _run(*args, **kwargs):
    """run_gates leaves its log dir on disk for CLI diagnostics; tests must reclaim it."""
    report = run_gates(*args, **kwargs)
    shutil.rmtree(report["logDirectory"], ignore_errors=True)
    return report


def gate_config(tiers):
    return {"schema": 1, "tiers": tiers}


def tier(argv, timeout_ms=5000, target=None):
    row = {"argv": argv, "timeoutMs": timeout_ms}
    if target is not None:
        row["targetSeconds"] = target
    return row


class GateConfigTests(unittest.TestCase):
    def test_valid_config_and_tier_order(self):
        config = gate_config({
            "L0": tier([sys.executable, "-c", "print('lint ok')"]),
            "L1": tier([sys.executable, "-c", "print('tiny fwd/bwd ok')"]),
        })
        self.assertEqual(_validate_gate_config(config), config)

    def test_rejects_unknown_tier_and_bad_argv(self):
        bad = [
            gate_config({"L4": tier([sys.executable, "-c", "pass"])}),
            gate_config({"l0": tier([sys.executable, "-c", "pass"])}),
            gate_config({"L0": {"argv": [], "timeoutMs": 1000}}),
            gate_config({"L0": {"argv": ["relative/path.py"], "timeoutMs": 1000}}),
            gate_config({"L0": tier([sys.executable, "-c", "pass"], timeout_ms=10)}),
            gate_config({"L0": tier([sys.executable, "-c", "pass"], target=0)}),
            gate_config({"L0": tier([sys.executable, "-c", "pass"])} | {"extra": 1}),
            {"schema": 2, "tiers": {}},
        ]
        for config in bad:
            with self.subTest(config=config), self.assertRaises(ValueError):
                _validate_gate_config(config)

    def test_declaration_order_does_not_reorder_execution(self):
        # JSON object order cannot reorder tiers: execution is L0->L3 by design.
        with tempfile.TemporaryDirectory() as tmp:
            config = gate_config({
                "L1": tier([sys.executable, "-c", "print('L1')"]),
                "L0": tier([sys.executable, "-c", "print('L0')"]),
            })
            report = _run(config, tmp)
            self.assertEqual(report["verdict"], "PASS")
            self.assertEqual(report["tiersRun"], ["L0", "L1"])


class GateRunTests(unittest.TestCase):
    def test_all_pass_runs_every_tier_in_order(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = gate_config({
                "L0": tier([sys.executable, "-c", "print('L0')"]),
                "L1": tier([sys.executable, "-c", "print('L1')"]),
                "L2": tier([sys.executable, "-c", "print('L2')"]),
            })
            report = _run(config, tmp)
            self.assertEqual(report["verdict"], "PASS")
            self.assertEqual(report["tiersRun"], ["L0", "L1", "L2"])
            self.assertEqual(len(report["rows"]), 3)
            for row in report["rows"]:
                self.assertEqual(row["verdict"], "PASS")
                self.assertIsNone(row.get("error"))

    def test_l0_failure_short_circuits_l1_l2(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = gate_config({
                "L0": tier([sys.executable, "-c", "import sys; print('typo in collator'); sys.exit(1)"]),
                "L1": tier([sys.executable, "-c", "print('should never run')"]),
                "L2": tier([sys.executable, "-c", "print('should never run either')"]),
            })
            report = _run(config, tmp)
            self.assertEqual(report["verdict"], "FAIL")
            self.assertEqual(report["tiersRun"], ["L0"])
            self.assertIn("typo in collator", report["rows"][0]["diagnostic"])
            # A fast typo costs seconds, not a cold model load.
            self.assertLess(report["totalS"], 10)

    def test_l1_failure_short_circuits_l2(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = gate_config({
                "L0": tier([sys.executable, "-c", "print('L0 ok')"]),
                "L1": tier([sys.executable, "-c", "import sys; print('shape mismatch'); sys.exit(3)"]),
                "L2": tier([sys.executable, "-c", "print('never')"]),
            })
            report = _run(config, tmp)
            self.assertEqual(report["verdict"], "FAIL")
            self.assertEqual(report["tiersRun"], ["L0", "L1"])
            self.assertIn("shape mismatch", report["rows"][1]["diagnostic"])

    def test_timeout_kills_tier_and_reports_unknown(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = gate_config({
                "L0": tier([sys.executable, "-c", "import time; time.sleep(30)"], timeout_ms=500),
            })
            started = time.monotonic()
            report = _run(config, tmp)
            self.assertEqual(report["verdict"], "UNKNOWN")
            self.assertLess(time.monotonic() - started, 10, "timeout must kill promptly")

    def test_stop_after_and_only_select_tiers(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = gate_config({
                "L0": tier([sys.executable, "-c", "print('L0')"]),
                "L1": tier([sys.executable, "-c", "print('L1')"]),
            })
            self.assertEqual(_run(config, tmp, stop_after="L0")["tiersRun"], ["L0"])
            self.assertEqual(_run(config, tmp, only="L1")["tiersRun"], ["L1"])

    def test_cli_end_to_end(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "gates.json").write_text(json.dumps(gate_config({
                "L0": tier([sys.executable, "-c", "print('ruff clean')"], target=3),
            })))
            result = subprocess.run([sys.executable, str(ADAPTER / "gates.py"),
                                     "--config", str(root / "gates.json"), "--project", tmp],
                                    capture_output=True, text=True, timeout=60)
            self.assertEqual(result.returncode, 0, result.stderr)
            report = json.loads(result.stdout)
            self.addCleanup(shutil.rmtree, report["logDirectory"], ignore_errors=True)
            self.assertEqual(report["verdict"], "PASS")
            self.assertEqual(report["rows"][0]["targetS"], 3)

    def test_cli_exit_one_on_gate_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "gates.json").write_text(json.dumps(gate_config({
                "L0": tier([sys.executable, "-c", "import sys; sys.exit(1)"]),
            })))
            result = subprocess.run([sys.executable, str(ADAPTER / "gates.py"),
                                     "--config", str(root / "gates.json"), "--project", tmp],
                                    capture_output=True, text=True, timeout=60)
            self.assertEqual(result.returncode, 1)
            report = json.loads(result.stdout)
            self.addCleanup(shutil.rmtree, report["logDirectory"], ignore_errors=True)
            self.assertEqual(report["verdict"], "FAIL")


if __name__ == "__main__":
    unittest.main()
