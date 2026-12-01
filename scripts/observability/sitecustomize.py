"""Auto-enable Traceloop GenAI/OTLP tracing for any Python process.

Placed on PYTHONPATH so future-code.sh's `python3` children (the provider proxy
and src/terminal/sessions.py) are instrumented without code changes. No-op
unless FUTURE_OBSERVABILITY is truthy, and never raises into the host process.
"""
import os

if os.environ.get("FUTURE_OBSERVABILITY", "").lower() in {"1", "true", "yes", "on"}:
    try:
        from traceloop_init import init as _init

        _init(os.environ.get("OTEL_SERVICE_NAME", "future-code"))
    except Exception as _error:  # never break the host process
        print(f"future-observability: init skipped: {_error}", file=os.sys.stderr)
