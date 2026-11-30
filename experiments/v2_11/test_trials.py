import unittest
from math import inf

from trials import Arm, Pair, effects, latency_order, report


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
