"""Regression gate: GLM-5.2/5.3 targets get an input budget sized to their
prompt+output window instead of the proxy-wide 24000-char default.

Context (weight-space-programming stuck loop, 2026-12-03): the DeepSeek fix
(09a21b1) bumped ONLY DeepSeek-family targets; GLM 5.2/5.3 share a
prompt+output context window (131072 / 202752 tokens) enforced by the window
policy, so a tool-heavy GLM session scales toward the window long before the
proxy-wide 24000-char default. compact_messages then evicted the OLDEST
complete tool turn on every request ("Context trimmed by local Huanxin proxy")
— the exact mechanism that looped weight-space — while the window policy
assumed the prompt correctly fits the full window.

Gate contract:
  - GLM-5.2 / GLM-5.3 target at the 24000 default budget + no env override ->
    budget defaults to the window in chars (~3.5 chars/token); a 50K-char tool
    body passes through un-trimmed.
  - HUANXIN_GLM52_MAX_INPUT_CHARS / HUANXIN_GLM53_MAX_INPUT_CHARS overrides
    are honored (both up and down).
  - An explicit --max-input-chars (> 24000) on a GLM server is kept: a body
    that fits the explicit cap's successor but not the cap still compacts.
  - Non-GLM, non-DeepSeek targets keep the small default: same body compacts.
"""
import importlib.util
import json
import os
import ssl
import tempfile
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("glm_budget_proxy", ROOT / "future_huanxin_future_proxy.py")
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)


