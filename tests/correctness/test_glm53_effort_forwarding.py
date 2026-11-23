"""E5 smoke gate: GLM-5.3 reasoning_effort forwarding, env-gated default OFF.

Exercises the HUANXIN_GLM53_SEND_REASONING_PARAMS branch through real
loopback proxy requests against a scripted upstream. No model API or
credentials.

Gate contract (E5):
  - default (env unset): the upstream body carries NO reasoning_effort
    even when the client sends output_config.effort — byte-identical to
    pre-E5 behavior.
  - env set: output_config.effort is forwarded as reasoning_effort.
  - env set + client sends nothing: no reasoning_effort key at all
    (no default injection for 5.3, unlike the 5.2 wiring).
"""
import importlib.util
import json
import os
import re
import ssl
import tempfile
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("effort_forward_proxy", ROOT / "future_huanxin_future_proxy.py")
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
            "id": "chatcmpl-effort",
            "object": "chat.completion",
            "created": 1,
            "model": "glm5.3",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 2},
        }
        self.wfile.write(json.dumps(payload).encode())


class QuietBridge(proxy.Handler):
    def log_message(self, *args):
        pass


class GLM53EffortForwardingTests(unittest.TestCase):
    def setUp(self):
        self.servers = []
        self.temp = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {"FUTURE_CONFIG_DIR": self.temp.name, "HUANXIN_GLM52_RETRIES": "1"})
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

    def bridge_for(self, upstream):
        bridge = self.start_server(QuietBridge)
        bridge.upstream_url = "http://127.0.0.1:%d/v1/chat/completions" % upstream.server_port
        bridge.upstream_token = "Bearer fixture"
        bridge.model_name = "glm5.3"
        bridge.appcode = ""
        bridge.max_input_chars = 100000
        bridge.insecure = False
        bridge.verify_context = ssl._create_unverified_context()
        return bridge

    def post(self, bridge, body):
        request = urllib.request.Request("http://127.0.0.1:%d/v1/messages" % bridge.server_port, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=4) as response:
            return response.read().decode()

    def messages_body(self, effort):
        body = {
            "model": "glm5.3",
            "max_tokens": 128,
            "stream": False,
            "messages": [{"role": "user", "content": [{"type": "text", "text": "hi"}]}],
        }
        if effort is not None:
            body["output_config"] = {"effort": effort}
        return body

    def test_default_off_strips_client_effort(self):
        upstream = self.start_server(CapturingUpstream)
        bridge = self.bridge_for(upstream)
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("HUANXIN_GLM53_SEND_REASONING_PARAMS", None)
            self.post(bridge, self.messages_body("low"))
        self.assertEqual(len(upstream.captured), 1)
        self.assertNotIn("reasoning_effort", upstream.captured[0])
        self.assertNotIn("thinking", upstream.captured[0])

    def test_env_on_forwards_client_effort(self):
        upstream = self.start_server(CapturingUpstream)
        bridge = self.bridge_for(upstream)
        with patch.dict(os.environ, {"HUANXIN_GLM53_SEND_REASONING_PARAMS": "1"}):
            self.post(bridge, self.messages_body("low"))
        self.assertEqual(len(upstream.captured), 1)
        self.assertEqual(upstream.captured[0].get("reasoning_effort"), "low")

    def test_env_on_no_client_effort_sends_nothing(self):
        upstream = self.start_server(CapturingUpstream)
        bridge = self.bridge_for(upstream)
        with patch.dict(os.environ, {"HUANXIN_GLM53_SEND_REASONING_PARAMS": "1"}):
            self.post(bridge, self.messages_body(None))
        self.assertEqual(len(upstream.captured), 1)
        self.assertNotIn("reasoning_effort", upstream.captured[0])

    def test_env_on_rejects_unknown_effort_values(self):
        upstream = self.start_server(CapturingUpstream)
        bridge = self.bridge_for(upstream)
        with patch.dict(os.environ, {"HUANXIN_GLM53_SEND_REASONING_PARAMS": "1"}):
            self.post(bridge, self.messages_body("sideways"))
        self.assertEqual(len(upstream.captured), 1)
        self.assertNotIn("reasoning_effort", upstream.captured[0])


if __name__ == "__main__":
    unittest.main()
