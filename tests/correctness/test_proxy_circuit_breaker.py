"""Non-retryable client errors must not trip the upstream health circuit breaker.

Regression: `upstream_chat` called `_circuit_record_failure()` on every failed
attempt, including non-retryable client errors (400 invalid_request, 404
"subscription route not found", 401/403 auth). Those say nothing about upstream
health -- the same request will keep failing -- yet five of them opened the
global circuit for the whole proxy, so every subsequent HEALTHY request got
HTTP 503 "upstream circuit breaker open". The local transcript corpus contains
2,473 such circuit-open events, including sessions where 644 consecutive
requests were all rejected by an open breaker.

The breaker must still count genuine transient failures (500s, 502/503/504,
408/429/444, connection errors).
"""
import importlib.util
import json
import os
from pathlib import Path
import ssl
import tempfile
import threading
import unittest
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("circuit_breaker_proxy", ROOT / "future_huanxin_future_proxy.py")
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)


def make_server() -> ThreadingHTTPServer:
    server = ThreadingHTTPServer(("127.0.0.1", 0), proxy.Handler)
    server.upstream_url = "http://127.0.0.1:1/v1/chat/completions"
    server.upstream_token = "Bearer fixture"
    server.model_name = "fixture"
    server.appcode = ""
    server.max_input_chars = 100000
    server.insecure = False
    server.verify_context = ssl.create_default_context()
    server.insecure_context = ssl._create_unverified_context()
    return server


ROUTE_404 = (404, {"error": {"message": "Huanxin inference gateway returned HTTP 404: subscription route not found",
                             "type": "upstream_route_error"}})
BAD_REQUEST = (400, {"error": {"message": "bad payload", "type": "invalid_request_error"}})
TRANSIENT_500 = (500, {"error": {"message": "internal server error"}})
RATE_LIMIT_500 = (500, {"error": "Window limit exceeded"})


class CircuitBreakerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {
            "FUTURE_CONFIG_DIR": self.temp.name,
            "HUANXIN_GLM52_CB_THRESHOLD": "3",
            "HUANXIN_GLM52_CB_COOLDOWN": "60",
            "HUANXIN_GLM52_RETRIES": "1",
            "HUANXIN_GLM52_MIN_SPACING": "0",
        })
        self.env.start()
        # Re-read the env-derived breaker constants the module captured at import.
        self.saved = (proxy._CB_FAILURE_THRESHOLD, proxy._CB_COOLDOWN)
        proxy._CB_FAILURE_THRESHOLD = 3
        proxy._CB_COOLDOWN = 60.0
        self.reset()

    def tearDown(self):
        self.reset()
        proxy._CB_FAILURE_THRESHOLD, proxy._CB_COOLDOWN = self.saved
        self.env.stop()
        self.temp.cleanup()

    def reset(self):
        proxy._cb_consecutive_failures = 0
        proxy._cb_open_until = 0.0

    def call(self, replies):
        """Drive upstream_chat with a scripted sequence of upstream replies."""
        replies = list(replies)
        server = make_server()
        try:
            def fake_once(_server, _request, *_args):
                return replies.pop(0) if replies else replies_guard[0]

            replies_guard = [replies[-1]] if replies else [TRANSIENT_500]
            body = {"model": "fixture", "messages": [{"role": "user", "content": "hi"}]}
            with patch.object(proxy, "_upstream_chat_once", side_effect=fake_once), \
                 patch.object(proxy, "build_upstream_request", return_value=object()), \
                 patch.object(proxy, "_reserve_upstream_slot", lambda _s: None):
                return proxy.upstream_chat(server, body)
        finally:
            server.server_close()

    def test_repeated_route_404s_do_not_open_the_breaker(self):
        for _ in range(10):  # well past a threshold of 3
            status, payload = self.call([ROUTE_404])
            self.assertEqual(status, 404)
            self.assertEqual(payload["error"]["type"], "upstream_route_error")
        self.assertEqual(proxy._cb_consecutive_failures, 0)
        self.assertEqual(proxy._cb_open_until, 0.0)
        # A subsequent healthy request must be served, not 503'd by an open breaker.
        status, _ = self.call([(200, {"choices": []})])
        self.assertEqual(status, 200)

    def test_repeated_invalid_request_400s_do_not_open_the_breaker(self):
        for _ in range(10):
            status, _ = self.call([BAD_REQUEST])
            self.assertEqual(status, 400)
        self.assertEqual(proxy._cb_consecutive_failures, 0)
        self.assertEqual(proxy._cb_open_until, 0.0)

    def test_genuine_transient_failures_still_open_the_breaker(self):
        for _ in range(3):
            self.call([TRANSIENT_500])
        self.assertGreaterEqual(proxy._cb_consecutive_failures, 3)
        self.assertGreater(proxy._cb_open_until, 0.0)
        # Breaker open: healthy traffic now fails fast with 503 circuit_open.
        status, payload = self.call([(200, {"choices": []})])
        self.assertEqual(status, 503)
        self.assertEqual(payload["error"]["type"], "upstream_circuit_open")

    def test_rate_limit_failures_still_count_toward_the_breaker(self):
        for _ in range(3):
            self.call([RATE_LIMIT_500])
        self.assertGreater(proxy._cb_open_until, 0.0)

    def test_client_errors_do_not_clear_an_accumulated_transient_count(self):
        self.call([TRANSIENT_500])
        self.assertEqual(proxy._cb_consecutive_failures, 1)
        self.call([ROUTE_404])
        # Unchanged, not reset: the breaker neither counts nor forgets bad requests.
        self.assertEqual(proxy._cb_consecutive_failures, 1)


