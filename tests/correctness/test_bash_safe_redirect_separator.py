"""Regression: a safe `2>/dev/null` redirect abutting a command separator must
not downgrade a read-only command out of the concurrency-safe class.

Defect (found 2026-12-18 in live session transcripts): stripSafeRedirections
only stripped safe redirects when followed by whitespace/end-of-string, so
`cat f 2>/dev/null; echo hi` kept its `>` and validateRedirections returned
"ask". That classified a read-only compound command as exclusive, which both
serialized it and let an ordinary exit-1 cancel unrelated parallel read-only
siblings ("Cancelled: parallel tool call ... errored").

The probe runs under bun (repo toolchain) so the real production validator
loads natively; no mocks of the classification logic.
"""
import json
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[2]
PROBE = ROOT / "tests/correctness/fixtures/bash-safe-redirect-probe.mjs"


def run_probe():
    out = subprocess.run(
        ["bun", str(PROBE)],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        timeout=120,
    )
    if out.returncode != 0:
        raise AssertionError("probe failed: %s\n%s" % (out.returncode, out.stderr[-2000:]))
    return {r["command"]: r for r in json.loads(out.stdout)["results"]}


class BashSafeRedirectSeparatorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.results = run_probe()

    def test_safe_redirect_before_separator_is_allowed(self):
        positives = [
            "cat a.json 2>/dev/null; echo hi",
            "cat a.json 2>/dev/null;echo hi",
            "cat a.json 2>/dev/null || true",
            "cat a.json 2>/dev/null|grep x",
            "cat a.json 2>/dev/null && echo hi",
            "cat a.json 2>/dev/null",
            "ls 2>/dev/null; pwd 2>/dev/null",
            "grep -n x f 2>/dev/null; echo done",
        ]
        for command in positives:
            with self.subTest(command=command):
                self.assertTrue(
                    self.results[command]["allowed"],
                    "%r classified %r, expected allow" % (command, self.results[command]["behavior"]),
                )

    def test_security_negatives_still_blocked(self):
        negatives = [
            "echo hi > /dev/nullo",
            "echo hi > /dev/null.py",
            "echo hi > /dev/null*",
            "echo hi > /tmp/real.txt; cat f",
            "rm -rf /tmp/x 2>/dev/null; echo",
            "cat a.json 2>/dev/null > /tmp/out",
            "echo hi 2>/dev/null >> /tmp/log",
            "curl http://x 2>/dev/null; echo",
        ]
        for command in negatives:
            with self.subTest(command=command):
                self.assertFalse(
                    self.results[command]["allowed"],
                    "%r classified allow; a real write must not be read-only-safe" % command,
                )


if __name__ == "__main__":
    unittest.main()