class CapturingUpstream(BaseHTTPRequestHandler):
    """Buffered OpenAI-style upstream that records every request body."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.captured.append(body)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        payload = {
            "id": "chatcmpl-glm",
            "object": "chat.completion",
            "created": 1,
            "model": "glm5.2",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 2},
        }
        self.wfile.write(json.dumps(payload).encode())


class QuietBridge(proxy.Handler):
    def log_message(self, *args):
        pass


class GLMInputBudgetTests(unittest.TestCase):
    def setUp(self):
        self.servers = []
        self.temp = tempfile.TemporaryDirectory()
        self.env = patch.dict(
            os.environ,
            {
                "FUTURE_CONFIG_DIR": self.temp.name,
                "HUANXIN_GLM52_RETRIES": "1",
                "HUANXIN_PROXY_DISTILL_TOOL_RESULTS": "0",
            },
        )
        self.env.start()

    def tearDown(self):
        for server, thread in self.servers:
            server.shutdown()
            server.server_close()
            thread.join(2)
        self.env.stop()
        self.temp.cleanup()

    def start_server(self, handler):
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        server.captured = []
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        self.servers.append((server, thread))
        return server

    def bridge_for(self, upstream, model_name="glm5.2", max_input_chars=24000):
        bridge = self.start_server(QuietBridge)
        bridge.upstream_url = "http://127.0.0.1:%d/v1/chat/completions" % upstream.server_port
        bridge.upstream_token = "Bearer fixture"
        bridge.model_name = model_name
        bridge.appcode = ""
        bridge.max_input_chars = max_input_chars
        bridge.insecure = False
        bridge.verify_context = ssl._create_unverified_context()
        return bridge

    def post(self, bridge, body):
        request = urllib.request.Request(
            "http://127.0.0.1:%d/v1/messages" % bridge.server_port,
            data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=4) as response:
            return response.read().decode()

    def tool_body(self, model="glm5.2", tool_output_chars=50000):
        """Tool-heavy turn whose text content alone exceeds the GLM 24000-char
        default but sits well under the window-derived budgets (~458752 for
        glm52, ~709632 for glm53)."""
        tool_result_text = "B" * tool_output_chars
        return {
            "model": model,
            "max_tokens": 4096,
            "stream": False,
            "messages": [
                {"role": "user", "content": [{"type": "text", "text": "initial instruction continues"}]},
                {
                    "role": "assistant",
                    "content": [
                        {"type": "text", "text": "Steering the session."},
                        {"type": "tool_use", "id": "toolu_1", "name": "Bash", "input": {"command": "make -j8 build/test && echo done"}},
                    ],
                },
                {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_1", "content": tool_result_text}]},
                {"role": "assistant", "content": [{"type": "text", "text": "Continue working."}]},
            ],
        }

    def serialized(self, body):
        return json.dumps(body["messages"])

    def _pop_glm_budget_envs(self):
        os.environ.pop("HUANXIN_GLM52_MAX_INPUT_CHARS", None)
        os.environ.pop("HUANXIN_GLM53_MAX_INPUT_CHARS", None)

    def test_glm52_default_budget_no_compaction(self):
        """GLM-5.2 at the 24000 default, no env override -> budget defaults to
        the 131072-token window in chars and a 50K-char tool turn passes
        through untouched."""
        upstream = self.start_server(CapturingUpstream)
        bridge = self.bridge_for(upstream, model_name="glm5.2", max_input_chars=24000)
        with patch.dict(os.environ, {}, clear=False):
            self._pop_glm_budget_envs()
            self.post(bridge, self.tool_body())
        self.assertEqual(len(upstream.captured), 1)
        messages = json.loads(self.serialized(upstream.captured[0]))
        self.assertEqual(len(messages), 4, "no tool turn may be evicted")
        tool_results = [m for m in messages if m.get("role") == "tool"]
        self.assertEqual(len(tool_results), 1)
        self.assertEqual(tool_results[0]["content"], "B" * 50000, "tool result must survive byte-for-byte")
        self.assertNotIn("local Huanxin proxy", self.serialized(upstream.captured[0]))

    def test_glm53_default_budget_no_compaction(self):
        """GLM-5.3 keeps its larger 202752-token window: same body passes."""
        upstream = self.start_server(CapturingUpstream)
        bridge = self.bridge_for(upstream, model_name="glm5.3", max_input_chars=24000)
        with patch.dict(os.environ, {}, clear=False):
            self._pop_glm_budget_envs()
            self.post(bridge, self.tool_body(model="glm5.3"))
        self.assertEqual(len(upstream.captured), 1)
        tool_results = [m for m in json.loads(self.serialized(upstream.captured[0])) if m.get("role") == "tool"]
        self.assertEqual(len(tool_results), 1)
        self.assertEqual(tool_results[0]["content"], "B" * 50000)
        self.assertNotIn("local Huanxin proxy", self.serialized(upstream.captured[0]))

    def test_glm52_env_override_honored(self):
        """HUANXIN_GLM52_MAX_INPUT_CHARS overrides the window-derived default."""
        upstream = self.start_server(CapturingUpstream)
        bridge = self.bridge_for(upstream, model_name="glm5.2", max_input_chars=24000)
        with patch.dict(os.environ, {"HUANXIN_GLM52_MAX_INPUT_CHARS": "90000"}, clear=False):
            self._pop_glm_budget_envs()
            os.environ["HUANXIN_GLM52_MAX_INPUT_CHARS"] = "90000"
            self.post(bridge, self.tool_body())
        self.assertEqual(len(upstream.captured), 1)
        tool_results = [m for m in json.loads(self.serialized(upstream.captured[0])) if m.get("role") == "tool"]
        self.assertEqual(len(tool_results), 1)
        self.assertEqual(tool_results[0]["content"], "B" * 50000)

    def test_glm52_env_override_caps_below_default(self):
        """A small HUANXIN_GLM52_MAX_INPUT_CHARS is honored downward: the same
        50K-char body now compacts (marker present)."""
        upstream = self.start_server(CapturingUpstream)
        bridge = self.bridge_for(upstream, model_name="glm5.2", max_input_chars=24000)
        with patch.dict(os.environ, {"HUANXIN_GLM52_MAX_INPUT_CHARS": "30000"}, clear=False):
            self._pop_glm_budget_envs()
            os.environ["HUANXIN_GLM52_MAX_INPUT_CHARS"] = "30000"
            self.post(bridge, self.tool_body())
        self.assertEqual(len(upstream.captured), 1)
        self.assertIn("local Huanxin proxy", self.serialized(upstream.captured[0]))

    def test_explicit_max_input_chars_still_honored(self):
        """An operator-specified --max-input-chars above the default is kept:
        a 150K-char body compacts at the 100000 cap, proving the GLM bump only
        replaces the 24000 *default*, not an explicit budget."""
        upstream = self.start_server(CapturingUpstream)
        bridge = self.bridge_for(upstream, model_name="glm5.2", max_input_chars=100000)
        with patch.dict(os.environ, {}, clear=False):
            self._pop_glm_budget_envs()
            self.post(bridge, self.tool_body(tool_output_chars=150000))
        self.assertEqual(len(upstream.captured), 1)
        self.assertIn("local Huanxin proxy", self.serialized(upstream.captured[0]))

    def test_non_glm_target_keeps_small_default(self):
        """A generic (non-GLM, non-DeepSeek) target keeps the 24000 default:
        the identical 50K-char body still compacts (marker present), proving
        the window-derived budget applies only to GLM-family targets."""
        upstream = self.start_server(CapturingUpstream)
        bridge = self.bridge_for(upstream, model_name="default-model", max_input_chars=24000)
        with patch.dict(os.environ, {}, clear=False):
            self._pop_glm_budget_envs()
            self.post(bridge, self.tool_body(model="default-model"))
        self.assertEqual(len(upstream.captured), 1)
        self.assertIn("local Huanxin proxy", self.serialized(upstream.captured[0]))


if __name__ == "__main__":
    unittest.main()
