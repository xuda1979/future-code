"""E4 gate: tool-result distillation is env-gated, fail-safe, and byte-identical when off.

Covers the proxy-side distillation ported from the offline prototype at
experiments/token-efficiency-20261120/e4-artifacts/e4_distiller.py (measured
offline A/B @ 4d65e72: -62.0% est tokens on this corpus, 10/10 root-cause
recall, negative controls verbatim). Fixtures are loaded from the recorded
corpus (e4_corpus.json) so every assertion runs against the same bodies the
offline verdict was measured on. All assertions go through the production
build_upstream_body render path; no model API or credentials.
"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("tool_distillation_proxy", ROOT / "future_huanxin_future_proxy.py")
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)

CORPUS_PATH = ROOT / "experiments/token-efficiency-20261120/e4-artifacts/e4_corpus.json"
with open(CORPUS_PATH, encoding="utf-8") as handle:
    CORPUS = json.load(handle)
FIX = {fixture["id"]: fixture for fixture in CORPUS["fixtures"]}

READ_PATH = "/home/david/software/fc-token-efficiency/src/constants/toolLimits.ts"
READ_CONTENT = FIX["read_first"]["content"]
POINTER_SHA = re.compile(r"\[Unchanged sha256:([0-9a-f]{12}) —")


def tool_exchange(call_id, name, arguments, result_text, is_error=None):
    """A Future-Messages request body: user ask, assistant tool_use, tool_result."""
    result = {"type": "tool_result", "tool_use_id": call_id, "content": result_text}
    if is_error is not None:
        result["is_error"] = is_error
    return {
        "model": "fixture",
        "stream": False,
        "system": "Be terse.",
        "messages": [
            {"role": "user", "content": "run it"},
            {"role": "assistant", "content": [{"type": "tool_use", "id": call_id, "name": name, "input": json.loads(arguments)}]},
            {"role": "user", "content": [result]},
        ],
        "tools": [{"name": name, "description": "tool", "input_schema": {"type": "object"}}],
    }


def bash_exchange(command, result_text, is_error=None):
    return tool_exchange("toolu_1", "Bash", json.dumps({"command": command}), result_text, is_error)


def read_turns_body(content, count):
    """A body with `count` identical Read turns of `content`."""
    messages = [{"role": "user", "content": "read it"}]
    for index in range(count):
        call_id = "toolu_%d" % (index + 1)
        messages.append({"role": "assistant", "content": [{"type": "tool_use", "id": call_id, "name": "Read", "input": {"file_path": READ_PATH}}]})
        messages.append({"role": "user", "content": [{"type": "tool_result", "tool_use_id": call_id, "content": content}]})
    return {"model": "fixture", "stream": False, "system": "Be terse.", "messages": messages}


class ToolDistillationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {"FUTURE_CONFIG_DIR": self.temp.name, "HUANXIN_GLM52_RETRIES": "1"})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        self.temp.cleanup()

    def render(self, body, distill, max_input_chars=100000):
        """Run the production render path (convert + compact + optional dedup)."""
        server = SimpleNamespace(
            model_name="fixture",
            max_input_chars=max_input_chars,
            upstream_url="http://127.0.0.1:9/v1/chat/completions",
            server_is_glm52=lambda: False,
            _is_glm53=lambda: False,
        )
        env = {"HUANXIN_PROXY_DISTILL_TOOL_RESULTS": "1"} if distill else {"HUANXIN_PROXY_DISTILL_TOOL_RESULTS": ""}
        with patch.dict(os.environ, env):
            upstream_body = proxy.build_upstream_body(server, body)
        self.assertIsNotNone(upstream_body, "render must produce an upstream body")
        return upstream_body

    def tool_message(self, upstream_body, tool_call_id):
        for message in upstream_body["messages"]:
            if message.get("role") == "tool" and message.get("tool_call_id") == tool_call_id:
                return message
        raise AssertionError("no tool message for %r" % tool_call_id)

    def test_gate_off_render_is_byte_identical(self):
        # A/B gate: with the env var off the tool_result text must pass through
        # unchanged — the no-ship default leaves zero behavior difference.
        fixture = FIX["bun_test_pass"]
        body = bash_exchange(fixture["command"], fixture["content"])
        off = self.render(body, distill=False)
        self.assertEqual(self.tool_message(off, "toolu_1")["content"], fixture["content"])

    def test_bun_pass_collapses_to_one_line(self):
        fixture = FIX["bun_test_pass"]
        body = bash_exchange(fixture["command"], fixture["content"])
        on = self.render(body, distill=True)
        self.assertEqual(
            self.tool_message(on, "toolu_1")["content"],
            "EXIT 0 — bun test: 8 pass / 0 fail, 30 expect() calls, 8 tests across 1 file(s) [10.09s]",
        )

    def test_unittest_runner_pass_collapses_to_one_line(self):
        fixture = FIX["pytest_repo_pass"]
        body = bash_exchange(fixture["command"], fixture["content"])
        on = self.render(body, distill=True)
        self.assertEqual(self.tool_message(on, "toolu_1")["content"], "EXIT 0 — tests: 5 passed in 0.178s (OK)")

    def test_bun_fail_keeps_root_cause_lines(self):
        fixture = FIX["bun_test_fail"]
        body = bash_exchange(fixture["command"], fixture["content"])
        on = self.render(body, distill=True)
        content = self.tool_message(on, "toolu_1")["content"]
        self.assertNotEqual(content, fixture["content"])
        for fragment in fixture["root_cause"]:
            self.assertIn(fragment, content, "root-cause line lost: %r" % fragment)
        self.assertIn("Exit code 1", content)

    def test_pytest_fail_keeps_root_cause_lines(self):
        fixture = FIX["pytest_fail"]
        body = bash_exchange(fixture["command"], fixture["content"])
        on = self.render(body, distill=True)
        content = self.tool_message(on, "toolu_1")["content"]
        self.assertNotEqual(content, fixture["content"])
        for fragment in fixture["root_cause"]:
            self.assertIn(fragment, content, "root-cause line lost: %r" % fragment)
        self.assertIn("Exit code 1", content)

    def test_chip_pass_collapses_to_verdict_line(self):
        fixture = FIX["chip_pass"]
        body = bash_exchange(fixture["command"], fixture["content"])
        on = self.render(body, distill=True)
        content = self.tool_message(on, "toolu_1")["content"]
        self.assertTrue(
            content.startswith("EXIT 0 — chip-verification 'protocol-test': verdict PASS, 2 runs"),
            content,
        )

    def test_chip_fail_keeps_root_cause_lines(self):
        fixture = FIX["chip_fail"]
        body = bash_exchange(fixture["command"], fixture["content"])
        on = self.render(body, distill=True)
        content = self.tool_message(on, "toolu_1")["content"]
        self.assertNotEqual(content, fixture["content"])
        for fragment in fixture["root_cause"]:
            self.assertIn(fragment, content, "root-cause line lost: %r" % fragment)
        self.assertIn("Exit code 1", content)

    @staticmethod
    def _real_cli_format(fixture_id):
        """Re-render a corpus fixture the way the real CLI renders a failing
        Bash tool_result: LEADING 'Exit code N' line plus body, is_error: true
        (src/utils/toolErrors.ts getErrorParts + toolExecution.ts catch)."""
        fixture = FIX[fixture_id]
        body = fixture["content"]
        if "\nExit code 1" in body:
            body = body.rsplit("\nExit code 1", 1)[0]
        return fixture, "Exit code 1\n" + body

    def test_real_cli_bun_fail_keeps_root_cause_lines(self):
        # Regression for the live probe2 bug: the trailing-marker-only check
        # misread this real-format failing run as a pass, collapsed it to an
        # 'EXIT 0 — bun test' one-liner and dropped every root-cause line, so
        # the model compensated with extra tool calls to re-derive them.
        fixture, real = self._real_cli_format("bun_test_fail")
        body = bash_exchange(fixture["command"], real, is_error=True)
        on = self.render(body, distill=True)
        content = self.tool_message(on, "toolu_1")["content"]
        self.assertFalse(content.startswith("EXIT 0"), content)
        for fragment in fixture["root_cause"]:
            self.assertIn(fragment, content, "root-cause line lost: %r" % fragment)
        self.assertIn("Exit code 1", content)

    def test_real_cli_pytest_fail_keeps_root_cause_lines(self):
        fixture, real = self._real_cli_format("pytest_fail")
        body = bash_exchange(fixture["command"], real, is_error=True)
        on = self.render(body, distill=True)
        content = self.tool_message(on, "toolu_1")["content"]
        self.assertFalse(content.startswith("EXIT 0"), content)
        for fragment in fixture["root_cause"]:
            self.assertIn(fragment, content, "root-cause line lost: %r" % fragment)
        self.assertIn("Exit code 1", content)

    def test_real_cli_chip_fail_keeps_diagnostics(self):
        fixture, real = self._real_cli_format("chip_fail")
        body = bash_exchange(fixture["command"], real, is_error=True)
        on = self.render(body, distill=True)
        content = self.tool_message(on, "toolu_1")["content"]
        self.assertTrue(content.startswith("chip-verification 'protocol-test': verdict FAIL"), content)
        for fragment in fixture["root_cause"]:
            self.assertIn(fragment, content, "root-cause line lost: %r" % fragment)
        self.assertIn("Exit code 1", content)

    def test_markerless_chip_fail_keeps_diagnostics(self):
        # A chip report with verdict FAIL but a clean exit (no marker, no
        # is_error) must take the fail branch via its verdict, never the pass
        # one-liner: the diagnostics are the root cause.
        fixture, markerless = self._real_cli_format("chip_fail")
        body = bash_exchange(fixture["command"], markerless)
        on = self.render(body, distill=True)
        content = self.tool_message(on, "toolu_1")["content"]
        self.assertFalse(content.startswith("EXIT 0"), content)
        for fragment in fixture["root_cause"]:
            self.assertIn(fragment, content, "root-cause line lost: %r" % fragment)

    def test_is_error_without_marker_never_claims_pass(self):
        # An interrupted Bash run carries is_error: true with pass-shaped
        # output and NO exit marker. Pass one-liners must stay off: bun output
        # has no 'error:' line so it falls back verbatim; a pass-shaped pytest
        # body has no FAILURES section so it too stays verbatim; a chip report
        # keeps per-run detail instead of the EXIT 0 line.
        for fixture_id, command_override in (
            ("bun_test_pass", None),
            ("pytest_repo_pass", "python3 -m pytest tests/correctness/test_token_telemetry.py"),
            ("chip_pass", None),
        ):
            fixture = FIX[fixture_id]
            command = command_override or fixture["command"]
            body = bash_exchange(command, fixture["content"], is_error=True)
            on = self.render(body, distill=True)
            content = self.tool_message(on, "toolu_1")["content"]
            self.assertFalse(content.startswith("EXIT 0"), (fixture_id, content))
            if fixture_id != "chip_pass":
                self.assertEqual(content, fixture["content"], fixture_id)

    def test_unrecognized_commands_pass_through_verbatim(self):
        # Negative control: grep output and unknown commands are never touched.
        for fixture_id in ("grep_requested", "unknown_cmd_pass"):
            fixture = FIX[fixture_id]
            body = bash_exchange(fixture["command"], fixture["content"])
            on = self.render(body, distill=True)
            self.assertEqual(self.tool_message(on, "toolu_1")["content"], fixture["content"], fixture_id)

    def test_repeat_read_collapses_to_pointer(self):
        body = read_turns_body(READ_CONTENT, count=2)
        on = self.render(body, distill=True)
        self.assertEqual(self.tool_message(on, "toolu_1")["content"], READ_CONTENT)
        second = self.tool_message(on, "toolu_2")["content"]
        self.assertTrue(second.startswith("[Unchanged sha256:"), second)
        self.assertIn(READ_PATH, second)
        self.assertIn("already in context above]", second)

    def test_changed_read_stays_verbatim(self):
        changed = READ_CONTENT + "\n// edited after the first read\n"
        messages = [
            {"role": "user", "content": "read it"},
            {"role": "assistant", "content": [{"type": "tool_use", "id": "toolu_1", "name": "Read", "input": {"file_path": READ_PATH}}]},
            {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_1", "content": READ_CONTENT}]},
            {"role": "assistant", "content": [{"type": "tool_use", "id": "toolu_2", "name": "Read", "input": {"file_path": READ_PATH}}]},
            {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_2", "content": changed}]},
        ]
        body = {"model": "fixture", "stream": False, "system": "Be terse.", "messages": messages}
        on = self.render(body, distill=True)
        self.assertEqual(self.tool_message(on, "toolu_1")["content"], READ_CONTENT)
        self.assertEqual(self.tool_message(on, "toolu_2")["content"], changed)

    def test_dedup_requires_distill_gate(self):
        # Read dedup rides the same env gate: off means fully verbatim.
        body = read_turns_body(READ_CONTENT, count=2)
        off = self.render(body, distill=False)
        self.assertEqual(self.tool_message(off, "toolu_2")["content"], READ_CONTENT)

    def test_unmatched_tool_use_id_falls_back_verbatim(self):
        # Fail-safe: a tool_result whose id has no assistant tool_use (e.g. a
        # client that skipped the call block) must render verbatim.
        fixture = FIX["bun_test_pass"]
        body = {
            "model": "fixture",
            "stream": False,
            "system": "Be terse.",
            "messages": [
                {"role": "user", "content": "run it"},
                {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_missing", "content": fixture["content"]}]},
            ],
        }
        on = self.render(body, distill=True)
        self.assertEqual(self.tool_message(on, "toolu_missing")["content"], fixture["content"])

    def test_compaction_eviction_leaves_no_dangling_pointer(self):
        # Force compaction with a tight budget so the OLDEST Read turn is
        # evicted (short contents never qualify for middle-trim, so the
        # compactor evicts whole turns). The remaining reads must dedup only
        # against a verbatim copy still present in the final list — never a
        # pointer to the evicted result.
        content = "line of demo file content\n" * 12  # 300 chars, < 1000 trim floor
        body = read_turns_body(content, count=3)
        total = sum(proxy.message_text_len(m) for m in proxy.convert_messages(body))
        # A turn is ~content + tool_call JSON; a budget of total - 300 is still
        # over the pre-compaction total but under it after ONE eviction.
        on = self.render(body, distill=True, max_input_chars=total - 300)
        notes = [m for m in on["messages"] if m.get("role") == "user" and "Context trimmed" in str(m.get("content"))]
        self.assertEqual(len(notes), 1, "compaction must evict exactly the oldest turn")
        tools = [m for m in on["messages"] if m.get("role") == "tool"]
        self.assertEqual(len(tools), 2, "two Read results must survive the eviction")
        self.assertEqual(tools[0]["content"], content, "first surviving Read must stay verbatim")
        match = POINTER_SHA.search(tools[1]["content"])
        self.assertIsNotNone(match, "second surviving Read must collapse to a pointer")
        self.assertEqual(match.group(1), hashlib.sha256(content.encode()).hexdigest()[:12],
                         "pointer must reference the verbatim copy still in the list")


if __name__ == "__main__":
    unittest.main()
