"""The upstream connect/retry ladder must answer inside the client's model-idle deadline.

Regression (2026-12-10, live): upstream 172.23.31.2 blackholed TCP connects.
future_huanxin_future_proxy's buffered ladder (3 tries x 60s upstream timeout
plus backoff) needed ~227s to produce its 502, while future-code aborts a
silent model request after 180s (modelStreamIdleTimeout) and -- in persistent
mode -- retries the identical request every ~210s. The quantum-services
session logged 66+ "Model/API produced no progress for 180s" api_error events
over 3.5 hours (retryAttempt climbing 10..66 against maxRetries 10) because
the proxy's 502 always arrived after the client had already stalled.

Contract: upstream_chat / stream_live must return a terminal 502 within
HUANXIN_PROXY_CONNECT_BUDGET_S (default 120s < 180s) even when every connect
hangs, while still allowing full-length attempts inside the budget. A refused
port fails fast and never needed this budget; a hung peer is the wedge shape.
"""
import importlib.util
import os
from pathlib import Path
import socket
import ssl
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from http.server import ThreadingHTTPServer


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("connect_budget_proxy", ROOT / "future_huanxin_future_proxy.py")
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)


class BlackholeUpstream:
    """TCP acceptor that never answers: the exact wedge shape of a dead
    upstream behind a firewall (accepted SYN, silent peer). Not a refused
    port -- refusal fails fast and needs no budget."""

    def __init__(self):
        self.sock = socket.socket()
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(8)
        self.port = self.sock.getsockname()[1]
        self.conns: list[socket.socket] = []
        threading.Thread(target=self._accept_forever, daemon=True).start()

    def _accept_forever(self):
        while True:
            try:
                conn, _ = self.sock.accept()
                self.conns.append(conn)
                # Hold the connection open; never read or write.
            except OSError:
                return

    def close(self):
        for conn in self.conns:
            try:
                conn.close()
            except OSError:
                pass
        self.sock.close()


def make_server(upstream_port: int) -> ThreadingHTTPServer:
    server = ThreadingHTTPServer(("127.0.0.1", 0), proxy.Handler)
    server.upstream_url = "http://127.0.0.1:%d/v1/chat/completions" % upstream_port
    server.upstream_token = "Bearer fixture"
    server.model_name = "fixture"
    server.appcode = ""
    server.max_input_chars = 100000
    server.insecure = False
    server.verify_context = ssl.create_default_context()
    server.insecure_context = ssl._create_unverified_context()
    return server


class ConnectBudgetTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.blackhole = BlackholeUpstream()
        self.env = patch.dict(os.environ, {
            "FUTURE_CONFIG_DIR": self.temp.name,
            "HUANXIN_PROXY_CONNECT_BUDGET_S": "4",
            # Full-length attempt timeout: the budget must clamp it, not the
            # other way around (3 x 60s is exactly the production livelock).
            "HUANXIN_GLM52_UPSTREAM_TIMEOUT": "60",
            "HUANXIN_GLM52_RETRIES": "3",
            "HUANXIN_GLM52_MIN_SPACING": "0",
            "no_proxy": "127.0.0.1,localhost",
        })
        self.env.start()
        proxy._cb_consecutive_failures = 0
        proxy._cb_open_until = 0.0

    def tearDown(self):
        proxy._cb_consecutive_failures = 0
        proxy._cb_open_until = 0.0
        self.env.stop()
        self.temp.cleanup()
        self.blackhole.close()

    def test_buffered_ladder_answers_within_budget(self):
        server = make_server(self.blackhole.port)
        try:
            body = {"model": "fixture", "messages": [{"role": "user", "content": "hi"}]}
            started = time.monotonic()
            status, payload = proxy.upstream_chat(server, body)
            elapsed = time.monotonic() - started
        finally:
            server.server_close()
        self.assertEqual(status, 502)
        self.assertEqual(payload["error"]["type"], "upstream_connection_error")
        # The client's idle deadline is 180s; the budget must bound the whole
        # ladder, not let tries x timeout (3 x 60s) outlive it.
        self.assertLess(elapsed, 30.0, "ladder outlived its connect budget")
        self.assertGreaterEqual(
            proxy._cb_consecutive_failures, 1,
            "budget exhaustion with zero upstream bytes is a health signal")


class StreamConnectBudgetTests(unittest.TestCase):
    """Same contract for the streaming path, which sends the client no bytes
    until the upstream answers, so the identical stall applies."""

    class FakeHandler:
        def __init__(self):
            self.status = None
            self.payload = None
            self.connection = None

        def send_response(self, status):
            self.status = status

        def send_header(self, *_args):
            pass

        def end_headers(self):
            pass

        def close_connection(self):
            pass

        class _WFile:
            def write(self, data):
                pass

            def flush(self):
                pass

        @property
        def wfile(self):
            return self._WFile()

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.blackhole = BlackholeUpstream()
        self.env = patch.dict(os.environ, {
            "FUTURE_CONFIG_DIR": self.temp.name,
            "HUANXIN_PROXY_CONNECT_BUDGET_S": "4",
            "HUANXIN_GLM52_UPSTREAM_TIMEOUT": "60",
            "HUANXIN_GLM52_RETRIES": "3",
            "HUANXIN_GLM52_MIN_SPACING": "0",
            "no_proxy": "127.0.0.1,localhost",
        })
        self.env.start()
        proxy._cb_consecutive_failures = 0
        proxy._cb_open_until = 0.0

    def tearDown(self):
        proxy._cb_consecutive_failures = 0
        proxy._cb_open_until = 0.0
        self.env.stop()
        self.temp.cleanup()
        self.blackhole.close()

    def test_streaming_ladder_answers_within_budget(self):
        handler = self.FakeHandler()
        server = make_server(self.blackhole.port)
        try:
            body = {"model": "fixture", "stream": True, "messages": [{"role": "user", "content": "hi"}]}
            started = time.monotonic()
            handled = proxy.Handler.stream_live(handler, server, body)
            elapsed = time.monotonic() - started
        finally:
            server.server_close()
        self.assertTrue(handled)
        self.assertEqual(handler.status, 502)
        self.assertLess(elapsed, 30.0, "streaming ladder outlived its connect budget")
        self.assertGreaterEqual(proxy._cb_consecutive_failures, 1)


if __name__ == "__main__":
    unittest.main()
