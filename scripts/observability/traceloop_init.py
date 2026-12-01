#!/usr/bin/env python3
"""Enable Traceloop (OpenLLMetry) GenAI tracing for the Huanxin/Future proxy.

Import this module *before* the code that issues LLM calls, then call init().
Spans are exported over OTLP/HTTP to the local otelcol (127.0.0.1:4318 by
default), which forwards them to Arize Phoenix (127.0.0.1:6006). Kept opt-in so
the proxy stays dependency-free unless observability is explicitly enabled.

Env:
  FUTURE_OBSERVABILITY=1        enable (otherwise init() is a no-op)
  OTEL_EXPORTER_OTLP_ENDPOINT   default http://127.0.0.1:4318
  TRACELOOP_BASE_URL            optional Phoenix direct (http://127.0.0.1:6006)
"""
from __future__ import annotations

import os

_initialized = False


def init(app_name: str = "future-code-proxy") -> bool:
    """Initialise Traceloop once. Returns True when instrumentation is active."""
    global _initialized
    if _initialized:
        return True
    if os.environ.get("FUTURE_OBSERVABILITY", "").lower() not in {"1", "true", "yes", "on"}:
        return False
    try:
        from traceloop.sdk import Traceloop
    except Exception as error:  # pragma: no cover - optional dependency
        print(f"future-observability: traceloop unavailable: {error}", file=os.sys.stderr)
        return False

    endpoint = os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:4318")
    os.environ.setdefault("OTEL_EXPORTER_OTLP_ENDPOINT", endpoint)
    os.environ.setdefault("OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf")
    os.environ.setdefault("TRACELOOP_TRACE_CONTENT", "true")

    # TRACELOOP_BASE_URL makes Traceloop export straight to Phoenix; otherwise it
    # honours OTEL_EXPORTER_OTLP_ENDPOINT (our collector).
    if os.environ.get("TRACELOOP_BASE_URL"):
        Traceloop.init(app_name=app_name, disable_batch=False)
    else:
        Traceloop.init(app_name=app_name, disable_batch=False, api_endpoint=endpoint)
    _initialized = True
    return True
