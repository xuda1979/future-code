import unittest
from fractions import Fraction as F

from completion_gates import (Stratum, binomial_cdf, completion_gate, harm_cap,
                              joint_power, net_bounds, POOLED_HARM, LOCAL_HARM)


class CompletionGatesTest(unittest.TestCase):
    def test_reference_bounds(self):
        examples = [(59, 0, 0, .048495, .001997), (60, 1, 0, .191553, .013777),
                    (60, 1, 20, .000128, .013777), (60, 2, 20, .000199, .053045)]
        for n, h, b, net, raw in examples:
            lo, hi = net_bounds(Stratum(n, h, b), tolerance=F(1, 10**8))
            self.assertLessEqual(hi - lo, F(1, 10**8))
            self.assertAlmostEqual(float(hi), net, places=6)
            self.assertAlmostEqual(float(binomial_cdf(n, h, POOLED_HARM)), raw, places=6)

    def test_joint_power(self):
        for n, expected, pooled, local in [(60, .77698476, 11, 4), (72, .83826521, 14, 5), (90, .90573413, 18, 7)]:
            self.assertEqual(harm_cap(3*n, POOLED_HARM, heterogeneous=True), pooled)
            self.assertEqual(harm_cap(n, LOCAL_HARM), local)
            self.assertAlmostEqual(float(joint_power([(n, F('.03'), F('.15'))]*3)), expected, places=7)
        self.assertAlmostEqual(float(joint_power([(60, F(p), F('.15')) for p in ('.015', '.03', '.055')])),
                               .61879393, places=7)

    def test_pool_and_stratum_gates(self):
        self.assertEqual(completion_gate([Stratum(60, 2, 20)] * 3)["completion"], "PASS")
        self.assertEqual(completion_gate([Stratum(60, 4, 20)] * 3)["completion"], "HOLD")
        self.assertEqual(completion_gate([Stratum(60, 5, 20), Stratum(60, 2, 20), Stratum(60, 2, 20)])["completion"], "HOLD")
        self.assertEqual(completion_gate([Stratum(60, 1, 0), Stratum(60, 2, 20), Stratum(60, 2, 20)])["completion"], "HOLD")

    def test_risk_difference_endpoints(self):
        self.assertEqual(net_bounds(Stratum(8, 3, 2), F(1)), (F(0), F(0)))
        self.assertEqual(net_bounds(Stratum(8, 3, 2), F(-1)), (F(1), F(1)))


if __name__ == "__main__":
    unittest.main()
