#!/usr/bin/env python3
"""Small Future Messages -> Huanxin chat-completions proxy for Future Code."""

from __future__ import annotations

import argparse
import hashlib
import ipaddress
import json
import os
import queue
import re
import select
import socket
import ssl
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from types import SimpleNamespace
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlparse

_TRUTHY = {"1", "true", "yes", "on"}
_TRUTHY_NEGATIVE = {"0", "false", "no", "off"}
# X509_V_ERR_CERT_HAS_EXPIRED
_CERT_EXPIRED_CODE = 10
_STREAM_PEER_CHECK_SECONDS = 0.1
_MAX_SSE_LINE_BYTES = 4 * 1024 * 1024

# Total wall-clock budget for one request's upstream connect/retry ladder.
# future-code aborts a silent model request after 180s (model idle deadline)
# and, in persistent mode, immediately replays it -- so a proxy verdict that
# arrives after 180s is never seen: the client stalls and retries into the
# same wedge forever (live: 3.5h of identical retries, 2026-12-10). The whole
# ladder of tries x per-attempt timeout must fit inside this budget; when the
# budget is smaller than the configured ladder, later attempts get the
# remaining time and exhaustion answers 502 immediately.
_DEFAULT_CONNECT_BUDGET_S = 120.0


def _connect_budget_seconds() -> float:
    raw = os.environ.get("HUANXIN_PROXY_CONNECT_BUDGET_S", "")
    try:
        value = float(raw)
    except ValueError:
        return _DEFAULT_CONNECT_BUDGET_S
    return value if value > 0 else _DEFAULT_CONNECT_BUDGET_S


class _ConnectBudget:
    """Wall-clock budget shared by one request's upstream ladder."""

    def __init__(self, seconds: float):
        self.deadline = time.monotonic() + seconds

    def remaining(self) -> float:
        return self.deadline - time.monotonic()

    def expired(self) -> bool:
        return self.remaining() <= 0

_DEBUG_LOG_PATH = os.environ.get("HUANXIN_PROXY_DEBUG_LOG", "").strip()


def debug_log(message: str) -> None:
    if not _DEBUG_LOG_PATH:
        return
    try:
        with open(_DEBUG_LOG_PATH, "a", encoding="utf-8") as handle:
            handle.write(f"{time.strftime('%H:%M:%S')} {message}\n")
    except Exception:
        pass


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--upstream-url", required=True)
    parser.add_argument("--model-name", required=True)
    parser.add_argument(
        "--max-input-chars",
        type=int,
        default=int(os.environ.get("HUANXIN_PROXY_MAX_INPUT_CHARS", "24000")),
    )
    parser.add_argument(
        "--insecure",
        action="store_true",
        default=os.environ.get("HUANXIN_PROXY_INSECURE", "").strip().lower() in _TRUTHY,
        help="Skip upstream TLS certificate verification (also via HUANXIN_PROXY_INSECURE=1).",
    )
    # Compatibility with the legacy supervisor launchers (huanxin-proxy-supervisor
    # and glm52-router loops) that pass credentials as argv: accept them as
    # optional flags, but keep credentials leaking through argv discouraged by
    # preferring the environment first. Only error when neither source supplies
    # an upstream token. Without this, deploying this proxy onto the live
    # supervisor path (which spawns with --upstream-token/--appcode) is rejected
    # by argparse and the supervisor crash-loops.
    parser.add_argument(
        "--upstream-token",
        default="",
        help="Upstream Authorization header value (compat; prefer HUANXIN_PROXY_UPSTREAM_TOKEN env).",
    )
    parser.add_argument(
        "--appcode",
        default="",
        help="Optional API-gateway appcode (JWT) sent as the X-Ca-Key header (compat; prefer HUANXIN_PROXY_APPCODE env). Some Huanxin subscriptions (e.g. deepseekv4_master) require it.",
    )
    args = parser.parse_args()
    # Credentials traditionally come from the environment so they cannot leak
    # through process argv; the argv flags above are accepted for drop-in
    # compatibility with older launchers that spawn this proxy with flags.
    args.upstream_token = (args.upstream_token or os.environ.get("HUANXIN_PROXY_UPSTREAM_TOKEN", "")).strip()
    args.appcode = (args.appcode or os.environ.get("HUANXIN_PROXY_APPCODE", "")).strip()
    if not args.upstream_token:
        parser.error("upstream token is required via --upstream-token or HUANXIN_PROXY_UPSTREAM_TOKEN")
    return args


def write_json(handler: BaseHTTPRequestHandler, status: int, payload: dict[str, Any]) -> None:
    data = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    try:
        handler.send_response(status)
        handler.send_header("Content-Type", "application/json")
        handler.send_header("Content-Length", str(len(data)))
        handler.end_headers()
        handler.wfile.write(data)
    except (BrokenPipeError, ConnectionResetError):
        return


def text_from_content(content: Any) -> str:
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return "" if content is None else str(content)
    parts: list[str] = []
    for item in content:
        if isinstance(item, str):
            parts.append(item)
        elif isinstance(item, dict):
            item_type = item.get("type")
            if item_type == "text" and isinstance(item.get("text"), str):
                parts.append(item["text"])
            elif item_type == "tool_result":
                parts.append(text_from_content(item.get("content", "")))
    return "\n".join(part for part in parts if part)


def estimate_request_input_tokens(body: dict[str, Any]) -> int:
    """Approximate the input token count for a /count_tokens request.

    The upstream chat-completions gateway exposes no tokenizer endpoint, so the
    Anthropic SDK's count_tokens probe would otherwise 404. Without it the
    client falls back to treating raw UTF-8 bytes as tokens, which over-counts
    English text ~4x and makes budget gates (e.g. FileReadTool's max-token
    check) reject files that comfortably fit. We estimate with a chars/3.5
    heuristic over system + messages + tools; real English is ~3.7-4 chars per
    token, so this stays on the conservative (slightly high) side and never
    under-counts a request into an unsafe accept.
    """
    total_chars = 0
    system = body.get("system")
    if isinstance(system, str):
        total_chars += len(system)
    elif system is not None:
        total_chars += len(text_from_content(system))
    for msg in body.get("messages") or []:
        if isinstance(msg, dict):
            total_chars += len(text_from_content(msg.get("content")))
    tools = body.get("tools")
    if tools:
        try:
            total_chars += len(json.dumps(tools, separators=(",", ":")))
        except Exception:
            pass
    return int(total_chars / 3.5 + 0.5)


def estimate_tokens_from_chars(text: str) -> int:
    """Rough token estimate: ~3.5 chars/token for mixed code and text.

    Matches the prompt_tokens_est heuristic used for max_tokens budgeting so
    every usage figure the proxy emits is derived consistently.
    """
    return int(len(text) / 3.5) + 1


def usage_total(usage: dict[str, Any] | None) -> int:
    """Total tokens in an OpenAI-style usage dict; 0 when absent or all-zero."""
    if not isinstance(usage, dict):
        return 0
    return int(usage.get("prompt_tokens") or 0) + int(usage.get("completion_tokens") or 0)


_TELEMETRY_LOCK = threading.Lock()


def _cached_tokens_from_usage(usage: dict[str, Any] | None) -> int | None:
    """Provider-reported cached prompt tokens, or None when not reported.

    OpenAI-style usage carries prompt_tokens_details.cached_tokens; some
    gateways expose cache_read_input_tokens or top-level cached_tokens.
    """
    if not isinstance(usage, dict):
        return None
    details = usage.get("prompt_tokens_details")
    if isinstance(details, dict) and isinstance(details.get("cached_tokens"), int):
        return details["cached_tokens"]
    for key in ("cached_tokens", "cache_read_input_tokens"):
        value = usage.get(key)
        if isinstance(value, int):
            return value
    return None


def _anthropic_cache_fields_from_usage(usage: dict[str, Any] | None, total_input: int) -> dict[str, int]:
    """Anthropic-format cache fields for Future Code's usage accounting.

    Future Code prices cache_read bytes at ~0.1x and reads context tokens as
    input + cache_creation + cache_read + output, so the OpenAI-style TOTAL
    prompt_tokens must be split: the provider-reported cached share moves out
    of input_tokens into cache_read_input_tokens (never double-counted).
    Without this split every Future Code turn billed its full context as
    fresh input (cache hit ratio 0.0% across the largest session
    transcripts) and stats-cache stayed blind.

    Returns a dict overriding input_tokens with the uncached share whenever
    the provider reports a cached share (spread AFTER the input_tokens key),
    so context total stays invariant: input + cache_creation + cache_read
    equals the previous total. Returns {} when the provider reports no
    cached share or the input figure is an estimate (no provider usage),
    keeping estimate-anchored responses byte-compatible with the previous
    shape.
    """
    cached = _cached_tokens_from_usage(usage)
    if cached is None or cached <= 0 or total_input <= 0:
        return {}
    cached = min(cached, total_input)
    creation = usage.get("cache_creation_input_tokens") if isinstance(usage, dict) else None
    creation = creation if isinstance(creation, int) and creation > 0 else 0
    creation = min(creation, max(0, total_input - cached))
    fields: dict[str, int] = {
        "input_tokens": total_input - cached - creation,
        "cache_read_input_tokens": cached,
    }
    if creation > 0:
        fields["cache_creation_input_tokens"] = creation
    return fields


def _output_chars_from_blocks(blocks: list[dict[str, Any]]) -> tuple[int, int, int]:
    """(thinking, prose, tool-argument) char sizes of a content-block list."""
    thinking = prose = tool_args = 0
    for block in blocks:
        if not isinstance(block, dict):
            continue
        if block.get("type") == "thinking" and isinstance(block.get("thinking"), str):
            thinking += len(block["thinking"])
        elif block.get("type") == "text" and isinstance(block.get("text"), str):
            prose += len(block["text"])
        elif block.get("type") == "tool_use":
            tool_args += len(json.dumps(block.get("input") or {}, ensure_ascii=False, separators=(",", ":")))
    return thinking, prose, tool_args


def emit_token_telemetry(
    mode: str,
    msg_id: str,
    model: str,
    input_tokens: int,
    output_tokens: int,
    cached_tokens: int | None,
    usage_source: str,
    body: dict[str, Any] | None,
    thinking_chars: int,
    prose_chars: int,
    tool_args_chars: int,
) -> None:
    """E0 token-efficiency telemetry: one JSONL line per completed exchange.

    Enabled only when HUANXIN_PROXY_TOKEN_TELEMETRY names a writable file.
    Logs the raw components of the four blueprint counters — uncached input
    share, schema+policy tax, observation bloating, non-payload output share
    — plus the per-request ratios computable in isolation. The observation
    bloating ratio needs task-level aggregation (sum of tool_result_chars
    over the final diff), so its components are logged per request. Pure
    observation: never touches request or response bytes, and any failure
    is swallowed so logging can never break a live exchange.
    """
    path = os.environ.get("HUANXIN_PROXY_TOKEN_TELEMETRY", "").strip()
    if not path:
        return
    try:
        messages = body.get("messages") if isinstance(body, dict) else None
        messages = messages if isinstance(messages, list) else []
        tools = body.get("tools") if isinstance(body, dict) else None
        tools = tools if isinstance(tools, list) else []
        system = body.get("system") if isinstance(body, dict) else None
        messages_chars = len(json.dumps(messages, ensure_ascii=False, separators=(",", ":")))
        tools_chars = 0
        for tool in tools:
            if isinstance(tool, (dict, list)):
                tools_chars += len(json.dumps(tool, ensure_ascii=False, separators=(",", ":")))
        if isinstance(system, str):
            system_chars = len(system)
        elif isinstance(system, list):
            system_chars = len(json.dumps(system, ensure_ascii=False, separators=(",", ":")))
        else:
            system_chars = 0
        tool_result_count = 0
        tool_result_chars = 0
        for message in messages:
            content = message.get("content") if isinstance(message, dict) else None
            if not isinstance(content, list):
                continue
            for block in content:
                if isinstance(block, dict) and block.get("type") == "tool_result":
                    tool_result_count += 1
                    tool_result_chars += len(json.dumps(block, ensure_ascii=False, separators=(",", ":")))
        uncached_input_share = None
        if usage_source == "provider" and input_tokens > 0 and cached_tokens is not None:
            uncached_input_share = round(max(0.0, (input_tokens - cached_tokens) / input_tokens), 4)
        schema_policy_share = None
        if input_tokens > 0:
            # Same ~3.5 chars/token heuristic as estimate_tokens_from_chars.
            schema_policy_share = round(((system_chars + tools_chars) / 3.5) / input_tokens, 4)
        output_total_chars = thinking_chars + prose_chars + tool_args_chars
        nonpayload_output_share = None
        if output_total_chars > 0:
            nonpayload_output_share = round((thinking_chars + prose_chars) / output_total_chars, 4)
        record = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "id": msg_id,
            "mode": mode,
            "model": model,
            "requested_stream": bool(body.get("stream")) if isinstance(body, dict) else False,
            "usage_source": usage_source,
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "cached_tokens": cached_tokens,
            "n_messages": len(messages),
            "tools_count": len(tools),
            "messages_chars": messages_chars,
            "system_chars": system_chars,
            "tools_chars": tools_chars,
            "tool_result_count": tool_result_count,
            "tool_result_chars": tool_result_chars,
            "thinking_chars": thinking_chars,
            "prose_chars": prose_chars,
            "tool_args_chars": tool_args_chars,
            "uncached_input_share": uncached_input_share,
            "schema_policy_share": schema_policy_share,
            "nonpayload_output_share": nonpayload_output_share,
        }
        line = json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n"
        with _TELEMETRY_LOCK:
            with open(path, "a", encoding="utf-8") as handle:
                handle.write(line)
    except Exception:
        pass


def append_text_message(messages: list[dict[str, Any]], role: str, text: str) -> None:
    if text:
        messages.append({"role": role, "content": text})


def tool_arguments(value: Any) -> str:
    if isinstance(value, str):
        return value
    if value is None:
        return "{}"
    return json.dumps(value, separators=(",", ":"))


def parse_tool_input(arguments: Any) -> dict[str, Any]:
    # A broken argument string must never become a different, executable
    # {"arguments": ...} object. No-argument tools may omit the payload.
    if arguments is None or arguments == "":
        return {}
    parsed = json.loads(arguments) if isinstance(arguments, str) else arguments
    if not isinstance(parsed, dict):
        raise ValueError("Upstream tool arguments must be a JSON object")
    return parsed


def resolve_tool_id(raw_id: Any, seen: set[str]) -> str:
    """Each result must identify exactly one call within this turn."""
    if raw_id is not None and not isinstance(raw_id, str):
        raise ValueError("Invalid upstream tool call ID")
    call_id = raw_id or f"toolu_{uuid.uuid4().hex[:12]}"
    if call_id in seen:
        raise ValueError("Duplicate upstream tool call ID")
    seen.add(call_id)
    return call_id


