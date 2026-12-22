"""Regression gate: the Huanxin proxy must answer /count_tokens locally.

Context (2026-12-22, RSI monitoring): the proxy only routed /v1/messages and
/messages, so the Anthropic SDK's count_tokens probe got HTTP 404. Future-Code's
countTokensWithAPI then returned null, and FileReadTool fell back to a
byte-as-token bound (tokenBudget.ts) that compares raw UTF-8 length against the
25k-token read budget. English/code is ~3.5-4 bytes per token, so the fallback
over-counted ~4x and rejected files that comfortably fit (16 false "exceeds or
cannot be proven within the token budget" reads in 24h, e.g. a 37KB / ~9k-token
file rejected against a 25k budget).

Gate contract:
  - POST /v1/messages/count_tokens (and the /messages/count_tokens alias)
    returns 200 with a positive integer `input_tokens` rather than 404.
  - The estimate is conservative-but-sane: for a body with N chars of text it
    is within ~[N/5, N/2] tokens (never the raw byte count, never near-zero).
  - Unknown paths still 404 (the route is additive, not a catch-all).
"""
import importlib.util
import json
import os
import ssl
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("count_tokens_proxy", ROOT / "future_huanxin_future_proxy.py")
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)


class QuietBridge(proxy.Handler):
    def log_message(self, *args):
        pass


class CountTokensRouteTests(unittest.TestCase):
    def setUp(self):
        self.servers = []
        self.temp = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {"FUTURE_CONFIG_DIR": self.temp.name})
        self.env.start()

    def tearDown(self):
        for server, thread in self.servers:
            server.shutdown()
            server.server_close()
            thread.join(2)
        self.env.stop()
        self.temp.cleanup()

    def start_server(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), QuietBridge)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        self.servers.append((server, thread))
        server.upstream_url = "http://127.0.0.1:9/v1/chat/completions"
        server.upstream_token = "Bearer fixture"
        server.model_name = "DeepSeek-v4.1"
        server.appcode = ""
        server.max_input_chars = 440000
        server.insecure = False
        server.verify_context = ssl._create_unverified_context()
        return server

    def post(self, server, path, body):
        request = urllib.request.Request(
            "http://127.0.0.1:%d%s" % (server.server_port, path),
            data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=4) as response:
            return response.status, json.loads(response.read().decode())

    def sized_body(self, chars):
        text = "A" * chars
        return {
            "model": "DeepSeek-v4.1",
            "messages": [
                {"role": "user", "content": [{"type": "text", "text": "count this:"}]},
                {"role": "user", "content": [{"type": "text", "text": text}]},
            ],
        }

    def test_count_tokens_returns_estimate_not_404(self):
        server = self.start_server()
        body = self.sized_body(40000)
        for path in ("/v1/messages/count_tokens", "/messages/count_tokens"):
            status, payload = self.post(server, path, body)
            self.assertEqual(status, 200, path)
            self.assertIn("input_tokens", payload)
            tokens = payload["input_tokens"]
            self.assertIsInstance(tokens, int)
            # Conservative but sane: not the raw 40k byte count, not near-zero.
            self.assertGreater(tokens, 40000 // 5)
            self.assertLess(tokens, 40000 // 2)

    def test_unknown_path_still_404(self):
        server = self.start_server()
        try:
            self.post(server, "/v1/messages/not_a_route", self.sized_body(10))
        except urllib.error.HTTPError as err:
            self.assertEqual(err.code, 404)
            err.close()
        else:
            self.fail("unknown path must 404")


if __name__ == "__main__":
    unittest.main()
