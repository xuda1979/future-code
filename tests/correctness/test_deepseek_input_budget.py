"""Regression gate: DeepSeek-family targets get a large input budget by default.

Context (weight-space-programming stuck loop, 2026-12-03): a session launched
with --model DeepSeek-v4.1 through a bare proxy (no HUANXIN_DP4_* env, no
--max-input-chars flag) was squeezed into the proxy-wide GLM default of 24000
chars. compact_messages then evicted the OLDEST complete tool turn on nearly
every request ("Context trimmed by local Huanxin proxy"), destroying
accumulated work and re-orienting the model into a loop. The budget logic
only keyed on the literal "dp4" side-route (request_routes_to_dp4), so a
DeepSeek session routed through the proxy-wide upstream never got the large
budget, and even the side-route fell back to the GLM default when
HUANXIN_DP4_MAX_INPUT_CHARS was unset.

Gate contract:
  - DeepSeek-family target (body model or server.model_name contains
    "deepseek", or dp4 side-route model) + env override unset -> a genuinely
    large default budget (DEEPSEEK_DEFAULT_MAX_INPUT_CHARS, 200000), NOT the
    GLM 24000 default. Tool-heavy bodies pass through un-trimmed.
  - HUANXIN_DP4_MAX_INPUT_CHARS, when set, is honored for DeepSeek targets
    even without the dp4 side-route env.
  - Non-DeepSeek, non-GLM targets keep the small default: same body is still
    compacted (GLM-family targets now get their own window-sized budget — see
    test_glm_input_budget.py).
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
spec = importlib.util.spec_from_file_location("deepseek_budget_proxy", ROOT / "future_huanxin_future_proxy.py")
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
            "id": "chatcmpl-deepseek",
            "object": "chat.completion",
            "created": 1,
            "model": "DeepSeek-V4.1",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 2},
        }
        self.wfile.write(json.dumps(payload).encode())


class QuietBridge(proxy.Handler):
    def log_message(self, *args):
        pass


class DeepseekInputBudgetTests(unittest.TestCase):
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

    def bridge_for(self, upstream, model_name="DeepSeek-v4.1", max_input_chars=24000):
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

    def tool_body(self, model="DeepSeek-v4.1", tool_output_chars=50000):
        """Tool-heavy turn whose text content alone exceeds the GLM 24000-char
        default but sits well under DEEPSEEK_DEFAULT_MAX_INPUT_CHARS (200000)."""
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

    def test_deepseek_default_budget_unset_env_no_compaction(self):
        """DeepSeek-V4.1 with the GLM 24000 default and no DP4 env must get a
        large budget and pass a 50K-char tool turn through untouched."""
        upstream = self.start_server(CapturingUpstream)
        bridge = self.bridge_for(upstream, model_name="DeepSeek-v4.1", max_input_chars=24000)
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("HUANXIN_DP4_MAX_INPUT_CHARS", None)
            os.environ.pop("HUANXIN_DP4_BASE_URL", None)
            os.environ.pop("HUANXIN_DP4_API_KEY", None)
            body = self.tool_body()
            self.post(bridge, body)
        self.assertEqual(len(upstream.captured), 1)
        messages = json.loads(self.serialized(upstream.captured[0]))
        self.assertEqual(len(messages), 4, "no tool turn may be evicted")
        tool_results = [m for m in messages if m.get("role") == "tool"]
        self.assertEqual(len(tool_results), 1)
        self.assertEqual(tool_results[0]["content"], "B" * 50000, "tool result must survive byte-for-byte")
        self.assertNotIn("local Huanxin proxy", self.serialized(upstream.captured[0]))

    def test_env_override_applies_without_side_route(self):
        """A DeepSeek target with HUANXIN_DP4_MAX_INPUT_CHARS set honors that
        budget even when the dp4 side-route env is absent (old code never read
        the override for non-side-route DeepSeek sessions and compacted at the
        GLM 24000 default)."""
        upstream = self.start_server(CapturingUpstream)
        bridge = self.bridge_for(upstream, model_name="DeepSeek-v4.1", max_input_chars=24000)
        with patch.dict(os.environ, {"HUANXIN_DP4_MAX_INPUT_CHARS": "90000"}, clear=False):
            os.environ.pop("HUANXIN_DP4_BASE_URL", None)
            os.environ.pop("HUANXIN_DP4_API_KEY", None)
            body = self.tool_body()
            self.post(bridge, body)
        self.assertEqual(len(upstream.captured), 1)
        tool_results = [m for m in json.loads(self.serialized(upstream.captured[0])) if m.get("role") == "tool"]
        self.assertEqual(len(tool_results), 1)
        self.assertEqual(tool_results[0]["content"], "B" * 50000)

    def test_generic_control_still_compacts(self):
        """A non-DeepSeek, non-GLM target keeps the small default: the
        identical 50K-char body is still compacted (marker present), proving
        the large budget applies only to DeepSeek/GLM-family targets."""
        upstream = self.start_server(CapturingUpstream)
        bridge = self.bridge_for(upstream, model_name="default-model", max_input_chars=24000)
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("HUANXIN_DP4_MAX_INPUT_CHARS", None)
            os.environ.pop("HUANXIN_DP4_BASE_URL", None)
            os.environ.pop("HUANXIN_DP4_API_KEY", None)
            body = self.tool_body(model="default-model")
            self.post(bridge, body)
        self.assertEqual(len(upstream.captured), 1)
        self.assertIn("local Huanxin proxy", self.serialized(upstream.captured[0]))

    def test_dp4_side_route_default_fallback_is_large(self):
        """The literal dp4 side-route with side-route env set but
        HUANXIN_DP4_MAX_INPUT_CHARS unset must use the large DeepSeek default
        instead of inheriting the GLM 24000 default (old code compacted)."""
        upstream = self.start_server(CapturingUpstream)
        bridge = self.bridge_for(upstream, model_name="glm5.3", max_input_chars=24000)
        with patch.dict(
            os.environ,
            {
                "HUANXIN_DP4_BASE_URL": "http://127.0.0.1:%d/v1" % upstream.server_port,
                "HUANXIN_DP4_API_KEY": "fixture-key",
            },
            clear=False,
        ):
            os.environ.pop("HUANXIN_DP4_MAX_INPUT_CHARS", None)
            body = self.tool_body(model="dp4")
            self.post(bridge, body)
        self.assertEqual(len(upstream.captured), 1)
        tool_results = [m for m in json.loads(self.serialized(upstream.captured[0])) if m.get("role") == "tool"]
        self.assertEqual(len(tool_results), 1)
        self.assertEqual(tool_results[0]["content"], "B" * 50000)


if __name__ == "__main__":
    unittest.main()
