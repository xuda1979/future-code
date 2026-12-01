"""Upstream connections must honor curl-style no_proxy, including CIDR ranges.

Regression: urllib evaluates no_proxy with exact/suffix matching only, so an
operator env like

    http_proxy=http://127.0.0.1:10801
    no_proxy=localhost,127.0.0.1,192.168.0.0/16,10.0.0.0/8,...

silently routed a LAN inference gateway (192.168.137.70, covered by the
192.168.0.0/16 CIDR entry) through the interactive proxy. When that proxy is
down every streaming attempt died with ConnectionRefusedError and Future Code
surfaced: "Huanxin inference gateway unavailable after bounded streaming
retries" (HTTP 502). No model API or real credentials are used here.
"""
import importlib.util
import json
import os
from pathlib import Path
import socket
import ssl
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("no_proxy_bypass_proxy", ROOT / "future_huanxin_future_proxy.py")
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)


class QuietBridge(proxy.Handler):
    def log_message(self, *args):
        pass


class SseChatUpstream(BaseHTTPRequestHandler):
    """Minimal OpenAI-compatible SSE upstream; records every request it sees."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        self.server.receipts.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        chunks = [
            {"choices": [{"delta": {"content": "ok"}, "finish_reason": None}]},
            {"choices": [{"delta": {}, "finish_reason": "stop"}]},
            {"choices": [], "usage": {"prompt_tokens": 5, "completion_tokens": 1}},
        ]
        for chunk in chunks:
            self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")


class NoProxyBypassTests(unittest.TestCase):
    def start_server(self, handler):
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        self.servers.append((server, thread))
        return server

    def setUp(self):
        self.servers = []
        self.temp = tempfile.TemporaryDirectory()
        # Isolate from any real model-endpoint profiles on this machine.
        self.env = patch.dict(os.environ, {"FUTURE_CONFIG_DIR": self.temp.name})
        self.env.start()

    def tearDown(self):
        for server, thread in reversed(self.servers):
            server.shutdown()
            server.server_close()
            thread.join(2)
        self.env.stop()
        self.temp.cleanup()

    def dead_port(self):
        """A loopback port that nothing listens on: connections are refused."""
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            return sock.getsockname()[1]

    def sse_upstream(self):
        upstream = self.start_server(SseChatUpstream)
        upstream.receipts = []
        return upstream

    def bridge_for(self, upstream):
        bridge = self.start_server(QuietBridge)
        bridge.upstream_url = "http://127.0.0.1:%d/v1/chat/completions" % upstream.server_port
        bridge.upstream_token = "Bearer fixture"
        bridge.model_name = "fixture"
        bridge.appcode = ""
        bridge.max_input_chars = 100000
        bridge.insecure = False
        bridge.verify_context = ssl.create_default_context()
        bridge.insecure_context = ssl._create_unverified_context()
        return bridge

    def open_direct(self, request, timeout=5):
        """Test-side client that never uses environment proxies itself."""
        return urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=timeout)

    # ── no_proxy matcher ──────────────────────────────────────────────────── #

    def test_no_proxy_cidr_covers_private_upstream_host(self):
        # The operator env that produced the regression, verbatim shape.
        with patch.dict(os.environ, {
            "http_proxy": "http://127.0.0.1:10801",
            "no_proxy": "localhost,127.0.0.1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,::1",
        }):
            self.assertTrue(proxy._should_bypass_env_proxy("192.168.137.70"))
            self.assertTrue(proxy._should_bypass_env_proxy("10.1.2.3"))
            self.assertTrue(proxy._should_bypass_env_proxy("172.31.255.254"))
            self.assertFalse(proxy._should_bypass_env_proxy("example.com"))

    def test_no_proxy_matches_exact_suffix_and_wildcard_entries(self):
        with patch.dict(os.environ, {"no_proxy": "localhost,192.168.137.70,.aihuanxin.cn,example.com"}):
            self.assertTrue(proxy._should_bypass_env_proxy("localhost"))
            self.assertTrue(proxy._should_bypass_env_proxy("192.168.137.70"))
            self.assertTrue(proxy._should_bypass_env_proxy("www.aihuanxin.cn"))
            self.assertTrue(proxy._should_bypass_env_proxy("aihuanxin.cn"))
            self.assertTrue(proxy._should_bypass_env_proxy("deep.example.com"))
            self.assertFalse(proxy._should_bypass_env_proxy("notexample.com"))
            self.assertFalse(proxy._should_bypass_env_proxy("8.8.8.8"))
        with patch.dict(os.environ, {"no_proxy": "*"}):
            self.assertTrue(proxy._should_bypass_env_proxy("anything.invalid"))

    def test_no_proxy_absent_or_uncovered_hosts_are_not_bypassed(self):
        with patch.dict(os.environ, {"no_proxy": "localhost,192.168.0.0/16"}):
            self.assertFalse(proxy._should_bypass_env_proxy("192.169.0.1"))
        saved = {k: v for k, v in os.environ.items() if k.lower() != "no_proxy"}
        with patch.dict(os.environ, saved, clear=True):
            self.assertFalse(proxy._should_bypass_env_proxy("192.168.137.70"))
        self.assertFalse(proxy._should_bypass_env_proxy(""))

    # ── connection layer ──────────────────────────────────────────────────── #

    def test_env_proxy_is_still_honored_when_no_proxy_does_not_cover_host(self):
        upstream = self.sse_upstream()
        dead = self.dead_port()
        request = urllib.request.Request(
            "http://127.0.0.1:%d/v1/chat/completions" % upstream.server_port,
            data=json.dumps({"model": "fixture", "messages": [{"role": "user", "content": "hi"}], "stream": True}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with patch.dict(os.environ, {
            "http_proxy": "http://127.0.0.1:%d" % dead,
            "HTTP_PROXY": "http://127.0.0.1:%d" % dead,
            "no_proxy": "localhost,10.0.0.0/8",
            "NO_PROXY": "localhost,10.0.0.0/8",
        }):
            with self.assertRaises(urllib.error.URLError):
                proxy._upstream_urlopen(request, 5, ssl.create_default_context())
        # The request must not have leaked straight to the upstream.
        self.assertEqual(upstream.receipts, [])

    def test_stream_survives_dead_env_proxy_when_no_proxy_cidr_covers_upstream(self):
        upstream = self.sse_upstream()
        bridge = self.bridge_for(upstream)
        dead = self.dead_port()
        body = {"model": "fixture", "stream": True, "messages": [{"role": "user", "content": "Start work"}]}
        request = urllib.request.Request(
            "http://127.0.0.1:%d/v1/messages" % bridge.server_port,
            data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json"},
        )
        with patch.dict(os.environ, {
            "http_proxy": "http://127.0.0.1:%d" % dead,
            "HTTP_PROXY": "http://127.0.0.1:%d" % dead,
            "https_proxy": "http://127.0.0.1:%d" % dead,
            "HTTPS_PROXY": "http://127.0.0.1:%d" % dead,
            "all_proxy": "http://127.0.0.1:%d" % dead,
            "ALL_PROXY": "http://127.0.0.1:%d" % dead,
            "no_proxy": "localhost,127.0.0.0/8",
            "NO_PROXY": "localhost,127.0.0.0/8",
            "HUANXIN_GLM52_RETRIES": "2",
        }):
            with self.open_direct(request) as response:
                self.assertEqual(response.status, 200)
                result = response.read().decode()
        self.assertIn("event: message_start", result)
        self.assertIn("ok", result)
        self.assertNotIn("bounded streaming retries", result)
        self.assertEqual(len(upstream.receipts), 1)


if __name__ == "__main__":
    unittest.main()
