"""Regression gate: bridge splits provider-reported cached prompt bytes into
Anthropic cache fields instead of billing the full context as fresh input.

Context (token-efficiency steering, 2026-12-16): the bridge read upstream
prompt_tokens_details.cached_tokens for telemetry but emitted Anthropic usage
with only input_tokens/output_tokens, so every Future Code turn priced its
full context as fresh input — cache hit ratio 0.0% across the largest session
transcripts (~660M input tokens, peak context ~134K/turn) and stats-cache
stayed blind. Future Code prices cache_read at ~0.1x and reads context
tokens as input + cache_creation + cache_read + output, so the OpenAI-style
TOTAL prompt_tokens must be split, never passthrough (which would
double-count cached bytes into the context total).

Gate contract:
  - Streamed bridge turn with scripted upstream cached share (60 of 100
    prompt tokens) emits message_delta usage input_tokens=40 and
    cache_read_input_tokens=60; sum invariance holds (40+60+output equals
    the previous total shape).
  - Buffered bridge turn with cached share (20 of 50) emits usage
    input_tokens=30, cache_read_input_tokens=20.
  - Unit: clamping (min(cached, total)), empty {} for estimate-anchored
    responses (no provider usage) and when the provider reports no cached
    share — keeping those shapes byte-compatible with the previous form.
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
spec = importlib.util.spec_from_file_location("cache_field_proxy", ROOT / "future_huanxin_future_proxy.py")
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)


class QuietBridge(proxy.Handler):
    def log_message(self, *args):
        pass


class BufferedUpstream(BaseHTTPRequestHandler):
    """Buffered JSON: usage carrying a cached share of 20 of 50 prompt tokens."""

    log_message = BaseHTTPRequestHandler.log_message

    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        payload = {
            "id": "chatcmpl-cache-buf",
            "choices": [{"message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 50, "completion_tokens": 5, "prompt_tokens_details": {"cached_tokens": 20}},
        }
        self.wfile.write(json.dumps(payload).encode())


class StreamUpstream(BaseHTTPRequestHandler):
    """SSE: text + terminal usage chunk with a cached share of 60 of 100."""

    log_message = BaseHTTPRequestHandler.log_message

    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        chunks = [
            {"choices": [{"delta": {"content": "working"}, "finish_reason": None}]},
            {"choices": [{"delta": {}, "finish_reason": "stop"}]},
            {"choices": [], "usage": {"prompt_tokens": 100, "completion_tokens": 40, "prompt_tokens_details": {"cached_tokens": 60}}},
        ]
        for chunk in chunks:
            self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")


def sse_events(blob):
    events = []
    for raw in blob.decode().split("\n"):
        raw = raw.strip()
        if raw.startswith("data: "):
            events.append(json.loads(raw[len("data: "):]))
    return events


class CacheFieldPassthroughTests(unittest.TestCase):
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
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        self.servers.append((server, thread))
        return server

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

    def post(self, bridge, body):
        request = urllib.request.Request(
            "http://127.0.0.1:%d/v1/messages" % bridge.server_port,
            data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=4) as response:
            return response.read()

    @staticmethod
    def base_body(stream):
        return {"model": "fixture", "max_tokens": 64, "stream": stream, "messages": [{"role": "user", "content": "hi"}]}

    def test_stream_splits_cached_share(self):
        upstream = self.start_server(StreamUpstream)
        bridge = self.bridge_for(upstream)
        blob = self.post(bridge, self.base_body(True))
        deltas = [e for e in sse_events(blob) if e.get("type") == "message_delta"]
        self.assertEqual(len(deltas), 1)
        usage = deltas[0]["usage"]
        self.assertEqual(usage["input_tokens"], 40, "cached share must move OUT of input_tokens")
        self.assertEqual(usage["cache_read_input_tokens"], 60, "cached share must be priced as cache_read")
        self.assertEqual(usage["output_tokens"], 40)
        self.assertEqual(usage["input_tokens"] + usage["cache_read_input_tokens"], 100, "context total must be preserved (no double-count)")

    def test_buffered_splits_cached_share(self):
        upstream = self.start_server(BufferedUpstream)
        bridge = self.bridge_for(upstream)
        response = json.loads(self.post(bridge, self.base_body(False)))
        usage = response["usage"]
        self.assertEqual(usage["input_tokens"], 30)
        self.assertEqual(usage["cache_read_input_tokens"], 20)
        self.assertEqual(usage["output_tokens"], 5)
        self.assertEqual(usage["input_tokens"] + usage["cache_read_input_tokens"], 50)

    def test_unit_clamps_and_estimate_shape(self):
        # Clamped to the total input figure: uncached share legitimately 0
        # when everything was cached, context total preserved (0+0+50=50).
        self.assertEqual(
            proxy._anthropic_cache_fields_from_usage({"prompt_tokens_details": {"cached_tokens": 999}}, 50),
            {"input_tokens": 0, "cache_read_input_tokens": 50},
        )
        # No provider usage at all (estimate anchor) -> {}.
        self.assertEqual(proxy._anthropic_cache_fields_from_usage(None, 50), {})
        # Provider reports no cached share -> {}.
        self.assertEqual(proxy._anthropic_cache_fields_from_usage({"prompt_tokens": 50}, 50), {})
        # Zero/negative input -> {}.
        self.assertEqual(proxy._anthropic_cache_fields_from_usage({"prompt_tokens_details": {"cached_tokens": 10}}, 0), {})
        # Gateway-exposed top-level cached_tokens also recognized.
        self.assertEqual(
            proxy._anthropic_cache_fields_from_usage({"cached_tokens": 30}, 100),
            {"input_tokens": 70, "cache_read_input_tokens": 30},
        )
        # Sum invariance: input + cache_creation + cache_read equals the
        # previous total when the gateway reports both fields.
        self.assertEqual(
            proxy._anthropic_cache_fields_from_usage({"cached_tokens": 30, "cache_creation_input_tokens": 10}, 100),
            {"input_tokens": 60, "cache_read_input_tokens": 30, "cache_creation_input_tokens": 10},
        )


if __name__ == "__main__":
    unittest.main()