class StreamingCircuitBreakerTests(unittest.TestCase):
    """The streaming path (`Handler.stream_live`) had the same defect: its
    non-retryable HTTPError branch called `_circuit_record_failure()`. Drive a
    real 404 upstream end-to-end through the streaming code path."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {
            "FUTURE_CONFIG_DIR": self.temp.name,
            "HUANXIN_GLM52_CB_THRESHOLD": "3",
            "HUANXIN_GLM52_CB_COOLDOWN": "60",
            "HUANXIN_GLM52_RETRIES": "1",
            "HUANXIN_GLM52_MIN_SPACING": "0",
            "no_proxy": "127.0.0.1,localhost",
        })
        self.env.start()
        self.saved = (proxy._CB_FAILURE_THRESHOLD, proxy._CB_COOLDOWN)
        proxy._CB_FAILURE_THRESHOLD = 3
        proxy._CB_COOLDOWN = 60.0
        proxy._cb_consecutive_failures = 0
        proxy._cb_open_until = 0.0

        class Route404Upstream(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                data = b'{"error":{"message":"Huanxin inference gateway returned HTTP 404: subscription route not found","type":"upstream_route_error"}}'
                self.send_response(404)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.upstream = ThreadingHTTPServer(("127.0.0.1", 0), Route404Upstream)
        threading.Thread(target=self.upstream.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()

    def tearDown(self):
        self.upstream.shutdown()
        self.upstream.server_close()
        proxy._cb_consecutive_failures = 0
        proxy._cb_open_until = 0.0
        proxy._CB_FAILURE_THRESHOLD, proxy._CB_COOLDOWN = self.saved
        self.env.stop()
        self.temp.cleanup()

    def test_streaming_route_404s_do_not_open_the_breaker(self):
        server = make_server()
        server.upstream_url = "http://127.0.0.1:%d/v1/chat/completions" % self.upstream.server_port
        try:
            body = {"model": "fixture", "stream": True, "messages": [{"role": "user", "content": "hi"}]}
            for _ in range(10):  # past a threshold of 3
                status, payload = proxy.upstream_chat(server, body)
                self.assertEqual(status, 404)
                self.assertEqual(payload["error"]["type"], "upstream_route_error")
            self.assertEqual(proxy._cb_consecutive_failures, 0)
            self.assertEqual(proxy._cb_open_until, 0.0)
            # Healthy path is still servable: the breaker must not be open.
            cb_open, _ = proxy._circuit_check()
            self.assertFalse(cb_open)
        finally:
            server.server_close()


class StreamLiveFailureAccountingTests(unittest.TestCase):
    """`Handler.stream_live` retries transient connect-time failures before any
    byte reaches the client, but its retry-exhaustion branches used to return
    without recording anything on the breaker. A sustained outage ("Network is
    unreachable" bursts appear 87 times in the local transcript corpus) then
    replayed the full retry ladder on every request forever, with the breaker
    never tripping. The buffered path (`upstream_chat`) records the terminal
    failure; streaming must match it -- and must still not count non-retryable
    client errors.
    """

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
        self.env = patch.dict(os.environ, {
            "FUTURE_CONFIG_DIR": self.temp.name,
            "HUANXIN_GLM52_CB_THRESHOLD": "3",
            "HUANXIN_GLM52_CB_COOLDOWN": "60",
            "HUANXIN_GLM52_RETRIES": "1",
            "HUANXIN_GLM52_MIN_SPACING": "0",
        })
        self.env.start()
        self.saved = (proxy._CB_FAILURE_THRESHOLD, proxy._CB_COOLDOWN)
        proxy._CB_FAILURE_THRESHOLD = 3
        proxy._CB_COOLDOWN = 60.0
        proxy._cb_consecutive_failures = 0
        proxy._cb_open_until = 0.0
        self.body = {"model": "fixture", "stream": True, "messages": [{"role": "user", "content": "hi"}]}

    def tearDown(self):
        proxy._cb_consecutive_failures = 0
        proxy._cb_open_until = 0.0
        proxy._CB_FAILURE_THRESHOLD, proxy._CB_COOLDOWN = self.saved
        self.env.stop()
        self.temp.cleanup()

    def drive(self, side_effect):
        handler = self.FakeHandler()
        server = make_server()
        server.model_name = "fixture"
        try:
            with patch.object(proxy, "_upstream_urlopen", side_effect=side_effect), \
                 patch.object(proxy, "_reserve_upstream_slot", lambda _s: None):
                handled = proxy.Handler.stream_live(handler, server, self.body)
        finally:
            server.server_close()
        return handler, handled

    def http_error_raiser(self, code, payload):
        import io
        data = json.dumps(payload).encode("utf-8")

        def raise_it(*_a, **_k):
            raise urllib.error.HTTPError(
                "http://127.0.0.1:1/v1/chat/completions", code, "err",
                {"Content-Type": "application/json"}, io.BytesIO(data),
            )

        return raise_it

    def test_retryable_http_error_exhaustion_records_a_failure(self):
        handler, handled = self.drive(self.http_error_raiser(500, {"error": {"message": "internal server error"}}))
        self.assertTrue(handled)
        self.assertEqual(handler.status, 500)
        self.assertEqual(proxy._cb_consecutive_failures, 1)

    def test_connection_error_exhaustion_records_a_failure(self):
        def boom(*_a, **_k):
            raise OSError("Network is unreachable")
        handler, handled = self.drive(boom)
        self.assertTrue(handled)
        self.assertEqual(handler.status, 502)
        self.assertEqual(proxy._cb_consecutive_failures, 1)

    def test_non_retryable_client_error_does_not_record_a_failure(self):
        handler, handled = self.drive(self.http_error_raiser(404, {"error": {"message": "subscription route not found", "type": "upstream_route_error"}}))
        self.assertTrue(handled)
        self.assertEqual(handler.status, 404)
        self.assertEqual(proxy._cb_consecutive_failures, 0)
        self.assertEqual(proxy._cb_open_until, 0.0)

    def test_repeated_connection_failures_open_the_breaker(self):
        def boom(*_a, **_k):
            raise OSError("Network is unreachable")
        for _ in range(3):  # threshold is 3
            self.drive(boom)
        self.assertGreaterEqual(proxy._cb_consecutive_failures, 3)
        self.assertGreater(proxy._cb_open_until, 0.0)


if __name__ == "__main__":
    unittest.main()
