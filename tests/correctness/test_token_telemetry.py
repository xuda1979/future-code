"""E0 smoke gate: token-efficiency telemetry emits without touching response bytes.

Exercises the HUANXIN_PROXY_TOKEN_TELEMETRY JSONL side-log through real loopback
proxy requests (streamed and buffered) against scripted upstreams. No model API
or credentials.
"""
import importlib.util
import json
import os
from pathlib import Path
import re
import ssl
import tempfile
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("token_telemetry_proxy", ROOT / "future_huanxin_future_proxy.py")
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)


class QuietBridge(proxy.Handler):
    def log_message(self, *args):
        pass


class StreamUpstream(BaseHTTPRequestHandler):
    """Scripted SSE: reasoning + one tool call + usage with cached tokens."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        chunks = [
            {"choices": [{"delta": {"reasoning_content": "think"}, "finish_reason": None}]},
            {"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call-read", "function": {"name": "Read", "arguments": '{"path":"demo.py"}'}}]}, "finish_reason": None}]},
            {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]},
            {"choices": [], "usage": {"prompt_tokens": 100, "completion_tokens": 40, "prompt_tokens_details": {"cached_tokens": 60}}},
        ]
        for chunk in chunks:
            self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")


class BufferedUpstream(BaseHTTPRequestHandler):
    """Scripted JSON response: text + reasoning + usage with cached tokens."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        payload = {
            "id": "chatcmpl-buf",
            "choices": [{"message": {"content": "ok", "reasoning_content": "hmm"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 50, "completion_tokens": 5, "prompt_tokens_details": {"cached_tokens": 20}},
        }
        if not getattr(self.server, "with_usage", True):
            payload.pop("usage")
        self.wfile.write(json.dumps(payload).encode())


class TokenTelemetryTests(unittest.TestCase):
    def setUp(self):
        self.servers = []
        self.temp = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {"FUTURE_CONFIG_DIR": self.temp.name, "HUANXIN_GLM52_RETRIES": "1"})
        self.env.start()
        self.telemetry_path = str(Path(self.temp.name) / "telemetry.jsonl")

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

    def rich_body(self, stream):
        # Future-Messages-shaped request carrying the components the E0
        # counters read: system text, tool schemas, and a tool_result block.
        return {
            "model": "fixture",
            "stream": stream,
            "system": "Be terse.",
            "messages": [
                {"role": "user", "content": "Read demo.py"},
                {"role": "assistant", "content": [{"type": "tool_use", "id": "toolu_1", "name": "Read", "input": {"path": "demo.py"}}]},
                {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": "toolu_1", "content": "print('hi')"},
                    {"type": "text", "text": "Summarize."},
                ]},
            ],
            "tools": [{"name": "Read", "description": "Read a file", "input_schema": {"type": "object", "properties": {"path": {"type": "string"}}}}],
        }

    def post(self, bridge, body):
        request = urllib.request.Request("http://127.0.0.1:%d/v1/messages" % bridge.server_port, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=4) as response:
            return response.read().decode()

    def read_records(self):
        with open(self.telemetry_path, encoding="utf-8") as handle:
            return [json.loads(line) for line in handle if line.strip()]

    @staticmethod
    def normalize(response):
        # Message ids are random per request; everything else must match
        # byte-for-byte between telemetry-on and telemetry-off runs.
        return re.sub(r"msg_[0-9a-f]{32}", "msg_X", response)

    def test_streamed_exchange_emits_one_counter_record(self):
        with patch.dict(os.environ, {"HUANXIN_PROXY_TOKEN_TELEMETRY": self.telemetry_path}):
            upstream = self.start_server(StreamUpstream)
            bridge = self.bridge_for(upstream)
            result = self.post(bridge, self.rich_body(stream=True))
        self.assertIn("event: message_stop", result)
        records = self.read_records()
        self.assertEqual(len(records), 1, "streamed exchange must log exactly one record")
        record = records[0]
        self.assertEqual(record["mode"], "stream")
        self.assertEqual(record["usage_source"], "provider")
        self.assertEqual(record["input_tokens"], 100)
        self.assertEqual(record["output_tokens"], 40)
        self.assertEqual(record["cached_tokens"], 60)
        self.assertEqual(record["uncached_input_share"], 0.4)
        self.assertTrue(record["requested_stream"])
        self.assertEqual(record["n_messages"], 3)
        self.assertEqual(record["tools_count"], 1)
        self.assertEqual(record["system_chars"], len("Be terse."))
        self.assertGreater(record["tools_chars"], 0)
        self.assertEqual(record["tool_result_count"], 1)
        self.assertGreater(record["tool_result_chars"], 0)
        # Output composition: 5 reasoning chars + 18 tool-arg chars, no prose.
        self.assertEqual(record["thinking_chars"], 5)
        self.assertEqual(record["prose_chars"], 0)
        self.assertEqual(record["tool_args_chars"], len('{"path":"demo.py"}'))
        self.assertEqual(record["nonpayload_output_share"], round(5 / 23, 4))
        expected_schema_share = round(((record["system_chars"] + record["tools_chars"]) / 3.5) / 100, 4)
        self.assertEqual(record["schema_policy_share"], expected_schema_share)

    def test_buffered_exchange_emits_one_counter_record(self):
        with patch.dict(os.environ, {"HUANXIN_PROXY_TOKEN_TELEMETRY": self.telemetry_path}):
            upstream = self.start_server(BufferedUpstream)
            bridge = self.bridge_for(upstream)
            result = self.post(bridge, self.rich_body(stream=False))
        payload = json.loads(result)
        self.assertEqual(payload["id"], "chatcmpl-buf")
        records = self.read_records()
        self.assertEqual(len(records), 1, "buffered exchange must log exactly one record")
        record = records[0]
        self.assertEqual(record["mode"], "buffered")
        self.assertEqual(record["id"], "chatcmpl-buf")
        self.assertEqual(record["usage_source"], "provider")
        self.assertEqual(record["input_tokens"], 50)
        self.assertEqual(record["output_tokens"], 5)
        self.assertEqual(record["cached_tokens"], 20)
        self.assertEqual(record["uncached_input_share"], 0.6)
        self.assertFalse(record["requested_stream"])
        self.assertEqual(record["tool_result_count"], 1)
        # Output composition: 3 reasoning chars + 2 text chars, no tool args.
        self.assertEqual(record["thinking_chars"], 3)
        self.assertEqual(record["prose_chars"], 2)
        self.assertEqual(record["tool_args_chars"], 0)
        self.assertEqual(record["nonpayload_output_share"], 1.0)

    def test_missing_upstream_usage_is_reported_as_estimated(self):
        with patch.dict(os.environ, {"HUANXIN_PROXY_TOKEN_TELEMETRY": self.telemetry_path}):
            upstream = self.start_server(BufferedUpstream)
            upstream.with_usage = False
            bridge = self.bridge_for(upstream)
            self.post(bridge, self.rich_body(stream=False))
        records = self.read_records()
        self.assertEqual(len(records), 1)
        record = records[0]
        self.assertEqual(record["usage_source"], "estimated")
        self.assertGreater(record["input_tokens"], 0)
        self.assertGreater(record["output_tokens"], 0)
        self.assertIsNone(record["cached_tokens"])
        self.assertIsNone(record["uncached_input_share"])
        # The schema+policy ratio is still computable from the estimate.
        self.assertIsNotNone(record["schema_policy_share"])

    def test_telemetry_off_writes_no_file_and_response_bytes_are_unchanged(self):
        # A/B gate: with the env var unset no file appears; with it set the
        # client-visible response is byte-identical apart from the random ids.
        upstream = self.start_server(StreamUpstream)
        bridge = self.bridge_for(upstream)
        off_result = self.post(bridge, self.rich_body(stream=True))
        self.assertFalse(os.path.exists(self.telemetry_path), "telemetry wrote a file while disabled")
        with patch.dict(os.environ, {"HUANXIN_PROXY_TOKEN_TELEMETRY": self.telemetry_path}):
            on_result = self.post(bridge, self.rich_body(stream=True))
        self.assertTrue(os.path.exists(self.telemetry_path))
        self.assertEqual(self.normalize(off_result), self.normalize(on_result), "telemetry changed response bytes")

    def test_unwritable_telemetry_path_never_breaks_a_live_exchange(self):
        with patch.dict(os.environ, {"HUANXIN_PROXY_TOKEN_TELEMETRY": self.temp.name}):
            upstream = self.start_server(StreamUpstream)
            bridge = self.bridge_for(upstream)
            result = self.post(bridge, self.rich_body(stream=True))
        self.assertIn("event: message_stop", result)


if __name__ == "__main__":
    unittest.main()