def validate_completion(reason: Any, has_tools: bool) -> None:
    if not isinstance(reason, str) or not reason:
        raise ValueError("Upstream response ended without a completion reason")
    if has_tools != (reason == "tool_calls"):
        raise ValueError("Upstream finish reason does not match its tool calls")


def convert_tools(raw_tools: Any) -> list[dict[str, Any]] | None:
    if not isinstance(raw_tools, list):
        return None
    tools: list[dict[str, Any]] = []
    for tool in raw_tools:
        if not isinstance(tool, dict):
            continue
        if tool.get("type") == "function" and isinstance(tool.get("function"), dict):
            function = tool["function"]
            name = function.get("name")
            if not isinstance(name, str) or not name:
                continue
            entry: dict[str, Any] = {"type": "function", "function": {"name": name}}
            if isinstance(function.get("description"), str):
                entry["function"]["description"] = function["description"]
            if isinstance(function.get("parameters"), dict):
                entry["function"]["parameters"] = function["parameters"]
            tools.append(entry)
            continue

        name = tool.get("name")
        if not isinstance(name, str) or not name:
            continue
        entry = {"type": "function", "function": {"name": name}}
        description = tool.get("description")
        input_schema = tool.get("input_schema")
        if isinstance(description, str) and description:
            entry["function"]["description"] = description
        if isinstance(input_schema, dict):
            entry["function"]["parameters"] = input_schema
        tools.append(entry)
    return tools or None


def convert_tool_choice(raw_choice: Any) -> Any:
    if isinstance(raw_choice, str) and raw_choice in {"auto", "none", "required"}:
        return raw_choice
    if not isinstance(raw_choice, dict):
        return None
    choice_type = raw_choice.get("type")
    if choice_type == "auto":
        return "auto"
    if choice_type == "none":
        return "none"
    if choice_type == "any":
        return "required"
    if choice_type == "tool" and isinstance(raw_choice.get("name"), str):
        return {"type": "function", "function": {"name": raw_choice["name"]}}
    if choice_type == "function":
        return raw_choice
    return None


# --- E4: deterministic tool-result distillation (BLUEPRINT.md D) ------------
# Ported from the offline prototype at
# experiments/token-efficiency-20261120/e4-artifacts/e4_distiller.py
# (measured offline A/B @ 4d65e72: -62.0% est tokens on the labeled corpus,
# 10/10 root-cause recall, negative controls verbatim). Env-gated OFF by
# default; the gate is read at call time so the live A/B toggles it without
# a restart and a no-ship leaves zero behavior change. Fail-safe by
# construction: any parse doubt returns the original content verbatim —
# failing evidence keeps its root-cause lines inline (self-diagnosis
# preserved), and only recognized check runners / repeat Reads are touched.

EXIT_MARKER = re.compile(r"^Exit code (\d+)$")

BUN_SUMMARY = re.compile(r"^\s*(\d+) (pass|fail|skip|todo)\s*$")
BUN_EXPECT = re.compile(r"^\s*(\d+) expect\(\) calls\s*$")
BUN_RAN = re.compile(r"^Ran (\d+) tests? across (\d+) files?\. \[([\d.]+m?s)\]\s*$")
BUN_CTX = re.compile(r"^\s*\d+\s*\|")

PYTEST_RAN = re.compile(r"^Ran (\d+) tests? in ([\d.]+)s\s*$")
PYTEST_SECTION = re.compile(r"^=+ (FAILURES|ERRORS) =+$")

CMD_BUN = re.compile(r"\bbun\s+test\b")
CMD_PYTEST = re.compile(r"\bpytest\b")
CMD_UNITTEST = re.compile(r"test_[\w]*\.py")
CMD_CHIP = re.compile(r"chip_check|chip-verification|run_plan")


def _distill_enabled() -> bool:
    return os.environ.get("HUANXIN_PROXY_DISTILL_TOOL_RESULTS", "").strip().lower() in _TRUTHY


def _split_marker(content: str):
    """Split an 'Exit code N' marker line off the content.

    The Future Code CLI renders a failing Bash result as
    'Exit code N\\n' + output (toolErrors getErrorParts — the exit line is
    LEADING and the tool_result carries is_error: true), while the offline
    corpus appended the marker at the end. Accept either position; a marker
    at both ends or in the middle means verbatim."""
    lines = content.splitlines()
    if lines:
        m = EXIT_MARKER.match(lines[-1].strip())
        if m:
            return "\n".join(lines[:-1]), lines[-1].strip()
    if lines:
        m = EXIT_MARKER.match(lines[0].strip())
        if m:
            body = "\n".join(lines[1:]).strip("\n")
            if any(EXIT_MARKER.match(line.strip()) for line in lines[1:]):
                return content, None  # ambiguous extra marker -> verbatim
            return body, lines[0].strip()
    return content, None


def distill_bun(content: str, is_error: bool = False) -> str:
    body, marker = _split_marker(content)
    lines = body.splitlines()
    counts: dict = {}
    ran = None
    for line in lines:
        m = BUN_SUMMARY.match(line)
        if m:
            counts[m.group(2)] = int(m.group(1))
            continue
        m = BUN_EXPECT.match(line)
        if m:
            counts["expect"] = int(m.group(1))
            continue
        m = BUN_RAN.match(line.strip())
        if m:
            ran = m.groups()
    if marker is None and not is_error:
        if "pass" not in counts or ran is None:
            return content  # unrecognized shape -> verbatim (fail-safe)
        if counts.get("fail", 0) > 0 or any(line.startswith("error:") for line in lines):
            return content  # failing run without an exit marker -> verbatim
        extra = f", {counts['expect']} expect() calls" if "expect" in counts else ""
        return (f"EXIT 0 — bun test: {counts['pass']} pass / {counts.get('fail', 0)} fail"
                f"{extra}, {ran[0]} tests across {ran[1]} file(s) [{ran[2]}]")
    # Fail: keep failing block(s) — up to 3 source-context lines before the
    # first error, everything from there on (at-frames, (fail) lines, summary)
    # plus the exit marker. Recall-safe by construction.
    first_err = next((i for i, line in enumerate(lines) if line.startswith("error:")), None)
    if first_err is None:
        return content  # non-zero exit without an error line -> verbatim
    start = first_err
    j, ctx = first_err - 1, 0
    while j >= 0 and ctx < 3:
        if BUN_CTX.match(lines[j]) or re.match(r"^\s+\^", lines[j]):
            start = j
            ctx += 1
            j -= 1
        else:
            break
    out = "\n".join(lines[start:])
    return out + ("\n" + marker if marker else "")


def distill_pytest(content: str, is_error: bool = False) -> str:
    body, marker = _split_marker(content)
    lines = body.splitlines()
    if marker is None and not is_error:
        ran = None
        ok = any(line.strip() == "OK" for line in lines)
        for line in lines:
            m = PYTEST_RAN.match(line.strip())
            if m:
                ran = m.groups()
        if not (ran and ok):
            return content
        return f"EXIT 0 — pytest: {ran[0]} passed in {ran[1]}s (OK)"
    # Fail: keep the FAILURES/ERRORS section(s) onward (tracebacks + short
    # summary + final counts) plus the exit marker; drop only the session
    # header. Recall-safe: all assertion lines live in the kept section.
    section_idx = [i for i, line in enumerate(lines) if PYTEST_SECTION.match(line.strip())]
    if not section_idx:
        return content
    out = "\n".join(lines[min(section_idx):])
    return out + ("\n" + marker if marker else "")


def distill_unittest(content: str, is_error: bool = False) -> str:
    """unittest-style runner output (python3 tests/.../test_x.py). Pass-only
    summarizer: a failing run falls back verbatim (fail-safe)."""
    body, marker = _split_marker(content)
    if marker is not None or is_error:
        return content
    lines = body.splitlines()
    ran = None
    ok = any(line.strip() == "OK" for line in lines)
    for line in lines:
        m = PYTEST_RAN.match(line.strip())
        if m:
            ran = m.groups()
    if not (ran and ok):
        return content
    return f"EXIT 0 — tests: {ran[0]} passed in {ran[1]}s (OK)"


def distill_chip(content: str, is_error: bool = False) -> str:
    """chip-verification runner JSON report -> focused summary.

    Pass: one line. Fail: per-run verdicts with their diagnostic (the root
    cause), coverage misses, requirement verdicts, evidenceDirectory (real
    on-disk logs the model can still Read), exit marker.
    """
    body, marker = _split_marker(content)
    try:
        rep = json.loads(body)
    except Exception:
        return content
    if not isinstance(rep, dict) or "verdict" not in rep or "runs" not in rep:
        return content
    name = rep.get("name", "?")
    verdict = rep["verdict"]
    reqs = ",".join(f"{r.get('id')}={r.get('verdict')}" for r in rep.get("requirements", []))
    if marker is None and not is_error and verdict == "PASS":
        runs = rep.get("runs", [])
        covs = ";".join(f"{c.get('id')}={c.get('fraction')}" for c in rep.get("coverage", []))
        return (f"EXIT 0 — chip-verification '{name}': verdict {verdict}, {len(runs)} runs"
                + (f", requirements {reqs}" if reqs else "")
                + (f", coverage {covs}" if covs else ""))
    out = [f"chip-verification '{name}': verdict {verdict}"]
    for r in rep.get("runs", []):
        diag = (r.get("diagnostic") or "").strip().replace("\n", " | ")
        parts = [f"run {r.get('case')} seed={r.get('seed')}: {r.get('verdict')}"]
        if r.get("error"):
            parts.append(f"error={r['error']}")
        if diag:
            parts.append(f"diagnostic: {diag}")
        out.append(" ".join(parts))
    for c in rep.get("coverage", []):
        uncovered = ",".join(c.get("uncoveredBins") or [])
        out.append(f"coverage {c.get('id')}: {c.get('verdict')}"
                   + (f" uncovered: {uncovered}" if uncovered else ""))
    if reqs:
        out.append(f"requirements: {reqs}")
    if rep.get("evidenceDirectory"):
        out.append(f"evidenceDirectory: {rep['evidenceDirectory']}")
    if marker:
        out.append(marker)
    return "\n".join(out)


def distill_command_output(command: str, content: str, is_error: bool = False) -> str:
    """Route a Bash tool_result by its command string. Unrecognized commands
    (grep, git, ls, ...) pass through byte-identical."""
    if CMD_BUN.search(command):
        return distill_bun(content, is_error)
    if CMD_PYTEST.search(command):
        return distill_pytest(content, is_error)
    if CMD_CHIP.search(command):
        return distill_chip(content, is_error)
    if CMD_UNITTEST.search(command):
        return distill_unittest(content, is_error)
    return content


def convert_messages(body: dict[str, Any]) -> list[dict[str, Any]]:
    messages: list[dict[str, Any]] = []
    system = body.get("system")
    if isinstance(system, str) and system.strip():
        messages.append({"role": "system", "content": system})
    elif isinstance(system, list):
        system_text = text_from_content(system)
        if system_text.strip():
            messages.append({"role": "system", "content": system_text})

    pending_tool_uses: dict[str, Any] = {}
    for message in body.get("messages", []):
        if not isinstance(message, dict):
            continue
        role = message.get("role")
        if role not in {"user", "assistant"}:
            role = "user"
        content = message.get("content", "")
        if not isinstance(content, list):
            append_text_message(messages, role, text_from_content(content))
            continue

        if role == "assistant":
            text_parts: list[str] = []
            tool_calls: list[dict[str, Any]] = []
            for item in content:
                if not isinstance(item, dict):
                    if isinstance(item, str):
                        text_parts.append(item)
                    continue
                item_type = item.get("type")
                if item_type == "text" and isinstance(item.get("text"), str):
                    text_parts.append(item["text"])
                elif item_type == "tool_use" and isinstance(item.get("name"), str):
                    call_id = item.get("id") if isinstance(item.get("id"), str) else f"toolu_{uuid.uuid4().hex[:12]}"
                    pending_tool_uses[call_id] = (item["name"], item.get("input"))
                    tool_calls.append(
                        {
                            "id": call_id,
                            "type": "function",
                            "function": {
                                "name": item["name"],
                                "arguments": tool_arguments(item.get("input")),
                            },
                        }
                    )
            if text_parts or tool_calls:
                entry: dict[str, Any] = {"role": "assistant", "content": "\n".join(text_parts) if text_parts else None}
                if tool_calls:
                    entry["tool_calls"] = tool_calls
                messages.append(entry)
            continue

        user_parts: list[str] = []
        for item in content:
            if not isinstance(item, dict):
                if isinstance(item, str):
                    user_parts.append(item)
                continue
            item_type = item.get("type")
            if item_type == "text" and isinstance(item.get("text"), str):
                user_parts.append(item["text"])
            elif item_type == "tool_result":
                append_text_message(messages, "user", "\n".join(user_parts))
                user_parts = []
                tool_use_id = item.get("tool_use_id")
                if isinstance(tool_use_id, str):
                    content_text = text_from_content(item.get("content", ""))
                    if _distill_enabled():
                        pending = pending_tool_uses.get(tool_use_id)
                        if (
                            pending is not None
                            and pending[0] == "Bash"
                            and isinstance(pending[1], dict)
                            and isinstance(pending[1].get("command"), str)
                        ):
                            content_text = distill_command_output(
                                pending[1]["command"], content_text, is_error=bool(item.get("is_error"))
                            )
                    messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": tool_use_id,
                            "content": content_text,
                        }
                    )
        append_text_message(messages, "user", "\n".join(user_parts))
    return messages


def message_text_len(message: dict[str, Any]) -> int:
    """Chars of prompt material a message contributes upstream: its text
    content plus every tool_call's function name and arguments JSON. Tool-call
    arguments (huge Write/Edit payloads) are serialized into the prompt by the
    upstream, so ignoring them (as this used to) made compact_messages blind to
    most of a tool-heavy Future Code session and oversized payloads slipped
    through, drawing opaque 500s."""
    total = 0
    content = message.get("content")
    if isinstance(content, str):
        total += len(content)
    tool_calls = message.get("tool_calls")
    if isinstance(tool_calls, list):
        for call in tool_calls:
            if not isinstance(call, dict):
                continue
            fn = call.get("function")
            if isinstance(fn, dict):
                total += len(fn.get("name") or "")
                total += len(fn.get("arguments") or "")
    return total


