"""v4.4 companion model parity tests (M0 exit gate).

Mirrors src/harness/foundry/swarm/v44/future_code_v4_4_model.py so the Python
and TypeScript definitions of redirect benefit, pilot pruning, yield ceiling and
per-band deadline gates cannot drift.
"""
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[2]
_MODEL = _ROOT / "src/harness/foundry/swarm/v44/future_code_v4_4_model.py"


def _load():
    import sys
    spec = importlib.util.spec_from_file_location("fc_v44_model", _MODEL)
    mod = importlib.util.module_from_spec(spec)
    # Register before exec so dataclass field resolution can find __dict__.
    sys.modules["fc_v44_model"] = mod
    spec.loader.exec_module(mod)
    return mod


class V44ModelTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.m = _load()

    def test_redirect_threshold(self):
        # p*B > (1-p)*F + g with B=20,F=6,g=1 -> 7/26.
        self.assertAlmostEqual(self.m.redirect_threshold(6, 1, 20), 7 / 26)
        self.assertAlmostEqual(self.m.redirect_threshold(60, 1, 20), 61 / 80)

    def test_redirect_net_sign_matches_threshold(self):
        p = self.m.redirect_threshold(6, 1, 20)
        self.assertGreater(self.m.redirect_net(p + 0.05, 20, 6, 1), 0)
        self.assertLess(self.m.redirect_net(p - 0.05, 20, 6, 1), 0)

    def test_pilot_gate(self):
        small = [self.m.PairedRun(100, 80) for _ in range(self.m.MIN_PILOT_PAIRS - 1)]
        self.assertFalse(self.m.paired_benefit(small).eligible)
        big = [self.m.PairedRun(100, 80) for _ in range(self.m.MIN_PILOT_PAIRS)]
        self.assertTrue(self.m.paired_benefit(big).eligible)

    def test_route_exclusion(self):
        self.assertTrue(self.m.route_excluded(2 / 3, 110.53, 196.77))

    def test_band_gate_pairs_milestone(self):
        cell = self.m.DeadlineBandCell("5-10", [0.2] * 20, accept_candidate=5, accept_baseline=4)
        self.assertTrue(self.m.deadline_band_gate(cell).ok)
        regressed = self.m.DeadlineBandCell("5-10", [0.2] * 20, accept_candidate=3, accept_baseline=5)
        gate = self.m.deadline_band_gate(regressed)
        self.assertFalse(gate.milestone_non_inferior)
        self.assertFalse(gate.ok)

    def test_modelled_speedup_table(self):
        self.assertAlmostEqual(self.m.modelled_speedup(0.6, 0.9, 0.8, 0.02), 1.70, places=2)

    def test_cli_calibration_data(self):
        payload = {
            "redirect": {"runs": [{"baselineMinutes": 20, "candidateMinutes": 14}] * 15},
            "route": {"p0": 0.66, "t0": 110.53, "t1Lower": 196.77},
            "bands": [{"band": "5-10", "logSpeedRatios": [0.2] * 20,
                       "milestones": {"candidate": 5, "baseline": 4}}],
        }
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as fh:
            json.dump(payload, fh)
            path = fh.name
        try:
            import subprocess
            out = subprocess.run(["python3", str(_MODEL), "--calibration-data", path],
                                 capture_output=True, text=True, check=True)
            parsed = json.loads(out.stdout)
            self.assertTrue(parsed["redirect"]["eligible"])
            self.assertTrue(parsed["route"]["excluded"])
            self.assertTrue(parsed["bands"][0]["pass"])
        finally:
            Path(path).unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
