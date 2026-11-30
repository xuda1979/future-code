from dataclasses import asdict, replace
from hashlib import sha256
import json
import unittest
from math import inf

from trials import Arm, Assignment, Cohort, Pair, effects, latency_order, observations, report


class TrialScoreTest(unittest.TestCase):
    def test_early_root_failure_does_not_win_by_leaving_early(self):
        accepted = Arm(True, 6_000_000, ('m1', 'm2'), ('mod',))
        partial = Arm(False, None, ('m1',), ())
        pair = Pair('project-1', 'long', 7_200_000, ('m1', 'm2'), ('mod',), accepted, partial)
        self.assertEqual(partial.charged_ms(pair.deadline_ms), 7_200_000)
        self.assertEqual(latency_order(pair), inf)
        self.assertAlmostEqual(effects([pair])["throughput_ratio"], 5 / 12)
        self.assertIsNone(report([pair])["cluster_bootstrap"]["throughput_lower_95"])

    def test_candidates_cannot_count_new_milestones_or_failed_root_time(self):
        base = Arm(True, 300_000, ('m1',), ())
        for candidate in (Arm(True, 300_000, ('m2',), ()), Arm(False, 10, ('m1',), ())):
            with self.assertRaises(ValueError):
                Pair('project-1', 'short', 300_000, ('m1',), ('mod',), base, candidate)

    def cohort(self):
        assignments = [Assignment(f"project-{i}", f"stratum-{i // 60}", 600_000, ("m1",), ("mod",))
                       for i in range(180)]
        pins = {"baseline": {"revision": "a" * 40, "profile_sha256": "b" * 64},
                "candidate": {"revision": "a" * 40, "profile_sha256": "c" * 64}}
        plan = json.dumps({"schema": 1, **pins, "pairs": [asdict(row) for row in assignments]}).encode()
        rows = [{**asdict(row), "baseline": asdict(Arm(True, 540_000, ("m1",), ("mod",))),
                 "candidate": asdict(Arm(True, 330_000, ("m1",), ()))} for row in assignments]
        digest = sha256(plan).hexdigest()
        return plan, {"cohort_sha256": digest, **pins, "pairs": rows}, digest

    def test_confirm_scores_a_fixed_cohort_with_named_strata(self):
        plan, data, digest = self.cohort()
        frozen = Cohort.load(plan, digest)
        matched = observations(json.dumps(data).encode(), frozen)
        result = report(list(reversed(matched)), cohort=frozen, draws=1000)
        self.assertEqual(result["completion"]["completion"], "PASS")
        self.assertEqual([row["stratum"] for row in result["completion"]["strata"]],
                         ["stratum-0", "stratum-1", "stratum-2"])
        self.assertEqual(result["completion"]["preregistration"]["sha256"], digest)
        self.assertGreater(result["cluster_bootstrap"]["throughput_lower_95"], 1.5)

    def test_confirm_rejects_plan_alteration_omitted_pairs_and_arm_drift(self):
        plan, data, digest = self.cohort()
        with self.assertRaisesRegex(ValueError, "preregistered before confirmation"):
            Cohort.load(plan + b" ", digest)
        frozen = Cohort.load(plan, digest)
        matched = observations(json.dumps(data).encode(), frozen)
        for altered in (matched[:-1], [replace(matched[0], deadline_ms=601_000), *matched[1:]],
                        [matched[0], *matched[:-1]]):
            with self.assertRaisesRegex(ValueError, "must match every preregistered"):
                report(altered, cohort=frozen)
        data["candidate"]["profile_sha256"] = "d" * 64
        with self.assertRaisesRegex(ValueError, "Observed arms must match"):
            observations(json.dumps(data).encode(), frozen)