def trim_text_middle(text: str, max_chars: int) -> str:
    if max_chars <= 0:
        return ""
    if len(text) <= max_chars:
        return text
    marker = "\n\n[content compacted by local Huanxin proxy]\n\n"
    if max_chars <= len(marker):
        return marker[:max_chars]
    head_chars = max(0, (max_chars - len(marker)) // 3)
    tail_chars = max(0, max_chars - len(marker) - head_chars)
    return text[:head_chars] + marker + text[-tail_chars:]


def compact_messages(messages: list[dict[str, Any]], max_input_chars: int) -> list[dict[str, Any]]:
    if max_input_chars <= 0:
        return messages
    total = sum(message_text_len(message) for message in messages)
    if total <= max_input_chars:
        return messages

    compacted = [dict(message) for message in messages]
    # tool_calls hold references into the original dicts; copy them so trimming
    # one message never mutates the caller's request body.
    for message in compacted:
        if isinstance(message.get("tool_calls"), list):
            message["tool_calls"] = [
                dict(call) if isinstance(call, dict) else call
                for call in message["tool_calls"]
            ]
            for call in message["tool_calls"]:
                if isinstance(call, dict) and isinstance(call.get("function"), dict):
                    call["function"] = dict(call["function"])
    system_budget = min(6000, max(1000, max_input_chars // 4))
    for message in compacted:
        if message.get("role") == "system" and isinstance(message.get("content"), str):
            message["content"] = trim_text_middle(message["content"], system_budget)

    while sum(message_text_len(message) for message in compacted) > max_input_chars:
        before = sum(message_text_len(message) for message in compacted)
        # Only trim messages whose text CONTENT carries the bulk. A message
        # whose size lives in tool_calls.arguments (message_text_len counts
        # those too) would make trim_text_middle a no-op on its (short)
        # content, wedging this loop at 100% CPU forever (the GLM-5.3
        # --resume hang, 2026-10-31).
        text_candidates = [
            (index, len(message["content"]))
            for index, message in enumerate(compacted)
            if isinstance(message.get("content"), str) and len(message["content"]) > 1000
        ]
        if text_candidates:
            # Trim oversized plain text content first; keep recent messages
            # intact as long as possible so the model retains its latest
            # instructions/results.
            index, current_len = max(text_candidates, key=lambda item: item[1])
            overflow = before - max_input_chars
            target_len = max(1000, current_len - max(overflow, current_len // 3))
            compacted[index]["content"] = trim_text_middle(compacted[index]["content"], target_len)
            if sum(message_text_len(message) for message in compacted) < before:
                continue
            # Trim did not shrink anything (content already <= target but the
            # message still carries tool-arg bulk) — fall through to eviction.
        # Remaining bulk is tool_calls arguments. NEVER trim argument JSON: the
        # Remaining bulk is tool_calls arguments. NEVER trim argument JSON: the
        # Huanxin upstream 500s on requests whose tool_call arguments it cannot
        # re-parse (measured 2026-10-30 on GLM-5.3/cmri). Instead evict the
        # OLDEST complete tool turn (the assistant tool_calls message plus its
        # paired tool-result messages), replacing it with a short note, which
        # preserves the alternation structure the upstream validates.
        evicted = False
        for index, message in enumerate(compacted):
            tool_calls = message.get("tool_calls")
            if not isinstance(tool_calls, list) or not tool_calls:
                continue
            # Collect this turn's tool-result messages (they immediately follow
            # in role order; tolerate interleaved text messages by tool_call_id).
            call_ids = {
                call.get("id")
                for call in tool_calls
                if isinstance(call, dict) and isinstance(call.get("id"), str)
            }
            drop_indices = [index]
            for later in range(index + 1, len(compacted)):
                later_msg = compacted[later]
                if later_msg.get("role") == "tool" and later_msg.get("tool_call_id") in call_ids:
                    drop_indices.append(later)
            note = "Context trimmed by local Huanxin proxy: an older tool-use turn was dropped to fit the window."
            first = drop_indices[0]
            compacted[first] = {
                "role": "user",
                "content": note,
            }
            for later in sorted(drop_indices[1:], reverse=True):
                del compacted[later]
            evicted = True
            break
        if not evicted:
            break
    return compacted


def dedup_repeat_reads(messages: list[dict[str, Any]]) -> None:
    """Collapse repeat Read results to a one-line pointer, in place (E4).

    Runs AFTER compaction, on the final message list: a pointer is emitted
    only when the identical verbatim copy is still present earlier in this
    same list, so compaction evicting the first Read turn can never leave a
    dangling pointer (evicted turns drop their tool result together with the
    call). Keyed on (file_path, sha256(content)) — a changed file never
    dedups. Any shape doubt leaves the message verbatim (fail-safe).
    """
    call_args: dict[str, Any] = {}
    seen: set[tuple[str, str]] = set()
    for message in messages:
        if not isinstance(message, dict):
            continue
        if message.get("role") == "assistant" and isinstance(message.get("tool_calls"), list):
            for call in message["tool_calls"]:
                if not (isinstance(call, dict) and isinstance(call.get("id"), str)):
                    continue
                function = call.get("function")
                if not (isinstance(function, dict) and function.get("name") == "Read"):
                    continue
                try:
                    args = json.loads(function.get("arguments") or "{}")
                except Exception:
                    continue
                if isinstance(args, dict):
                    call_args[call["id"]] = args
            continue
        if message.get("role") != "tool" or not isinstance(message.get("tool_call_id"), str):
            continue
        args = call_args.get(message["tool_call_id"])
        file_path = args.get("file_path") if isinstance(args, dict) else None
        content = message.get("content")
        if not (isinstance(file_path, str) and isinstance(content, str)) or not content:
            continue
        sha = hashlib.sha256(content.encode("utf-8", "surrogatepass")).hexdigest()
        key = (file_path, sha)
        if key in seen:
            message["content"] = (
                f"[Unchanged sha256:{sha[:12]} — identical Read of "
                f"{file_path} already in context above]"
            )
        else:
            seen.add(key)


def request_text(body: dict[str, Any], max_chars: int = 12000) -> str:
    parts: list[str] = []
    system = body.get("system")
    if isinstance(system, str):
        parts.append(system)
    elif isinstance(system, list):
        parts.append(text_from_content(system))
    for message in body.get("messages", []):
        if not isinstance(message, dict):
            continue
        parts.append(text_from_content(message.get("content", "")))
        if sum(len(part) for part in parts) >= max_chars:
            break
    return "\n\n".join(part for part in parts if part)[-max_chars:]


def is_compaction_like_request(body: dict[str, Any]) -> bool:
    system = body.get("system")
    system_text = ""
    if isinstance(system, str):
        system_text = system
    elif isinstance(system, list):
        system_text = text_from_content(system)
    system_text = system_text.lower()
    strong_markers = (
        "compaction",
        "compact the conversation",
        "summarize the conversation",
        "older context",
        "preserve decisions",
        "conversation summary",
    )
    return any(marker in system_text for marker in strong_markers)


def is_compaction_upstream_failure(status: int, payload: dict[str, Any]) -> bool:
    if status not in {HTTPStatus.INTERNAL_SERVER_ERROR, HTTPStatus.BAD_GATEWAY}:
        return False
    error = payload.get("error")
    if isinstance(error, dict):
        message = str(error.get("message") or error)
        error_type = str(error.get("type") or "")
    else:
        message = str(error)
        error_type = ""
    message = message.lower()
    error_type = error_type.lower()
    return (
        "window limit" in message
        or "internal server error" in message
        or "remote end closed connection" in message
        or "upstream_connection_error" in error_type
    )


def local_compaction_response(server: ThreadingHTTPServer, body: dict[str, Any], upstream: dict[str, Any]) -> dict[str, Any]:
    source = request_text(body, 10000)
    fallback_note = (
        "Local compaction fallback: the Huanxin GLM 5.2 upstream rejected the "
        "compaction request, so this proxy preserved a trimmed context excerpt "
        "instead of returning an API 500."
    )
    excerpt = trim_text_middle(source, 7000)
    text = f"{fallback_note}\n\nPreserved context excerpt:\n{excerpt}".strip()
    # Report a positive usage anchor: the compaction request had a real prompt
    # (the whole conversation) and this fallback emits a real response. All-zero
    # usage would make Future Code's context accounting read ~0 tokens and
    # suppress the very autocompact that this fallback is trying to help.
    return {
        "id": f"msg_{uuid.uuid4().hex}",
        "type": "message",
        "role": "assistant",
        "model": body.get("model") or server.model_name,  # type: ignore[attr-defined]
        "content": [{"type": "text", "text": text}],
        "stop_reason": "end_turn",
        "stop_sequence": None,
        "usage": {
            "input_tokens": estimate_tokens_from_chars(json.dumps(body.get("messages") or [], ensure_ascii=False)),
            "output_tokens": estimate_tokens_from_chars(text),
        },
    }


def _is_expired_cert_error(exc: BaseException) -> bool:
    reason = getattr(exc, "reason", exc)
    if isinstance(reason, ssl.SSLCertVerificationError):
        if getattr(reason, "verify_code", None) == _CERT_EXPIRED_CODE:
            return True
    return "certificate has expired" in str(exc).lower()


def _should_bypass_env_proxy(host: str) -> bool:
    """Decide whether an upstream host must bypass $http_proxy/$https_proxy.

    urllib's own no_proxy handling only understands exact hosts and domain
    suffixes. Operators routinely write CIDR ranges in no_proxy (e.g.
    "192.168.0.0/16") and curl honors them, so a LAN inference gateway gets
    silently routed through the interactive proxy whenever one is exported.
    If that proxy is down (or refuses LAN targets) every upstream attempt
    fails with ConnectionRefusedError and Future Code surfaces
    "Huanxin inference gateway unavailable after bounded streaming retries".
    Match curl instead: exact hosts, domain suffixes and IP/CIDR entries.
    """
    host = (host or "").strip().strip("[]").lower()
    if not host:
        return False
    if urllib.request.proxy_bypass(host):
        return True
    raw = os.environ.get("no_proxy") or os.environ.get("NO_PROXY") or ""
    if raw.strip() == "*":
        return True
    try:
        host_ip = ipaddress.ip_address(host)
    except ValueError:
        host_ip = None
    for entry in raw.split(","):
        entry = entry.strip().lower()
        if not entry:
            continue
        # CIDR (and bare-IP) entries: only meaningful for IP-literal hosts.
        try:
            network = ipaddress.ip_network(entry, strict=False)
        except ValueError:
            network = None
        if network is not None:
            if host_ip is not None and host_ip in network:
                return True
            continue
        if entry.startswith("."):
            entry = entry[1:]
        if host == entry or host.endswith("." + entry):
            return True
    return False


# Opener construction is cheap but not free; upstream SSL contexts live for
# the whole process, so cache one opener per (bypass, context) pair.
_OPENER_CACHE: dict[tuple[bool, int], tuple[ssl.SSLContext, urllib.request.OpenerDirector]] = {}
_OPENER_CACHE_LOCK = threading.Lock()


def _upstream_urlopen(request: urllib.request.Request, timeout: float, context: ssl.SSLContext):
    """Open an upstream request with curl-compatible no_proxy semantics.

    When the request host is covered by no_proxy (including the CIDR ranges
    urllib cannot evaluate by itself), connect directly instead of through
    $http_proxy/$https_proxy. Otherwise keep urllib's default environment
    proxy behavior so proxies that are genuinely required keep working.
    """
    host = urlparse(request.full_url).hostname or ""
    bypass = _should_bypass_env_proxy(host)
    key = (bypass, id(context))
    with _OPENER_CACHE_LOCK:
        cached = _OPENER_CACHE.get(key)
        if cached is not None and cached[0] is context:
            opener = cached[1]
        else:
            # ProxyHandler({}) disables proxies; ProxyHandler() reads the
            # environment/system defaults, which is urllib's normal behavior.
            proxy_handler = urllib.request.ProxyHandler({}) if bypass else urllib.request.ProxyHandler()
            opener = urllib.request.build_opener(
                proxy_handler,
                urllib.request.HTTPSHandler(context=context),
            )
            _OPENER_CACHE[key] = (context, opener)
    if bypass:
        debug_log("upstream %s bypasses env http_proxy per no_proxy" % host)
    return opener.open(request, timeout=timeout)


def _perform_upstream(request: urllib.request.Request, context: ssl.SSLContext, connect_budget: "_ConnectBudget | None" = None) -> tuple[int, dict[str, Any]]:
    timeout = int(os.environ.get("HUANXIN_GLM52_UPSTREAM_TIMEOUT", "60"))
    if connect_budget is not None:
        remaining = connect_budget.remaining()
        if remaining <= 0:
            raise TimeoutError("upstream connect budget exhausted before connect")
        timeout = min(timeout, remaining)
    with _upstream_urlopen(request, timeout, context) as response:
        response_body = response.read().decode("utf-8")
        content_type = response.headers.get("Content-Type", "")
        if "text/event-stream" in content_type or response_body.lstrip().startswith("data:"):
            return response.getcode(), parse_chat_stream(response_body)
        return response.getcode(), json.loads(response_body)


def _client_disconnected(handler: BaseHTTPRequestHandler) -> bool:
    connection = getattr(handler, "connection", None)
    if connection is None:
        return False
    try:
        readable, _, _ = select.select([connection], [], [], 0)
        # The complete POST body has been consumed. A peer FIN during a live
        # reply means the streaming client has abandoned this request.
        return bool(readable) and not connection.recv(1, socket.MSG_PEEK)
    except (BlockingIOError, InterruptedError, ValueError):
        return False
    except OSError:
        return True


def _wait_for_stream_retry(handler: BaseHTTPRequestHandler, delay: float) -> bool:
    until = time.monotonic() + delay
    while not _client_disconnected(handler):
        remaining = until - time.monotonic()
        if remaining <= 0:
            return True
        time.sleep(min(remaining, _STREAM_PEER_CHECK_SECONDS))
    return False


def _stream_seconds(name: str, default: float) -> float:
    try:
        value = float(os.environ.get(name, ""))
    except ValueError:
        return default
    return value if 0 < value <= 86400 else default


class StreamRelayTimeout(TimeoutError):
    """A bounded SSE relay expired; its message is safe to send downstream."""


def is_upstream_timeout(value: BaseException) -> bool:
    """Whether ``value`` marks an upstream idle/read timeout.

    ``socket.timeout`` is an alias of ``TimeoutError`` only on Python >= 3.10;
    on 3.9 it is a plain ``OSError`` subclass, so checking ``TimeoutError``
    alone silently misclassifies idle-limit timeouts when the launcher resolves
    a 3.9 interpreter.
    """
    return isinstance(value, (TimeoutError, socket.timeout))


def tool_call_deltas(deltas: Any, calls: dict[int, Any]):
    """Normalize both SSE paths without discarding malformed batch members."""
    if deltas is None:
        return
    if not isinstance(deltas, list):
        raise ValueError("Invalid upstream tool calls")
    frame_ids: set[str] = set()
    for position, raw in enumerate(deltas):
        if not isinstance(raw, dict):
            raise ValueError("Invalid upstream tool delta")
        call_id = raw.get("id")
        if call_id is not None and not isinstance(call_id, str):
            raise ValueError("Invalid upstream tool call ID")
        if call_id:
            # Distinct entries in this frame must not be joined by ID into
            # one valid-looking call. Later frames may continue the same ID.
            if call_id in frame_ids:
                raise ValueError("Duplicate upstream tool call ID")
            frame_ids.add(call_id)
        index = raw.get("index")
        if index is None:
            # Gateways sometimes omit indices on self-contained calls. A
            # different ID starts a new call, even in a later SSE frame.
            index = position
            if call_id and calls:
                index = next((i for i, call in calls.items() if call.get("id") == call_id), position)
                if index in calls and calls[index].get("id") not in (None, call_id):
                    index = max(calls) + 1
            elif len(calls) > 1 and len(deltas) == 1:
                raise ValueError("Ambiguous upstream tool fragment")
        if type(index) is not int or index < 0:
            raise ValueError("Invalid upstream tool index")
        function = raw.get("function")
        if function is None:
            # Some providers send the call ID before its function.
            function = {}
        if not isinstance(function, dict):
            raise ValueError("Invalid upstream tool function")
        arguments = function.get("arguments")
        if isinstance(arguments, dict):
            arguments = tool_arguments(arguments)
        if arguments is not None and not isinstance(arguments, str):
            raise ValueError("Invalid upstream tool arguments")
        name = function.get("name")
        if name is not None and not isinstance(name, str):
            raise ValueError("Invalid upstream tool name")
        previous = calls.get(index)
        if previous:
            if call_id and previous.get("id") and call_id != previous["id"]:
                raise ValueError("Upstream changed tool call ID")
            previous_name = previous.get("function", previous).get("name")
            if name and previous_name and name != previous_name:
                raise ValueError("Upstream changed tool name")
        yield index, call_id, name, arguments


def validate_tool_indices(calls: dict[int, Any]) -> None:
    # Deltas may arrive out of order. A gap at completion means a missing
    # call, and a sparse index must never cause a large placeholder allocation.
    if calls and max(calls) != len(calls) - 1:
        raise ValueError("Missing upstream tool call")


def merge_delta(message: dict[str, Any], delta: dict[str, Any], calls: dict[int, Any]) -> None:
    content = delta.get("content")
    if isinstance(content, str):
        message["content"] = str(message.get("content") or "") + content
    for key in ("reasoning", "reasoning_content"):
        value = delta.get(key)
        if isinstance(value, str):
            message[key] = str(message.get(key) or "") + value
    for index, call_id, name, arguments in tool_call_deltas(delta.get("tool_calls"), calls):
        entry = calls.setdefault(index, {"type": "function", "function": {}})
        if isinstance(call_id, str) and call_id:
            entry["id"] = call_id
        function = entry["function"]
        if isinstance(name, str) and name:
            function["name"] = name
        if arguments is not None:
            function["arguments"] = function.get("arguments", "") + arguments


def decode_stream_data(line: str) -> dict[str, Any] | None:
    line = line.strip()
    if not line.startswith("data:"):
        return None
    data = line[len("data:"):].strip()
    if not data or data == "[DONE]":
        return None
    try:
        chunk = json.loads(data)
    except (ValueError, TypeError) as exc:
        raise ValueError("Upstream sent malformed stream data") from exc
    if not isinstance(chunk, dict) or "error" in chunk:
        raise ValueError("Upstream reported an invalid or failed stream")
    return chunk


def parse_chat_stream(stream_body: str) -> dict[str, Any]:
    response: dict[str, Any] = {
        "id": f"chatcmpl_{uuid.uuid4().hex}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": "glm5.2",
        "choices": [{"index": 0, "message": {"role": "assistant", "content": ""}, "finish_reason": None}],
    }
    message = response["choices"][0]["message"]
    calls: dict[int, Any] = {}
    for line in stream_body.splitlines():
        if is_stream_done_line(line):
            break
        chunk = decode_stream_data(line)
        if chunk is None:
            continue
        if isinstance(chunk.get("id"), str):
            response["id"] = chunk["id"]
        if isinstance(chunk.get("created"), int):
            response["created"] = chunk["created"]
        if isinstance(chunk.get("model"), str):
            response["model"] = chunk["model"]
        choices = chunk.get("choices")
        # Capture usage BEFORE the empty-choices early-continue: the terminal
        # chunk emitted under stream_options.include_usage carries the usage
        # payload with choices: [] — the old order dropped it on the floor.
        usage = chunk.get("usage")
        if isinstance(usage, dict):
            response["usage"] = usage
        if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
            continue
        delta = choices[0].get("delta")
        if isinstance(delta, dict):
            merge_delta(message, delta, calls)
        finish_reason = choices[0].get("finish_reason")
        if isinstance(finish_reason, str):
            response["choices"][0]["finish_reason"] = finish_reason
    if calls:
        validate_tool_indices(calls)
        message["tool_calls"] = [calls[i] for i in range(len(calls))]
    return response


def server_is_glm52(server: ThreadingHTTPServer) -> bool:
    if getattr(server, 'profile_route', False):
        return False
    return str(getattr(server, "model_name", "")).lower() in {"glm5.2", "glm-5.2"}


def _is_glm53(server: ThreadingHTTPServer) -> bool:
    if getattr(server, 'profile_route', False):
        return False
    return str(getattr(server, "model_name", "")).lower() in {"glm5.3", "glm-5.3", "glm-5.3"}


def window_policy_enabled(server: ThreadingHTTPServer) -> bool:
    """The shared prompt+output context-window policy applies to every Huanxin
    GLM route (5.2 and 5.3 both enforce prompt+max_tokens <= window with a
    bare HTTP 500). Opt out with HUANXIN_WINDOW_POLICY=0."""
    flag = os.environ.get("HUANXIN_WINDOW_POLICY", "1").strip().lower()
    return flag not in _TRUTHY_NEGATIVE and (server_is_glm52(server) or _is_glm53(server))


def _default_context_window(server: ThreadingHTTPServer) -> str:
    """GLM 5.3 on cmri enforces prompt_tokens + max_tokens <= 202,752
    (204,800 total minus ~2,048 reserved, measured 2026-10-30). GLM 5.2 keeps
    its historical 131,072 default."""
    return "202752" if _is_glm53(server) else "131072"


def chat_completions_url(base_url: str) -> str:
    """Normalize an OpenAI-compatible endpoint to a chat-completions URL.

    Accepts a bare host, a host with a path, a .../v1 base URL, or an already
    complete .../chat/completions URL. The Huanxin side-route secrets store the
    complete form, so appending the suffix unconditionally produced
    .../v1/chat/completions/v1/chat/completions and every dp4 turn got a 404.
    """
    url = base_url.strip().rstrip("/")
    if url.endswith("/chat/completions"):
        return url
    suffix = "/chat/completions" if urlparse(url).path.strip("/") else "/v1/chat/completions"
    return url + suffix


def target_is_deepseek(server: ThreadingHTTPServer, body: dict[str, Any]) -> bool:
    """True when this request targets the DeepSeek-V4 family, either by name
    or by dp4-side-route configuration.

    Distinct from request_routes_to_dp4: a session may run DeepSeek as its
    ONLY model (e.g. Future Code launched with --model DeepSeek-v4.1 against
    a bare proxy with no HUANXIN_DP4_* env) — in that case body["model"] is
    "DeepSeek-v4.1" and the proxy-wide upstream is a qdlake DeepSeek
    subscription, so no side-route fires. Both shapes must get the large
    input budget; the old budget logic keyed only on the literal "dp4"
    side-route and silently squeezed DeepSeek sessions into the GLM default
    (--max-input-chars, e.g. 24000), which compact_messages then satisfied
    by evicting the oldest tool turn on nearly every request, destroying
    accumulated work and looping the session (weight-space-programming,
    2026-12-03)."""
    if getattr(server, 'profile_route', False):
        return False
    model = body.get("model")
    if isinstance(model, str) and "deepseek" in model.strip().lower():
        return True
    server_model = str(getattr(server, "model_name", "")).lower()
    if "deepseek" in server_model:
        return True
    if model == "dp4" or server_model == "dp4":
        return True
    return False


def request_routes_to_dp4(body: dict[str, Any]) -> bool:
    """True when THIS request asks for the 'dp4' model and a dp4 side-route
    is configured in the proxy's environment. Lets a single proxy instance
    (e.g. the default cmri/GLM-5.3 one) send 'dp4' turns to the aihuanxin
    DeepSeek-V4 subscription instead of the gateway that would 404 on it.
    The upstream model id itself is remapped separately via
    HUANXIN_DP4_ROUTE_MODEL (see build_upstream_body)."""
    model = body.get("model")
    if not (isinstance(model, str) and model.strip().lower() == "dp4"):
        return False
    return bool(os.environ.get("HUANXIN_DP4_BASE_URL", "").strip()) and bool(
        os.environ.get("HUANXIN_DP4_API_KEY", "").strip()
    )


def request_routes_to_glm53flash(body: dict[str, Any]) -> bool:
    """True when THIS request asks for the 'GLM-5.3-Flash-W8A8' model and a
    GLM-5.3-Flash-W8A8 qdlake side-route is configured in the proxy's
    environment. Mirrors the dp4 side-route pattern: the default gateway has
    no such model, so these turns go to the aihuanxin model-subscribe
    endpoint instead. The upstream model id itself is remapped separately via
    HUANXIN_GLM53FLASH_UPSTREAM_MODEL (see build_upstream_body)."""
    model = body.get("model")
    if not (isinstance(model, str) and model.strip().lower() == "glm-5.3-flash-w8a8"):
        return False
    return bool(os.environ.get("HUANXIN_GLM53FLASH_BASE_URL", "").strip()) and bool(
        os.environ.get("HUANXIN_GLM53FLASH_API_KEY", "").strip()
    )


# The aihuanxin DeepSeek-V4 subscription (the dp4 side-route) serves the id
# "deepseek_v4". This is deliberately NOT HUANXIN_DP4_UPSTREAM_MODEL: that
# variable also names the CMRI base gateway's legacy dp4 alias ("DeepSeek-V4"),
# and cmri.env exports exactly that. A caller environment that has sourced
# cmri.env therefore used to corrupt the side-route request into a 404
# "subscription route not found" (the gateway has no "DeepSeek-V4" route).
# HUANXIN_DP4_ROUTE_MODEL overrides the side-route id when a deployment needs a
# different subscription name.
DP4_ROUTE_DEFAULT_MODEL = "deepseek_v4"

# DeepSeek-V4 accepts far more input than the GLM-5.3 cmri route's compressed
# window, and its tool-heavy use (write/edit tool_call arguments serialized
# into the prompt) exceeds the 24000-char GLM default within a handful of
# turns. When no explicit budget is configured, do not inherit the proxy-wide
# small default for DeepSeek-family targets.
DEEPSEEK_DEFAULT_MAX_INPUT_CHARS = 200000


def _target_glm_family(server: ThreadingHTTPServer) -> str | None:
    """Return the GLM family ("glm52" or "glm53") a request targets by its
    server model name, or None for non-GLM targets / profile routes.

    GLM 5.2 and 5.3 share the proxy's prompt+output context-window policy
    (window_policy_enabled) and both reject prompt_tokens + max_tokens above
    the window with an HTTP 500, so they need an input budget sized to their
    real window rather than the proxy-wide 24000-char default (which made
    compact_messages evict the oldest tool turn every request, exactly the
    weight-space-programming stuck-loop mechanism)."""
    if getattr(server, "profile_route", False):
        return None
    model = str(getattr(server, "model_name", "")).lower()
    if model in {"glm5.2", "glm-5.2"}:
        return "glm52"
    if model in {"glm5.3", "glm-5.3"}:
        return "glm53"
    return None


# GLM 5.2/5.3 share a prompt+output window (default 131072 / 202752 tokens)
# and ~3.5 chars/token is the proxy's own estimate (see the window policy), so
# the input budget defaults to the window in chars. Operators can shrink it
# per family with HUANXIN_GLM52_MAX_INPUT_CHARS / HUANXIN_GLM53_MAX_INPUT_CHARS.
def _glm_default_max_input_chars(server: ThreadingHTTPServer) -> int:
    try:
        window = int(os.environ.get("HUANXIN_GLM52_CONTEXT_WINDOW", _default_context_window(server)))
    except ValueError:
        window = int(_default_context_window(server))
    return int(window * 3.5)


def build_upstream_body(server: ThreadingHTTPServer, body: dict[str, Any], force_stream: bool | None = None) -> dict[str, Any] | None:
    # DeepSeek-family turns get their own (much larger) input budget: the
    # aihuanxin/qdlake DeepSeek-V4 subscriptions accept far more input than
    # the proxy-wide default (--max-input-chars, e.g. 24000 for the cmri
    # GLM-5.3 default). Env override HUANXIN_DP4_MAX_INPUT_CHARS applies to
    # every DeepSeek target; when unset, fall back to a genuinely large
    # DeepSeek-specific default instead of the GLM one (the old code's
    # `str(max_input_chars)` fallback inherited 24000 and compact_messages
    # then trimmed the oldest tool turn on essentially every request).
    max_input_chars = int(getattr(server, "max_input_chars", 24000))
    if not getattr(server, 'profile_route', False) and request_routes_to_glm53flash(body):
        try:
            max_input_chars = int(os.environ.get("HUANXIN_GLM53FLASH_MAX_INPUT_CHARS", str(max_input_chars)))
        except ValueError:
            pass
    if not getattr(server, 'profile_route', False) and target_is_deepseek(server, body):
        try:
            max_input_chars = int(os.environ.get("HUANXIN_DP4_MAX_INPUT_CHARS", str(DEEPSEEK_DEFAULT_MAX_INPUT_CHARS)))
        except ValueError:
            pass
    elif not getattr(server, 'profile_route', False):
        # DeepSeek-targeted requests on a GLM-named server keep the DeepSeek
        # budget (above); pure GLM targets still at the proxy-wide default
        # budget (24000, i.e. --max-input-chars unset) get it sized to their
        # real prompt+output window instead — the same destructive
        # oldest-tool-turn eviction that looped weight-space, since the window
        # policy then assumes the prompt correctly fits ~131072/202752 tokens
        # while compact_messages already dropped older work. Operators who
        # deliberately cap input can keep their explicit --max-input-chars, or
        # set HUANXIN_GLM52_MAX_INPUT_CHARS / HUANXIN_GLM53_MAX_INPUT_CHARS.
        glm_family = _target_glm_family(server)
        if glm_family is not None and max_input_chars <= 24000:
            env_key = "HUANXIN_GLM52_MAX_INPUT_CHARS" if glm_family == "glm52" else "HUANXIN_GLM53_MAX_INPUT_CHARS"
            try:
                max_input_chars = int(os.environ.get(env_key, "") or _glm_default_max_input_chars(server))
            except ValueError:
                max_input_chars = _glm_default_max_input_chars(server)
    messages = compact_messages(convert_messages(body), max_input_chars)
    if not messages:
        return None
    if _distill_enabled():
        dedup_repeat_reads(messages)

    is_glm52 = server_is_glm52(server)
    upstream_body: dict[str, Any] = {
        "messages": messages,
        "stream": is_glm52 if force_stream is None else force_stream,
    }
    # Always include the model field in the upstream body. Some OpenAI-compatible
    # upstreams (notably CMRI dev.cmri.cn/icoder) return HTTP 500
    # "服务器端错误，请稍后再试" when the model field is absent, even though the
    # proxy was launched with --model-name. Prefer the client-supplied model
    # (body["model"]) when present; otherwise fall back to server.model_name.
    # The local alias "glm5.2" maps to a provider-specific upstream model id.
    # Default to the old dev.cmri.cn id ("glm-5.2") for backward compatibility;
    # the cmri provider on 172.23.31.2 overrides this via
    # HUANXIN_GLM52_UPSTREAM_MODEL (set to "glm5.2" in cmri.env).
    upstream_model = body.get("model") or getattr(server, "model_name", "")
    if not getattr(server, 'profile_route', False) and isinstance(upstream_model, str) and upstream_model.lower() == "glm5.2":
        upstream_model = os.environ.get("HUANXIN_GLM52_UPSTREAM_MODEL", "glm-5.2")
    if not getattr(server, 'profile_route', False) and isinstance(upstream_model, str) and upstream_model.lower() == "dp4":
        # The 'dp4' alias is overloaded: the base gateway resolves it through
        # HUANXIN_DP4_UPSTREAM_MODEL, while the aihuanxin side-route has its own
        # id. Resolve against the route actually being taken so a CMRI alias in
        # the environment cannot leak into the subscription request.
        if request_routes_to_dp4(body):
            upstream_model = os.environ.get("HUANXIN_DP4_ROUTE_MODEL", DP4_ROUTE_DEFAULT_MODEL).strip() or DP4_ROUTE_DEFAULT_MODEL
        else:
            upstream_model = os.environ.get("HUANXIN_DP4_UPSTREAM_MODEL", upstream_model)
    if not getattr(server, 'profile_route', False) and isinstance(upstream_model, str) and upstream_model.lower() == "glm-5.3-flash-w8a8":
        default_glm53 = "glm53-flash" if request_routes_to_glm53flash(body) else upstream_model
        upstream_model = os.environ.get("HUANXIN_GLM53FLASH_UPSTREAM_MODEL", default_glm53)
    if upstream_model:
        upstream_body["model"] = upstream_model
    send_reasoning_params = os.environ.get("HUANXIN_GLM52_SEND_REASONING_PARAMS", "1").strip().lower() in _TRUTHY
    if is_glm52 and send_reasoning_params:
        upstream_body["thinking"] = {"type": "enabled"}
        output_config = body.get("output_config")
        requested_effort = output_config.get("effort") if isinstance(output_config, dict) else None
        if requested_effort not in {"low", "medium", "high", "max"}:
            requested_effort = os.environ.get("HUANXIN_GLM52_REASONING_EFFORT", "max").strip().lower()
        if requested_effort not in {"low", "medium", "high", "max"}:
            requested_effort = "max"
        upstream_body["reasoning_effort"] = requested_effort
    elif _is_glm53(server) and os.environ.get(
        "HUANXIN_GLM53_SEND_REASONING_PARAMS", "0"
    ).strip().lower() in _TRUTHY:
        # E5 (token-efficiency plan): forward the client's per-request effort
        # to GLM-5.3 too. Unlike the 5.2 wiring above, NO default effort is
        # injected — when the CLI sends no output_config.effort the param is
        # omitted, so the model's own default reasoning mode decides. This
        # keeps the ON arm fully host-controlled (the CLI's routine-turn
        # router decides when to send "low") and the OFF arm byte-identical
        # to today's behavior. Default OFF.
        output_config = body.get("output_config")
        requested_effort = output_config.get("effort") if isinstance(output_config, dict) else None
        if requested_effort in {"low", "medium", "high", "max"}:
            upstream_body["reasoning_effort"] = requested_effort
    tools = convert_tools(body.get("tools"))
    if tools:
        upstream_body["tools"] = tools
        tool_choice = convert_tool_choice(body.get("tool_choice"))
        if tool_choice is not None:
            upstream_body["tool_choice"] = tool_choice
    if window_policy_enabled(server):
        # The Huanxin upstream models (GLM 5.2 and GLM 5.3 alike) share one
        # context window between the prompt and the generated output, and
        # reject prompt_tokens + max_tokens > window with an opaque HTTP 500
        # ("Window limit exceeded" for 5.2, generic internal_error for 5.3 —
        # measured on cmri: 184,292-token prompt + 18,460 OK, +18,461 fails).
        # Forcing a huge max_tokens leaves no room for the prompt once the
        # conversation grows, so Future Code hangs in retry backoff. Size the
        # output cap to fit the remaining window instead (respecting the
        # client's requested max_tokens). This does NOT touch GLM's "full
        # power" reasoning (thinking + reasoning_effort=max stay enabled above).
        window = int(os.environ.get("HUANXIN_GLM52_CONTEXT_WINDOW", _default_context_window(server)))
        safety = int(os.environ.get("HUANXIN_GLM52_WINDOW_SAFETY", "8192"))
        default_out = int(os.environ.get("HUANXIN_GLM52_MAX_TOKENS", "32000"))
        requested = body["max_tokens"] if isinstance(body.get("max_tokens"), int) and body["max_tokens"] > 0 else default_out
        # Account for everything that consumes the upstream context window:
        # message text content, tool-call argument JSON (each tool_call's
        # function.arguments string is serialized into the prompt), and the
        # tool definitions themselves (name + description + JSON schema). The
        # previous estimate only counted string `content` and missed all of
        # these, which over-estimated the remaining room and caused
        # "Window limit exceeded" 500s on tool-heavy Future Code sessions.
        prompt_chars = 0
        for m in upstream_body["messages"]:
            content = m.get("content")
            if isinstance(content, str):
                prompt_chars += len(content)
            tool_calls = m.get("tool_calls")
            if isinstance(tool_calls, list):
                for tc in tool_calls:
                    if not isinstance(tc, dict):
                        continue
                    fn = tc.get("function")
                    if not isinstance(fn, dict):
                        continue
                    prompt_chars += len(fn.get("name") or "")
                    prompt_chars += len(fn.get("arguments") or "")
        tools = upstream_body.get("tools")
        if isinstance(tools, list):
            for tool in tools:
                if not isinstance(tool, dict):
                    continue
                fn = tool.get("function") if isinstance(tool.get("function"), dict) else tool
                prompt_chars += len(fn.get("name") or "")
                prompt_chars += len(fn.get("description") or "")
                schema = fn.get("parameters") or fn.get("input_schema")
                if isinstance(schema, dict):
                    prompt_chars += len(json.dumps(schema, separators=(",", ":")))
        # ~3.5 chars/token is a safer estimate than //3 for mixed code/text;
        # tool schemas and JSON arguments tokenize closer to 3 chars/token, so
        # be conservative to avoid overshooting the window.
        prompt_tokens_est = int(prompt_chars / 3.5) + 16
        room = window - prompt_tokens_est - safety
        upstream_body["max_tokens"] = max(1024, min(requested, room))
    elif isinstance(body.get("max_tokens"), int):
        upstream_body["max_tokens"] = body["max_tokens"]
    if isinstance(body.get("temperature"), (int, float)):
        upstream_body["temperature"] = body["temperature"]
    if isinstance(body.get("top_p"), (int, float)):
        upstream_body["top_p"] = body["top_p"]
    # Pass through logprobs requests so callers can retrieve teacher logits
    if body.get("logprobs") is not None:
        upstream_body["logprobs"] = body["logprobs"]
    if body.get("top_logprobs") is not None:
        upstream_body["top_logprobs"] = body["top_logprobs"]
    if upstream_body.get("stream") and os.environ.get(
        "HUANXIN_STREAM_INCLUDE_USAGE", "1"
    ).strip().lower() in _TRUTHY:
        # Ask OpenAI-compatible upstreams to include a final usage chunk
        # (choices: [] carrying usage). Without stream_options.include_usage
        # most upstreams omit usage from streamed responses, so recorded
        # sessions persist input_tokens=0/output_tokens=0 and every token-
        # efficiency surface (/insights, /usage, stats-cache) goes blind.
        # Kill switch for gateways that reject unknown fields:
        # HUANXIN_STREAM_INCLUDE_USAGE=0.
        upstream_body["stream_options"] = {"include_usage": True}
    return upstream_body


def build_upstream_request(server: ThreadingHTTPServer, upstream_body: dict[str, Any], body: dict[str, Any] | None = None) -> urllib.request.Request:
    # Per-request dp4 side-route: override the proxy-wide upstream URL and
    # auth with the aihuanxin DeepSeek-V4 endpoint (Bearer key, no appcode).
    if not getattr(server, 'profile_route', False) and body is not None and request_routes_to_dp4(body):
        headers = {
            "Authorization": "Bearer %s" % os.environ["HUANXIN_DP4_API_KEY"].strip(),
            "Content-Type": "application/json",
        }
        return urllib.request.Request(
            chat_completions_url(os.environ["HUANXIN_DP4_BASE_URL"]),
            data=json.dumps(upstream_body).encode("utf-8"),
            headers=headers,
            method="POST",
        )
    # Per-request GLM-5.3-Flash-W8A8 side-route: the qdlake model-subscribe
    # gateway validates the hex API key as a RAW Authorization header value --
    # a "Bearer " prefix or an X-Ca-Key appcode JWT both come back HTTP 401
    # ("Jwt is not in the form of Header.Payload.Signature with two dots and 3
    # sections"). Verified by direct probing on 2026-12-05: only
    # "Authorization: <hex key>" returns 200; upstream id is glm53-flash.
    if not getattr(server, 'profile_route', False) and body is not None and request_routes_to_glm53flash(body):
        headers = {
            "Authorization": os.environ["HUANXIN_GLM53FLASH_API_KEY"].strip(),
            "Content-Type": "application/json",
        }
        return urllib.request.Request(
            os.environ["HUANXIN_GLM53FLASH_BASE_URL"].strip().rstrip("/") + "/v1/chat/completions",
            data=json.dumps(upstream_body).encode("utf-8"),
            headers=headers,
            method="POST",
        )
    headers = {
        "Authorization": server.upstream_token,  # type: ignore[attr-defined]
        "Content-Type": "application/json",
    }
    appcode = getattr(server, "appcode", "") or ""
    if appcode:
        # qdlake API-gateway subscriptions (e.g. deepseekv4_master) require the
        # appcode JWT in X-Ca-Key; without it the gateway returns its 404 page.
        headers["X-Ca-Key"] = appcode
    return urllib.request.Request(
        server.upstream_url,  # type: ignore[attr-defined]
        data=json.dumps(upstream_body).encode("utf-8"),
        headers=headers,
        method="POST",
    )


def upstream_context(server: ThreadingHTTPServer) -> tuple[ssl.SSLContext, bool]:
    insecure = bool(getattr(server, "insecure", False))
    context = server.insecure_context if insecure else server.verify_context  # type: ignore[attr-defined]
    return context, insecure


def is_retryable_payload(status: int, payload: dict[str, Any]) -> bool:
    """The Huanxin GLM upstream intermittently returns HTTP 500 (often
    '{"error": "Window limit exceeded"}' or a bare nginx 500) for perfectly valid
    requests. Empirically the same request succeeds on retry ~70% of the time, so we
    absorb these blips here instead of letting Future Code surface an error / hang.
    """
    # Transient upstream throttles that must be retried even though they are < 500:
    #   * 444 = nginx "connection closed without response" (gateway drops the request
    #           under load / WAF) -- surfaces to Future as "HTTP Error 444".
    #   * 429 = too many requests, 408 = request timeout.
    # These share the same root cause as the 500 "Window limit exceeded" blips and
    # succeed on retry, so absorb them here instead of erroring the turn.
    if status in {408, 429, 444}:
        return True
    error = payload.get("error")
    if isinstance(error, dict) and error.get("type") == "upstream_route_error":
        return False
    if status < 500:
        return False
    text = json.dumps(error) if not isinstance(error, str) else error
    text = text.lower()
    return (
        "window limit" in text
        or "internal server error" in text
        or "upstream_connection_error" in text
        or "upstream_http_error" in text
        or "remote end closed" in text
        or "bad gateway" in text
        or "temporarily unavailable" in text
        or status in {500, 502, 503, 504}
    )


def _retry_config() -> tuple[int, float]:
    # One proxy layer owns transient retries. Three attempts absorb ordinary
    # Huanxin flakiness without turning an interactive request into a long stall.
    tries = max(1, int(os.environ.get("HUANXIN_GLM52_RETRIES", "3")))
    base = float(os.environ.get("HUANXIN_GLM52_RETRY_BASE", "0.8"))
    return tries, base


# --- Rate limiter & circuit breaker for Huanxin upstream robustness ------------
#
# The Huanxin GLM 5.2 ingress enforces a sliding-window rate limit that surfaces
# as HTTP 500 '{"error": "Window limit exceeded"}'. Rapid sequential requests
# (e.g. when future-code sends system prompt + tool schemas + user message in
# quick succession) trip the limit and every subsequent call fails until the
# window resets. We space out upstream calls globally and use a longer backoff
# for rate-limit errors specifically.

import threading as _threading
import time as _time_mod

# GLM 5.2 needs ingress pacing; newer/non-GLM routes should not inherit that
# fixed latency unless the operator explicitly configures it.
_GLM52_UPSTREAM_MIN_SPACING = float(os.environ.get("HUANXIN_GLM52_MIN_SPACING", "0.8"))
_DEFAULT_UPSTREAM_MIN_SPACING = float(os.environ.get("HUANXIN_UPSTREAM_MIN_SPACING", "0"))
_last_upstream_call_at = 0.0
_spacing_lock = _threading.Lock()


def _reserve_upstream_slot(server: ThreadingHTTPServer) -> None:
    """Apply only the minimum spacing required by the selected upstream route."""
    global _last_upstream_call_at
    min_spacing = _GLM52_UPSTREAM_MIN_SPACING if server_is_glm52(server) else _DEFAULT_UPSTREAM_MIN_SPACING
    if min_spacing <= 0:
        return
    max_wait = float(os.environ.get("HUANXIN_GLM52_SPACING_MAX_WAIT", "10.0"))
    with _spacing_lock:
        now = _time_mod.monotonic()
        wait = min_spacing - (now - _last_upstream_call_at)
        if wait > 0:
            _time_mod.sleep(min(wait, max_wait))
        _last_upstream_call_at = _time_mod.monotonic()


def _is_rate_limit_error(status: int, payload: dict[str, Any]) -> bool:
    """Detect Huanxin's 'Window limit exceeded' rate-limit response."""
    if status != 500:
        return False
    error = payload.get("error")
    text = json.dumps(error) if not isinstance(error, str) else error
    return "window limit" in text.lower()


# Circuit breaker: after N consecutive rate-limit / connection errors, fail
# fast for a cooldown period so future-code doesn't waste minutes per request.
_CB_FAILURE_THRESHOLD = int(os.environ.get("HUANXIN_GLM52_CB_THRESHOLD", "5"))
_CB_COOLDOWN = float(os.environ.get("HUANXIN_GLM52_CB_COOLDOWN", "15.0"))
_cb_consecutive_failures = 0
_cb_open_until = 0.0
_cb_lock = _threading.Lock()


def _circuit_check() -> tuple[bool, float]:
    """Returns (is_open, seconds_remaining)."""
    with _cb_lock:
        if _cb_open_until > _time_mod.monotonic():
            return True, _cb_open_until - _time_mod.monotonic()
        return False, 0.0


def _circuit_record_failure() -> None:
    global _cb_consecutive_failures, _cb_open_until
    with _cb_lock:
        _cb_consecutive_failures += 1
        if _cb_consecutive_failures >= _CB_FAILURE_THRESHOLD:
            _cb_open_until = _time_mod.monotonic() + _CB_COOLDOWN
            debug_log("circuit breaker opened for %.1fs after %d consecutive failures"
                      % (_CB_COOLDOWN, _cb_consecutive_failures))


def _circuit_record_success() -> None:
    global _cb_consecutive_failures
    with _cb_lock:
        _cb_consecutive_failures = 0


def upstream_chat(server: ThreadingHTTPServer, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    upstream_body = build_upstream_body(server, body)
    if upstream_body is None:
        return HTTPStatus.BAD_REQUEST, {"error": {"message": "missing messages", "type": "invalid_request_error"}}

    # Fail fast if the circuit breaker is open.
    cb_open, cb_wait = _circuit_check()
    if cb_open:
        return HTTPStatus.SERVICE_UNAVAILABLE, {
            "error": {
                "message": "upstream circuit breaker open, retry in %.1fs" % cb_wait,
                "type": "upstream_circuit_open",
            }
        }

    request = build_upstream_request(server, upstream_body, body)

    tries, base = _retry_config()
    connect_budget = _ConnectBudget(_connect_budget_seconds())
    status, payload = HTTPStatus.BAD_GATEWAY, {"error": {"message": "no attempt", "type": "upstream_connection_error"}}
    for attempt in range(tries):
        if connect_budget.expired():
            debug_log("connect budget exhausted before attempt %s/%s; answering 502" % (attempt + 1, tries))
            _circuit_record_failure()
            break
        _reserve_upstream_slot(server)
        status, payload = _upstream_chat_once(server, request, connect_budget)
        if status < 400:
            _circuit_record_success()
            return status, payload
        if not is_retryable_payload(status, payload):
            # A non-retryable client error (400 invalid_request, 404 subscription
            # route, 401/403 auth) says nothing about upstream health: it is the
            # same request that will keep failing. Counting it toward the breaker
            # let a burst of bad requests open the global circuit and 503 healthy
            # traffic -- 2,473 "upstream_circuit_open" events across the local
            # transcript corpus. Leave the breaker (and any accumulated failure
            # count) untouched here.
            return status, payload
        # A budget-exhausted attempt spent its slice without a verdict; the
        # client must get the 502 before its own idle deadline, so this is a
        # terminal failure, not another backoff-sleep round trip.
        if connect_budget.expired():
            debug_log("connect budget exhausted after attempt %s/%s (no upstream verdict); answering 502" % (attempt + 1, tries))
            _circuit_record_failure()
            break
        # Rate-limit errors need a longer backoff than transient 500s.
        if _is_rate_limit_error(status, payload):
            delay = min(base * (2 ** attempt) * 3.0, 30.0)
        else:
            delay = min(base * (2 ** attempt), 8.0)
        if attempt + 1 < tries:
            delay = min(delay, max(0.0, connect_budget.remaining()))
            if delay <= 0:
                _circuit_record_failure()
                break
            debug_log("retryable upstream status=%s attempt=%s/%s sleeping=%.1fs" % (status, attempt + 1, tries, delay))
            time.sleep(delay)
        else:
            _circuit_record_failure()
    return status, payload


def _upstream_chat_once(server: ThreadingHTTPServer, request: urllib.request.Request, connect_budget: "_ConnectBudget | None" = None) -> tuple[int, dict[str, Any]]:
    insecure = bool(getattr(server, "insecure", False))
    context = server.insecure_context if insecure else server.verify_context  # type: ignore[attr-defined]
    try:
        return _perform_upstream(request, context, connect_budget)
    except urllib.error.HTTPError as exc:
        raw_body = exc.read().decode("utf-8", "replace")
        try:
            payload = json.loads(raw_body)
        except Exception:
            message = "Huanxin inference gateway returned HTTP %s" % exc.code
            if "404 -" in raw_body or "页面未找到" in raw_body:
                message += ": subscription route not found"
            payload = {"error": {"message": message, "type": "upstream_route_error"}}
        return exc.code, payload
    except Exception as exc:
        # The upstream's own TLS certificate has expired (server-side issue). Retry once
        # without verification so the user stays unblocked; this reverts to full
        # verification automatically once the upstream renews its certificate.
        if not insecure and not getattr(server, 'profile_route', False) and _is_expired_cert_error(exc):
            sys.stderr.write(
                "[huanxin-proxy] WARNING: upstream TLS certificate verification failed "
                "(certificate has expired); retrying once without verification.\n"
            )
            sys.stderr.flush()
            try:
                return _perform_upstream(request, server.insecure_context, connect_budget)  # type: ignore[attr-defined]
            except urllib.error.HTTPError as exc2:
                try:
                    payload = json.loads(exc2.read().decode("utf-8"))
                except Exception:
                    payload = {"error": {"message": str(exc2), "type": "upstream_http_error"}}
                return exc2.code, payload
            except Exception as exc2:
                exc = exc2
        return HTTPStatus.BAD_GATEWAY, {"error": {"message": str(exc), "type": "upstream_connection_error"}}


def future_response(server: ThreadingHTTPServer, body: dict[str, Any], upstream: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(upstream, dict) or "error" in upstream:
        raise ValueError("Invalid upstream response")
    choices = upstream.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        raise ValueError("Missing upstream choice")
    choice = choices[0]
    message = choice.get("message")
    if not isinstance(message, dict):
        raise ValueError("Missing upstream message")
    content_blocks: list[dict[str, Any]] = []
    tool_calls = message.get("tool_calls")
    if tool_calls is not None and not isinstance(tool_calls, list):
        raise ValueError("Invalid upstream tool calls")
    validate_completion(choice.get("finish_reason"), bool(tool_calls))
    if isinstance(tool_calls, list):
        seen_ids: set[str] = set()
        for tool_call in tool_calls:
            if not isinstance(tool_call, dict):
                raise ValueError("Invalid upstream tool call")
            function = tool_call.get("function")
            if not isinstance(function, dict):
                raise ValueError("Missing upstream tool function")
            name = function.get("name")
            if not name and "arguments" in function:
                # GLM can send arguments without the name. As on the live
                # path the name is unambiguous only with one offered tool.
                offered = convert_tools(body.get("tools")) or []
                if len(offered) == 1:
                    name = offered[0]["function"]["name"]
            if not isinstance(name, str) or not name:
                raise ValueError("Missing upstream tool name")
            call_id = resolve_tool_id(tool_call.get("id"), seen_ids)
            content_blocks.append(
                {
                    "type": "tool_use",
                    "id": call_id,
                    "name": name,
                    "input": parse_tool_input(function.get("arguments")),
                }
            )

    text = message.get("content") if isinstance(message.get("content"), str) else ""
    # Expose GLM 5.2's reasoning as an Future "thinking" content block so
    # non-streaming responses also surface the model's thinking. Keep the
    # fallback of promoting reasoning to visible text only when there is no
    # other content at all (preserves prior behaviour for empty-answer turns).
    reasoning_text = ""
    if isinstance(message.get("reasoning_content"), str):
        reasoning_text = message["reasoning_content"]
    elif isinstance(message.get("reasoning"), str):
        reasoning_text = message["reasoning"]
    if reasoning_text:
        content_blocks.insert(0, {"type": "thinking", "thinking": reasoning_text, "signature": ""})
    if not text and not content_blocks and reasoning_text:
        content_blocks.append({"type": "text", "text": reasoning_text})
    if text:
        content_blocks.insert(0 if not reasoning_text else 1, {"type": "text", "text": text})
    usage = upstream.get("usage") if isinstance(upstream.get("usage"), dict) else {}
    stop_reason = "tool_use" if any(block.get("type") == "tool_use" for block in content_blocks) else "end_turn"
    if choice["finish_reason"] == "length":
        stop_reason = "max_tokens"
    input_tokens = int(usage.get("prompt_tokens") or usage.get("input_tokens") or 0)
    output_tokens = int(usage.get("completion_tokens") or usage.get("output_tokens") or 0)
    if input_tokens + output_tokens <= 0:
        # No usable upstream usage: estimate both sides so Future Code gets a
        # positive anchor for context accounting (all-zero usage would make its
        # autocompact/session-memory thresholds read ~0 and never fire).
        prompt_text = json.dumps(body.get("messages") or [], ensure_ascii=False, separators=(",", ":"))
        for tool in body.get("tools") or []:
            prompt_text += json.dumps(tool, ensure_ascii=False, separators=(",", ":"))
        if isinstance(body.get("system"), str):
            prompt_text += body["system"]
        output_text = json.dumps(content_blocks, ensure_ascii=False, separators=(",", ":"))
        input_tokens = estimate_tokens_from_chars(prompt_text)
        output_tokens = estimate_tokens_from_chars(output_text)
    result = {
        "id": upstream.get("id") or f"msg_{uuid.uuid4().hex}",
        "type": "message",
        "role": "assistant",
        "model": body.get("model") or server.model_name,  # type: ignore[attr-defined]
        "content": content_blocks,
        "stop_reason": stop_reason,
        "stop_sequence": None,
        "usage": {
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            # Split the provider-reported cached share out of the TOTAL
            # prompt figure so Future Code prices cached bytes at ~0.1x and
            # stats-cache sees the real hit ratio. {} when the input figure
            # is an estimate, keeping that shape byte-compatible.
            **_anthropic_cache_fields_from_usage(
                upstream.get("usage") if isinstance(upstream.get("usage"), dict) else None,
                input_tokens,
            ),
        },
    }
    # E0 token-efficiency telemetry: log the raw counter components after the
    # usage resolution above (provider usage when present, else the estimate).
    try:
        usage_source = "provider" if input_tokens + output_tokens > 0 and usage else "estimated"
        emit_token_telemetry(
            "buffered",
            str(result["id"]),
            str(result.get("model") or ""),
            input_tokens,
            output_tokens,
            _cached_tokens_from_usage(usage),
            usage_source,
            body,
            *_output_chars_from_blocks(content_blocks),
        )
    except Exception:
        pass
    return result


class FutureStreamWriter:
    """Translate an OpenAI-style SSE token stream into a live Future Messages SSE stream.

    GLM 5.2 "full power" spends a long time emitting reasoning_content before any
    visible answer token. We keep the client connection alive with periodic ping
    events during that phase so Future Code never sees a long silent gap (which it
    treats as a dropped/failed request on the next turn).
    """

    def __init__(self, handler: BaseHTTPRequestHandler, msg_id: str, model: str, tool_names: list[str] | None = None, prompt_text: str = "", body: dict[str, Any] | None = None) -> None:
        self.handler = handler
        self.msg_id = msg_id
        self.model = model
        self.tool_names = list(tool_names) if tool_names else []
        self.next_index = 0
        self.text_index: int | None = None
        self.thinking_index: int | None = None
        self.tool_blocks: dict[int, dict[str, Any]] = {}
        self.next_tool_index = 0
        self.reasoning_buffer: list[str] = []
        # All generated output (text, reasoning, tool arguments) so finish()
        # can estimate output_tokens when the upstream reports no usage.
        self.text_parts: list[str] = []
        self.any_output = False
        self.finish_reason: str | None = None
        self.usage: dict[str, Any] | None = None
        # Request body text, used to estimate prompt tokens when the upstream
        # does not report usage. Future Code anchors context accounting on the
        # usage we emit; all-zero usage makes its context look ~0 tokens so
        # autocompact never fires and sessions die past the real window.
        self.prompt_text = prompt_text if isinstance(prompt_text, str) else ""
        # Request body kept for E0 token telemetry in finish(): the counter
        # components (messages/system/tools char sizes, tool_result chars)
        # are read from it after the stream completes.
        self.body = body
        self.last_write = time.monotonic()

    def _send(self, event_type: str, data: dict[str, Any]) -> None:
        payload = dict(data)
        payload["type"] = event_type
        blob = f"event: {event_type}\ndata: {json.dumps(payload, separators=(',', ':'))}\n\n".encode("utf-8")
        self.handler.wfile.write(blob)
        self.handler.wfile.flush()
        self.last_write = time.monotonic()

    def start(self) -> None:
        self._send(
            "message_start",
            {
                "message": {
                    "id": self.msg_id,
                    "type": "message",
                    "role": "assistant",
                    "model": self.model,
                    "content": [],
                    "stop_reason": None,
                    "stop_sequence": None,
                    "usage": {"input_tokens": 0, "output_tokens": 0},
                }
            },
        )
        self._send("ping", {})

    def maybe_ping(self, interval: float = 5.0) -> None:
        if time.monotonic() - self.last_write >= interval:
            self._send("ping", {})

    def _ensure_text_open(self) -> None:
        self._close_thinking()
        if self.text_index is None:
            self.text_index = self.next_index
            self.next_index += 1
            self._send("content_block_start", {"index": self.text_index, "content_block": {"type": "text", "text": ""}})

    def _close_text(self) -> None:
        if self.text_index is not None:
            self._send("content_block_stop", {"index": self.text_index})
            self.text_index = None

    def _ensure_thinking_open(self) -> None:
        if self.thinking_index is None:
            self.thinking_index = self.next_index
            self.next_index += 1
            self._send(
                "content_block_start",
                {"index": self.thinking_index, "content_block": {"type": "thinking", "thinking": "", "signature": ""}},
            )

    def _close_thinking(self) -> None:
        if self.thinking_index is not None:
            self._send("content_block_stop", {"index": self.thinking_index})
            self.thinking_index = None

    def add_text(self, text: str) -> None:
        if not text:
            return
        self._ensure_text_open()
        self.any_output = True
        self.text_parts.append(text)
        self._send("content_block_delta", {"index": self.text_index, "delta": {"type": "text_delta", "text": text}})

    def add_reasoning(self, text: str) -> None:
        # Stream GLM 5.2's reasoning_content live as an Future "thinking"
        # content block so Future Code surfaces the model's thinking (collapsible
        # section) instead of silently discarding it. The reasoning is also
        # buffered so finish() can fall back to visible text if GLM produces
        # only reasoning and no answer/tool_call (rare edge case where we want
        # the user to still see something readable in non-thinking-aware UIs).
        if not text:
            return
        self.reasoning_buffer.append(text)
        self.text_parts.append(text)
        self._ensure_thinking_open()
        self._send(
            "content_block_delta",
            {"index": self.thinking_index, "delta": {"type": "thinking_delta", "thinking": text}},
        )
        # Treat streamed thinking as output so the finish() fallback below does
        # not duplicate the reasoning into a text block when text/tools follow.
        self.any_output = True

    def _start_tool_block(self, block: dict[str, Any]) -> None:
        self._close_thinking()
        self._close_text()
        block["future_index"] = self.next_index
        self.next_index += 1
        block["started"] = True
        self._send(
            "content_block_start",
            {
                "index": block["future_index"],
                "content_block": {"type": "tool_use", "id": block["id"], "name": block["name"], "input": {}},
            },
        )
        self._flush_tool_arguments(block)

    def _flush_tool_arguments(self, block: dict[str, Any]) -> None:
        fragments = block["arguments"][block["emitted_arguments"]:]
        if not fragments:
            return
        self.any_output = True
        self._send(
            "content_block_delta",
            {"index": block["future_index"], "delta": {"type": "input_json_delta", "partial_json": "".join(fragments)}},
        )
        block["emitted_arguments"] = len(block["arguments"])

    def add_tool_calls(self, deltas: list[Any]) -> None:
        for oai_index, call_id, name, arguments in tool_call_deltas(deltas, self.tool_blocks):
            block = self.tool_blocks.get(oai_index)
            if block is None:
                block = {
                    "future_index": None,
                    "id": None,
                    "name": "",
                    "started": False,
                    "arguments": [],
                    "emitted_arguments": 0,
                }
                self.tool_blocks[oai_index] = block
            if isinstance(call_id, str) and call_id:
                block["id"] = call_id
            if isinstance(name, str) and name:
                block["name"] = name
            if arguments is not None:
                block["has_arguments"] = True
            if arguments:
                # Some gateways send arguments before the name. Retain them
                # until the block can be identified; losing them forces repair
                # turns and can turn a valid call into a different operation.
                block["arguments"].append(arguments)
                self.text_parts.append(arguments)
            if block["started"]:
                self._flush_tool_arguments(block)
        self._start_ready_tools()

    def _start_ready_tools(self) -> None:
        # A start event fixes both the public ID and the position. A later
        # frame can still supply the ID or fill a gap in provider indices.
        while self.next_tool_index in self.tool_blocks:
            block = self.tool_blocks[self.next_tool_index]
            if not block["id"] or not block["name"]:
                break
            self._start_tool_block(block)
            self.next_tool_index += 1

    def finish(self) -> None:
        # A transport EOF alone is not model completion. Never close a partial
        # tool block (which admits execution in the client) after a dropped SSE
        # stream, and never guess one tool from several offered tools.
        validate_completion(self.finish_reason, bool(self.tool_blocks))
        validate_tool_indices(self.tool_blocks)
        seen_ids: set[str] = set()
        for index in range(len(self.tool_blocks)):
            block = self.tool_blocks[index]
            block["id"] = resolve_tool_id(block["id"], seen_ids)
            if not block["name"]:
                if block.get("has_arguments") and len(self.tool_names) == 1:
                    block["name"] = self.tool_names[0]
                else:
                    raise ValueError("Upstream did not identify its tool call")
            parse_tool_input("".join(block["arguments"]))
        # The client may execute a tool as soon as it receives its stop event.
        # Parse the final usage frame before releasing any member of the batch.
        usage = self.usage or {}
        input_tokens = int(usage.get("prompt_tokens") or usage.get("input_tokens") or 0)
        output_tokens = int(usage.get("completion_tokens") or usage.get("output_tokens") or 0)
        # Close any open thinking block first. If GLM produced only reasoning
        # (no text, no tool calls), ensure at least an empty text block exists
        # so the Future message shape is valid and Future Code doesn't render
        # an empty turn. The reasoning itself is already surfaced via the
        # thinking block streamed in add_reasoning().
        self._close_thinking()
        self._start_ready_tools()
        for index in range(len(self.tool_blocks)):
            block = self.tool_blocks[index]
            if not block["arguments"]:
                self._send(
                    "content_block_delta",
                    {"index": block["future_index"], "delta": {"type": "input_json_delta", "partial_json": "{}"}},
                )
                self.any_output = True
        if not self.any_output:
            self._ensure_text_open()
            self.any_output = True
        self._close_text()
        for index in range(len(self.tool_blocks)):
            self._send("content_block_stop", {"index": self.tool_blocks[index]["future_index"]})
        has_tool = bool(self.tool_blocks)
        stop_reason = "tool_use" if has_tool else "end_turn"
        if self.finish_reason == "length" and not has_tool:
            stop_reason = "max_tokens"
        if input_tokens + output_tokens <= 0:
            # Upstream reported no usable usage. Estimate both sides from the
            # request body and the generated output so Future Code receives a
            # positive usage anchor. An all-zero anchor makes its context
            # accounting read ~0 tokens, autocompact never fires, and the
            # session silently grows past the real context window (surfacing
            # as empty end_turn responses).
            input_tokens = estimate_tokens_from_chars(self.prompt_text)
            output_tokens = sum(estimate_tokens_from_chars(text) for text in self.text_parts)
        # E0 token-efficiency telemetry: log the raw counter components after
        # the usage resolution above (provider usage when present, else the
        # estimate). text_parts holds prose + reasoning + tool arguments, so
        # prose is the remainder once thinking and tool args are subtracted.
        # Placed before the final sends so telemetry still emits if the client
        # connection drops mid-write.
        try:
            thinking_chars = sum(len(part) for part in self.reasoning_buffer)
            tool_args_chars = sum(len("".join(block["arguments"])) for block in self.tool_blocks.values())
            prose_chars = sum(len(part) for part in self.text_parts) - thinking_chars - tool_args_chars
            usage_source = "provider" if input_tokens + output_tokens > 0 and usage else "estimated"
            emit_token_telemetry(
                "stream",
                self.msg_id,
                self.model,
                input_tokens,
                output_tokens,
                _cached_tokens_from_usage(usage),
                usage_source,
                self.body,
                thinking_chars,
                prose_chars,
                tool_args_chars,
            )
        except Exception:
            pass
        self._send(
            "message_delta",
            {
                "delta": {"stop_reason": stop_reason, "stop_sequence": None},
                "usage": {
                    "input_tokens": input_tokens,
                    "output_tokens": output_tokens,
                    # Split the provider-reported cached share out of the TOTAL
                    # prompt figure (Future Code's MessageStream merges these
                    # fields when present). {} when the input figure is an
                    # estimate, keeping that shape byte-compatible.
                    **_anthropic_cache_fields_from_usage(self.usage, input_tokens),
                },
            },
        )
        self._send("message_stop", {})


def is_stream_done_line(line: str) -> bool:
    # SSE permits either data:[DONE] or data: [DONE], including CRLF.
    line = line.strip()
    return line.startswith("data:") and line.partition(":")[2].strip() == "[DONE]"


def feed_stream_line(writer: FutureStreamWriter, line: str) -> None:
    chunk = decode_stream_data(line)
    if chunk is None:
        return
    usage = chunk.get("usage")
    if isinstance(usage, dict):
        writer.usage = usage
    choices = chunk.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        return
    choice = choices[0]
    delta = choice.get("delta")
    if isinstance(delta, dict):
        content = delta.get("content")
        if isinstance(content, str):
            writer.add_text(content)
        for key in ("reasoning", "reasoning_content"):
            value = delta.get(key)
            if isinstance(value, str):
                writer.add_reasoning(value)
        tool_calls = delta.get("tool_calls")
        if tool_calls is not None:
            writer.add_tool_calls(tool_calls)
    finish_reason = choice.get("finish_reason")
    if isinstance(finish_reason, str):
        writer.finish_reason = finish_reason


def server_for_model(server: ThreadingHTTPServer, body: dict[str, Any]) -> Any:
    """Resolve one atomically saved endpoint per request, never mutate shared routes.

    CLI and proxy use the same config home. A malformed/missing-key profile must
    fail closed rather than silently send the request to the previous provider.
    """
    model = body.get('model')
    if not isinstance(model, str):
        return server
    name = hashlib.sha256(model.encode('utf-8')).hexdigest() + '.json'
    home = Path(os.environ.get('FUTURE_CONFIG_DIR', str(Path.home() / '.future')))
    try:
        with (home / 'model-endpoints' / name).open('rb') as handle:
            data = handle.read(16385)
    except FileNotFoundError:
        return server
    if len(data) > 16384:
        raise ValueError('Invalid saved model endpoint')
    p = json.loads(data)
    if not isinstance(p, dict) or p.get('version') != 1 or p.get('model') != model or p.get('protocol') != 'openai':
        raise ValueError('Invalid saved model endpoint')
    url, key = p.get('baseUrl'), p.get('apiKey')
    if not isinstance(url, str) or not isinstance(key, str) or not key.strip() or len(key) > 8192 or any(c in key for c in '\r\n\x00'):
        raise ValueError('Invalid saved model endpoint')
    parsed = urlparse(url)
    if parsed.scheme not in {'http', 'https'} or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment or any(c.isspace() or ord(c) < 32 for c in url):
        raise ValueError('Invalid saved model endpoint')
    url = chat_completions_url(url)
    route = SimpleNamespace(**vars(server))
    route.upstream_url = url
    route.upstream_token = 'Bearer ' + key
    route.model_name = model
    route.appcode = ''
    route.profile_route = True
    route.insecure = False
    return route


class Handler(BaseHTTPRequestHandler):
    server_version = "future-huanxin-future-proxy/0.1"

    def do_GET(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        if path in {"/", "/health", "/healthz"}:
            write_json(self, HTTPStatus.OK, {"ok": True, "model": self.server.model_name, "model_endpoints": 1})  # type: ignore[attr-defined]
            return
        write_json(self, HTTPStatus.NOT_FOUND, {"error": {"message": "not found", "type": "not_found_error"}})

    def do_POST(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        if path not in {"/v1/messages", "/messages", "/v1/messages/count_tokens", "/messages/count_tokens"}:
            write_json(self, HTTPStatus.NOT_FOUND, {"error": {"message": "not found", "type": "not_found_error"}})
            return
        try:
            length = int(self.headers.get("Content-Length") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            write_json(self, HTTPStatus.BAD_REQUEST, {"error": {"message": "invalid JSON", "type": "invalid_request_error"}})
            return

        # The Anthropic SDK probes /count_tokens to size requests. The upstream
        # chat-completions gateway has no tokenizer endpoint, so answer locally
        # with a conservative estimate rather than 404 (which forced clients onto
        # a byte-as-token fallback and over-rejected large-but-fitting inputs).
        if path.endswith("/count_tokens"):
            write_json(self, HTTPStatus.OK, {"input_tokens": estimate_request_input_tokens(body)})
            return

        try:
            server = server_for_model(self.server, body)
        except Exception:
            write_json(self, HTTPStatus.BAD_REQUEST, {"error": {"message": "Invalid saved model endpoint. Add it again with /model add.", "type": "invalid_request_error"}})
            return

        # Live streaming path: forward tokens to the client as they arrive and keep the
        # connection alive with pings during GLM's long "thinking" phase. Compaction
        # requests stay on the buffered path so their upstream-failure fallback works.
        if body.get("stream") and not is_compaction_like_request(body):
            self._stream_started = False
            try:
                if self.stream_live(server, body):  # type: ignore[arg-type]
                    return
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                return
            except Exception as exc:  # pragma: no cover - defensive
                debug_log("stream_live failed without replay: %r" % exc)
                if not self._stream_started:
                    write_json(self, HTTPStatus.BAD_GATEWAY, {"error": {"message": "Provider stream failed", "type": "upstream_stream_error"}})
                return

        status, upstream = upstream_chat(server, body)  # type: ignore[arg-type]
        if _DEBUG_LOG_PATH:
            debug_log(
                "POST model=%s stream=%s n_msgs=%s tools=%s status=%s upstream_keys=%s"
                % (
                    body.get("model"),
                    bool(body.get("stream")),
                    len(body.get("messages") or []),
                    len(body.get("tools") or []),
                    status,
                    list(upstream.keys()) if isinstance(upstream, dict) else [],
                )
            )
            if status >= 400:
                debug_log("  upstream_error=%s" % json.dumps(upstream)[:800])
        if status >= 400:
            if is_compaction_like_request(body) and is_compaction_upstream_failure(status, upstream):
                response = local_compaction_response(server, body, upstream)  # type: ignore[arg-type]
                if body.get("stream"):
                    self.write_stream(response)
                else:
                    write_json(self, HTTPStatus.OK, response)
                return
            write_json(self, status, upstream)
            return
        try:
            response = future_response(server, body, upstream)  # type: ignore[arg-type]
        except (TypeError, ValueError):
            write_json(self, HTTPStatus.BAD_GATEWAY, {"error": {
                "message": "Provider returned an incomplete or invalid response",
                "type": "upstream_stream_error",
            }})
            return
        # Defensive: filter out any None/non-dict blocks that could sneak in from
        # a malformed upstream response (root cause of the Jul-23 NoneType crash
        # at this exact line). Also guarantees the write_stream loop below is safe.
        _content = response.get("content")
        if isinstance(_content, list):
            response["content"] = [b for b in _content if isinstance(b, dict)]
        if _DEBUG_LOG_PATH:
            debug_log(
                "  -> blocks=%s stop=%s"
                % ([b.get("type") for b in response.get("content") or []], response.get("stop_reason"))
            )
        if body.get("stream"):
            self.write_stream(response)
        else:
            write_json(self, HTTPStatus.OK, response)

    def stream_live(self, server: ThreadingHTTPServer, body: dict[str, Any]) -> bool:
        """Stream the upstream response to the client in real time.

        Returns True when this method handled either the stream or its terminal
        connection error. A failed streaming attempt must not fall through into
        a second buffered retry loop for the same request.
        """
        upstream_body = build_upstream_body(server, body, force_stream=True)
        if upstream_body is None:
            write_json(self, HTTPStatus.BAD_REQUEST, {"error": {"message": "missing messages", "type": "invalid_request_error"}})
            return True
        request = build_upstream_request(server, upstream_body, body)
        context, insecure = upstream_context(server)

        # Retry transient upstream failures (HTTP 500 "Window limit exceeded", nginx
        # 500s, connection blips) BEFORE we send any bytes to the client. Once the SSE
        # stream has started we can no longer retry, but these errors surface at connect
        # time (as HTTPError), so retrying here absorbs the upstream's ~30% flakiness.
        tries, base = _retry_config()
        connect_budget = _ConnectBudget(_connect_budget_seconds())
        # Relay-phase idle timeout (independent of the connect budget): bounds how
        # long an established stream may stay silent before the reader gives up.
        connect_timeout = int(os.environ.get("HUANXIN_GLM52_UPSTREAM_TIMEOUT", "60"))
        resp = None
        for attempt in range(tries):
            if connect_budget.expired():
                debug_log("stream connect budget exhausted before attempt %s/%s; answering 502" % (attempt + 1, tries))
                _circuit_record_failure()
                write_json(self, HTTPStatus.BAD_GATEWAY, {
                    "error": {
                        "message": "Huanxin inference gateway unavailable (connect budget exhausted)",
                        "type": "upstream_connection_error",
                    }
                })
                return True
            _reserve_upstream_slot(server)
            if _client_disconnected(self):
                return True
            try:
                resp = _upstream_urlopen(request, min(int(os.environ.get("HUANXIN_GLM52_UPSTREAM_TIMEOUT", "60")), max(1.0, connect_budget.remaining())), context)
                _circuit_record_success()
                break
            except urllib.error.HTTPError as exc:
                with exc:
                    raw_body = exc.read().decode("utf-8", "replace")
                try:
                    payload = json.loads(raw_body)
                except Exception:
                    message = "Huanxin inference gateway returned HTTP %s" % exc.code
                    if "404 -" in raw_body or "页面未找到" in raw_body:
                        message += ": subscription route not found"
                    payload = {"error": {"message": message, "type": "upstream_route_error"}}
                if is_retryable_payload(exc.code, payload):
                    if _is_rate_limit_error(exc.code, payload):
                        delay = min(base * (2 ** attempt) * 3.0, 30.0)
                    else:
                        delay = min(base * (2 ** attempt), 8.0)
                    _circuit_record_failure()
                    if attempt + 1 < tries:
                        debug_log("stream retryable status=%s attempt=%s/%s sleep=%.1fs" % (exc.code, attempt + 1, tries, delay))
                        if not _wait_for_stream_retry(self, delay):
                            return True
                        continue
                    # Exhausted: mirror the buffered path, which records the final
                    # retryable failure too, so a sustained upstream outage trips
                    # the breaker instead of replaying full retry ladders forever.
                    debug_log("stream retryable status=%s exhausted after %s attempts" % (exc.code, tries))
                    write_json(self, exc.code, payload)
                    return True
                # Non-retryable client error (400/401/403/404): the request itself
                # is bad, so it must not count toward the upstream health breaker.
                # Otherwise a burst of 404 "subscription route not found" opens the
                # global circuit and 503s healthy traffic (2,473 circuit-open
                # events in the local transcript corpus).
                write_json(self, exc.code, payload)
                return True
            except Exception as exc:
                if _client_disconnected(self):
                    return True
                if not insecure and not getattr(server, 'profile_route', False) and _is_expired_cert_error(exc):
                    try:
                        resp = _upstream_urlopen(request, min(int(os.environ.get("HUANXIN_GLM52_UPSTREAM_TIMEOUT", "60")), max(1.0, connect_budget.remaining())), server.insecure_context)  # type: ignore[attr-defined]
                        break
                    except Exception:
                        _circuit_record_failure()
                        write_json(self, HTTPStatus.BAD_GATEWAY, {
                            "error": {
                                "message": "Huanxin inference gateway unavailable after TLS fallback",
                                "type": "upstream_connection_error",
                            }
                        })
                        return True
                if attempt + 1 < tries:
                    delay = min(base * (2 ** attempt), 8.0, max(0.0, connect_budget.remaining()))
                    if delay <= 0:
                        # Budget spent: a further silent attempt would outlive
                        # the client's idle deadline. Answer now.
                        debug_log("stream connect budget exhausted after attempt %s/%s; answering 502" % (attempt + 1, tries))
                        _circuit_record_failure()
                        write_json(self, HTTPStatus.BAD_GATEWAY, {
                            "error": {
                                "message": "Huanxin inference gateway unavailable (connect budget exhausted)",
                                "type": "upstream_connection_error",
                            }
                        })
                        return True
                    debug_log("stream conn error attempt=%s/%s sleep=%.1fs: %r" % (attempt + 1, tries, delay, exc))
                    if not _wait_for_stream_retry(self, delay):
                        return True
                    continue
                # Exhausted: a connection error is a genuine upstream-health signal
                # (DNS failure, "Network is unreachable", reset). The buffered path
                # counts it; the streaming path used to abandon silently, so 87
                # corpus "Network is unreachable" bursts never tripped the breaker.
                _circuit_record_failure()
                write_json(self, HTTPStatus.BAD_GATEWAY, {
                    "error": {
                        "message": "Huanxin inference gateway unavailable after bounded streaming retries",
                        "type": "upstream_connection_error",
                    }
                })
                return True
        if resp is None:
            write_json(self, HTTPStatus.BAD_GATEWAY, {
                "error": {
                    "message": "Huanxin inference gateway returned no response",
                    "type": "upstream_connection_error",
                }
            })
            return True

        if _client_disconnected(self):
            resp.close()
            return True
        content_type = resp.headers.get("Content-Type", "")
        if "text/event-stream" not in content_type:
            # Upstream ignored our stream request; fall back to buffered translation.
            with resp:
                raw = resp.read().decode("utf-8", "replace")
            if raw.lstrip().startswith("data:"):
                upstream = parse_chat_stream(raw)
            else:
                try:
                    upstream = json.loads(raw)
                except Exception:
                    write_json(self, HTTPStatus.BAD_GATEWAY, {"error": {"message": "Provider returned an invalid response", "type": "upstream_stream_error"}})
                    return True
            response = future_response(server, body, upstream)
            self.write_stream(response)
            return True

        # Collect tool names so the writer can resolve GLM 5.2's nameless
        # streaming tool_call deltas (see FutureStreamWriter.finish()).
        request_tool_names: list[str] = []
        for tool in body.get("tools") or []:
            if isinstance(tool, dict):
                fn = tool.get("function") if isinstance(tool.get("function"), dict) else tool
                if isinstance(fn, dict) and isinstance(fn.get("name"), str):
                    request_tool_names.append(fn["name"])
        # Serialize the request (messages + system + tools) so finish() can
        # estimate input_tokens when the upstream reports no usage.
        prompt_text = json.dumps(body.get("messages") or [], ensure_ascii=False, separators=(",", ":"))
        for tool in body.get("tools") or []:
            prompt_text += json.dumps(tool, ensure_ascii=False, separators=(",", ":"))
        if isinstance(body.get("system"), str):
            prompt_text += body["system"]
        writer = FutureStreamWriter(self, f"msg_{uuid.uuid4().hex}", str(getattr(server, "model_name", "")), request_tool_names, prompt_text, body)
        line_count = self._relay_stream(resp, writer, connect_timeout)
        if _DEBUG_LOG_PATH:
            debug_log(
                "STREAM model=%s n_msgs=%s tools=%s lines=%s any_output=%s stop=%s"
                % (body.get("model"), len(body.get("messages") or []), len(body.get("tools") or []),
                   line_count, writer.any_output, writer.finish_reason)
            )
        return True

    def _relay_stream(self, resp: Any, writer: FutureStreamWriter, connect_timeout: int) -> int:
        line_queue: queue.Queue[tuple[str, Any]] = queue.Queue(maxsize=16)
        stop_reader = threading.Event()
        stream_seconds = _stream_seconds("HUANXIN_PROXY_STREAM_MAX_SECONDS", 1800)
        deadline = time.monotonic() + stream_seconds
        upstream_socket = getattr(getattr(getattr(resp, "fp", None), "raw", None), "_sock", None)

        def enqueue(kind: str, value: Any) -> bool:
            while not stop_reader.is_set():
                try:
                    line_queue.put((kind, value), timeout=_STREAM_PEER_CHECK_SECONDS)
                    return True
                except queue.Full:
                    pass
            return False

        def reader() -> None:
            try:
                while not stop_reader.is_set():
                    raw_line = resp.readline(_MAX_SSE_LINE_BYTES + 1)
                    if not raw_line:
                        break
                    if len(raw_line) > _MAX_SSE_LINE_BYTES:
                        raise ValueError("Upstream SSE line exceeds the relay byte limit")
                    line = raw_line.decode("utf-8", "replace")
                    if not enqueue("line", line):
                        break
                    # OpenAI SSE is complete at [DONE], not at HTTP EOF. A
                    # keep-alive socket may stay open until its read timeout.
                    # Do not perform another read after the terminal marker.
                    if is_stream_done_line(line):
                        break
            except Exception as exc:
                enqueue("error", exc)
            finally:
                enqueue("done", None)

        thread = threading.Thread(target=reader, daemon=True, name="future-provider-stream-" + writer.msg_id)
        line_count = 0
        next_peer_check = 0.0
        try:
            if upstream_socket is not None:
                upstream_socket.settimeout(_stream_seconds("HUANXIN_PROXY_STREAM_IDLE_SECONDS", connect_timeout))
            # Bound sends to a client that has stopped reading but left TCP open.
            self.connection.settimeout(min(10, stream_seconds))
            self._stream_started = True
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            writer.start()
            thread.start()
            while True:
                now = time.monotonic()
                if now >= next_peer_check:
                    if _client_disconnected(self):
                        return line_count
                    next_peer_check = now + _STREAM_PEER_CHECK_SECONDS
                if now >= deadline:
                    raise StreamRelayTimeout("Provider stream exceeded its wall-clock limit")
                try:
                    kind, value = line_queue.get(timeout=min(next_peer_check, deadline) - now)
                except queue.Empty:
                    writer.maybe_ping()
                    continue
                if kind == "line":
                    line_count += 1
                    feed_stream_line(writer, value)
                    writer.maybe_ping()
                elif kind == "error":
                    if is_upstream_timeout(value):
                        raise StreamRelayTimeout("Provider stream exceeded its upstream idle limit") from value
                    debug_log("stream_live upstream error mid-stream: %r" % value)
                    raise ValueError("Upstream stream read failed") from value
                else:  # done
                    break
            writer.finish()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            # The client cancelled. Do not finish partial calls or replay the
            # request through the buffered path after SSE has begun.
            pass
        except Exception as exc:
            debug_log("stream_live incomplete stream without replay: %r" % exc)
            try:
                message = str(exc) if isinstance(exc, StreamRelayTimeout) else "Provider stream ended before valid completion"
                writer._send("error", {"error": {"type": "api_error", "message": message}})
            except OSError:
                pass
        finally:
            stop_reader.set()
            # HTTPResponse.close() can wait for the buffered reader's lock.
            # On cancellation/parser failure its next read may still be
            # blocked in the socket. Wake it before closing; urllib's private
            # layout is guarded so alternate/fake response objects still work.
            if thread.is_alive():
                try:
                    if upstream_socket is not None:
                        upstream_socket.shutdown(socket.SHUT_RDWR)
                except Exception:
                    pass
            try:
                resp.close()
            except Exception:
                pass
            if thread.is_alive():
                thread.join(timeout=0.25)
        return line_count

    def write_stream(self, response: dict[str, Any]) -> None:
        events: list[dict[str, Any]] = [{"type": "message_start", "message": {**response, "content": []}}]
        for index, block in enumerate(response.get("content") or []):
            if not isinstance(block, dict):
                continue
            if block.get("type") == "tool_use":
                input_json = json.dumps(block.get("input") or {}, separators=(",", ":"))
                events.extend(
                    [
                        {
                            "type": "content_block_start",
                            "index": index,
                            "content_block": {
                                "type": "tool_use",
                                "id": block["id"],
                                "name": block["name"],
                                "input": {},
                            },
                        },
                        {
                            "type": "content_block_delta",
                            "index": index,
                            "delta": {"type": "input_json_delta", "partial_json": input_json},
                        },
                        {"type": "content_block_stop", "index": index},
                    ]
                )
            else:
                text = block.get("text") if isinstance(block.get("text"), str) else ""
                events.extend(
                    [
                        {"type": "content_block_start", "index": index, "content_block": {"type": "text", "text": ""}},
                        {"type": "content_block_delta", "index": index, "delta": {"type": "text_delta", "text": text}},
                        {"type": "content_block_stop", "index": index},
                    ]
                )
        events.extend(
            [
                {
                    "type": "message_delta",
                    "delta": {"stop_reason": response["stop_reason"], "stop_sequence": None},
                    "usage": response["usage"],
                },
                {"type": "message_stop"},
            ]
        )
        try:
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            for event in events:
                self.wfile.write(f"event: {event['type']}\n".encode("utf-8"))
                self.wfile.write(f"data: {json.dumps(event, separators=(',', ':'))}\n\n".encode("utf-8"))
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            # Client (Future CLI) hung up mid-stream (e.g. cancelled turn). This is
            # normal; swallow it so the worker thread does not spew a traceback.
            return

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A003
        return


class QuietThreadingHTTPServer(ThreadingHTTPServer):
    """Threading server that stays up no matter what a single request does.

    * ``daemon_threads`` so worker threads never block interpreter shutdown.
    * ``allow_reuse_address`` so a supervisor can rebind the same port instantly
      after a restart (prevents transient ECONNREFUSED windows).
    * ``handle_error`` swallows the routine "client hung up" errors instead of
      dumping a traceback per cancelled turn.
    """

    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request: Any, client_address: Any) -> None:
        exc = sys.exc_info()[1]
        if isinstance(exc, (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)):
            return
        super().handle_error(request, client_address)


def main() -> int:
    args = parse_args()
    server = QuietThreadingHTTPServer((args.host, args.port), Handler)
    server.upstream_url = args.upstream_url.rstrip("/") + "/v1/chat/completions"  # type: ignore[attr-defined]
    server.upstream_token = args.upstream_token  # type: ignore[attr-defined]
    server.model_name = args.model_name  # type: ignore[attr-defined]
    server.appcode = args.appcode or ""  # type: ignore[attr-defined]
    server.max_input_chars = args.max_input_chars  # type: ignore[attr-defined]
    server.insecure = args.insecure  # type: ignore[attr-defined]
    server.verify_context = ssl.create_default_context()  # type: ignore[attr-defined]
    insecure_context = ssl.create_default_context()
    insecure_context.check_hostname = False
    insecure_context.verify_mode = ssl.CERT_NONE
    server.insecure_context = insecure_context  # type: ignore[attr-defined]
    if args.insecure:
        sys.stderr.write("[huanxin-proxy] WARNING: upstream TLS verification disabled (--insecure).\n")
        sys.stderr.flush()
    try:
        server.serve_forever()
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
