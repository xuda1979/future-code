#!/usr/bin/env python3
"""E1 step 1: record real multi-turn CLI request bodies against a scripted
Future-Messages provider, then property-test prefix stability.

Layer A: the request bodies the REAL future-code binary sends per turn
         (system + tools + message-history prefix stability).
Layer B: the upstream bodies the PRODUCTION proxy conversion produces from
         those recorded bodies (future_huanxin_future_proxy.build_upstream_body),
         i.e. what an OpenAI-compatible upstream would re-render through its
         chat template.

Scripted flow (proven pattern from scripts/bench-agent-cli-replay.py):
read -> edit -> finish on the frozen general-research fixture, so the client
executes real Read/Edit tool calls and grows a genuine multi-turn history.

Per PLAN.md E1: if the prefix is already byte-stable on this baseline, the
client zone is disciplined and proxy-side canonicalization must clear the
>=30% uncached-share bar on its own.
"""
import argparse
import itertools
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
MODEL = "claude-sonnet-4-6"
OLD = 'bool(row.get("verified"))'
NEW = 'row.get("verified") is True'
FIXTURE = ROOT / "examples" / "agent-comparison" / "fixtures" / "general-research"
FIXTURE_FILES = ["metrics.py", "manifests.py", "candidates.py", "jobs.py", "README.md"]
PROMPT = ("Fix the verified-outcome metric so string/number statuses never count "
          "as boolean success. Preserve real booleans and empty batches; edit only metrics.py.")


def message_events(tool, arguments, round_no):
    usage = {"input_tokens": 32, "output_tokens": 0}
    yield {"type": "message_start", "message": {
        "id": f"msg_e1_r{round_no}", "type": "message", "role": "assistant", "model": MODEL,
        "content": [], "stop_reason": None, "stop_sequence": None, "usage": usage,
    }}
    if tool:
        block = {"type": "tool_use", "id": f"toolu_e1_r{round_no}", "name": tool, "input": {}}
        delta = {"type": "input_json_delta", "partial_json": json.dumps(arguments)}
    else:
        block = {"type": "text", "text": ""}
        delta = {"type": "text_delta", "text": "Finished the requested edit."}
    yield {"type": "content_block_start", "index": 0, "content_block": block}
    yield {"type": "content_block_delta", "index": 0, "delta": delta}
    yield {"type": "content_block_stop", "index": 0}
    yield {"type": "message_delta", "delta": {
        "stop_reason": "tool_use" if tool else "end_turn", "stop_sequence": None,
    }, "usage": {"output_tokens": 12}}
    yield {"type": "message_stop"}


class Recorder(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def _record(self, entry):
        with self.server.record_lock:
            entry["seq"] = next(self.server.record_seq)
            self.server.records.append(entry)

    def do_GET(self):
        self._record({"ts": time.time(), "method": "GET", "path": self.path, "raw": ""})
        self.send_error(404)

    def do_POST(self):
        endpoint_path = self.path.split("?", 1)[0].strip("/")
        parts = endpoint_path.split("/")
        if parts != ["v1", "messages"] and parts != ["v1", "messages", "count_tokens"]:
            self._record({"ts": time.time(), "method": "POST", "path": self.path, "raw": ""})
            self.send_error(404)
            return
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length).decode("utf-8", "replace") if length else ""
        entry = {"ts": time.time(), "method": "POST", "path": endpoint_path, "raw": raw}
        try:
            body = json.loads(raw) if raw else {}
        except json.JSONDecodeError:
            entry["parse_error"] = True
            body = {}
        entry["stream"] = bool(body.get("stream"))

        if parts == ["v1", "messages", "count_tokens"]:
            entry["endpoint"] = "count_tokens"
            self._record(entry)
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"input_tokens":32}')
            return

        entry["endpoint"] = "messages"
        tools = {t["name"].lower(): t for raw_tool in body.get("tools", [])
                 if "name" in (t := raw_tool.get("function", raw_tool))}
        rounds = [r["action"] for r in self.server.records if r.get("action") not in (None, "auxiliary")]
        action = ("read", "edit", "finish")[min(len(rounds), 2)] if "read" in tools and "edit" in tools else "auxiliary"
        tool_name = None
        arguments = {}
        if action in {"read", "edit"}:
            tool = tools[action]
            tool_name = tool["name"]
            properties = tool.get("input_schema", tool.get("parameters", {})).get("properties", {})
            path_parameter = "filePath" if "filePath" in properties else "file_path"
            arguments = {path_parameter: str(self.server.workspace / "metrics.py")}
            if action == "edit":
                update = {"oldString": OLD, "newString": NEW, "replaceAll": False} if "oldString" in properties else {
                    "old_string": OLD, "new_string": NEW, "replace_all": False,
                }
                arguments.update({key: value for key, value in update.items() if key in properties})
        entry["action"] = action
        entry["scripted_tool"] = tool_name
        self._record(entry)
        self.send_response(200)
        if not body.get("stream"):
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({
                "id": "msg_fixture_aux", "type": "message", "role": "assistant", "model": MODEL,
                "content": [{"type": "text", "text": "Repair verified metrics"}],
                "stop_reason": "end_turn", "stop_sequence": None,
                "usage": {"input_tokens": 32, "output_tokens": 12},
            }).encode())
            return
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for event in message_events(tool_name, arguments, len(rounds)):
            self.wfile.write(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode())


def prepare_workspace(out: Path) -> Path:
    workspace = out / "workspace"
    workspace.mkdir(parents=True)
    for name in FIXTURE_FILES:
        shutil.copy2(FIXTURE / name, workspace / name)
    git = shutil.which("git")
    if not git:
        raise RuntimeError("git not found on PATH")
    def run_git(*args):
        subprocess.run([git, *args], cwd=workspace, check=True, capture_output=True)
    run_git("init", "--quiet")
    run_git("add", "--", *FIXTURE_FILES)
    run_git("-c", "user.name=Benchmark Fixture", "-c", "user.email=fixture@example.invalid",
            "commit", "--quiet", "-m", "Frozen generic R&D regression fixture")
    return workspace


def child_env(port: int, out: Path) -> dict[str, str]:
    env = {}
    for key, value in os.environ.items():
        if key.startswith(("FUTURE", "ANTHROPIC", "CLAUDE", "HUANXIN")):
            continue
        if key.lower().endswith("_proxy") or key.lower() == "no_proxy":
            continue
        env[key] = value
    env["FUTURE_BASE_URL"] = f"http://127.0.0.1:{port}"
    env["FUTURE_API_KEY"] = "e1-recorder-key"
    env["FUTURE_CONFIG_DIR"] = str(out / "future-state")
    env["FUTURE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1"
    env["NO_PROXY"] = env["no_proxy"] = "127.0.0.1,localhost"
    return env


def ser(value) -> str:
    """Serialization preserving parsed key order (compact, like JSON.stringify)."""
    return json.dumps(value, separators=(",", ":"))


def strip_cache_annotations(value):
    """Deep-copy with cache_control removed.

    The CLI deliberately moves the ephemeral cache breakpoint to the newest
    tail each turn; that is incremental caching working as designed, not
    content mutation. Prefix-content stability must be judged with the
    annotation stripped, while the annotation placement itself is reported
    separately.
    """
    if isinstance(value, dict):
        return {k: strip_cache_annotations(v) for k, v in value.items() if k != "cache_control"}
    if isinstance(value, list):
        return [strip_cache_annotations(v) for v in value]
    return value


def ser_sorted(value) -> str:
    return json.dumps(value, separators=(",", ":"), sort_keys=True)


def pair_stability(a: dict, b: dict) -> dict:
    sa, sb = a.get("system"), b.get("system")
    ta, tb = a.get("tools"), b.get("tools")
    ma, mb = a.get("messages") or [], b.get("messages") or []
    k = len(ma)
    names = lambda tools: [t.get("name") for t in (tools or []) if isinstance(t, dict)]
    sa_s, sb_s = strip_cache_annotations(sa), strip_cache_annotations(sb)
    ma_s, mb_s = strip_cache_annotations(ma), strip_cache_annotations(mb)
    return {
        "system_order_stable": ser(sa_s) == ser(sb_s),
        "system_content_stable": ser_sorted(sa_s) == ser_sorted(sb_s),
        "tools_order_stable": ser(ta) == ser(tb),
        "tools_content_stable": ser_sorted(ta) == ser_sorted(tb),
        "tools_names_equal": names(ta) == names(tb),
        "messages_prefix_parsed_stable": len(mb) >= k and mb_s[:k] == ma_s,
        "messages_prefix_bytes_stable": len(mb) >= k and ser(mb_s[:k]) == ser(ma_s),
        "messages_prefix_raw_stable": len(mb) >= k and ser(mb[:k]) == ser(ma),
        "messages_counts": [k, len(mb)],
        "system_chars": [len(ser(sa)) if sa is not None else None,
                         len(ser(sb)) if sb is not None else None],
        "tools_chars": [len(ser(ta)) if ta else 0, len(ser(tb)) if tb else 0],
    }


def all_stable(pairs: list[dict], *keys: str) -> bool:
    return all(all(pair[key] for key in keys) for pair in pairs)


def analyze(records: list[dict], out: Path) -> dict:
    main = [r for r in records if r.get("endpoint") == "messages" and r.get("action") not in (None, "auxiliary")]
    bodies = [json.loads(r["raw"]) for r in main]

    # tool_use id coverage across every recorded main-turn body (proxy uuid4
    # fallback in convert_messages fires only when an id is missing).
    tool_use_total = tool_use_missing_id = 0
    for body in bodies:
        for message in body.get("messages", []):
            for item in (message.get("content") or []) if isinstance(message.get("content"), list) else []:
                if isinstance(item, dict) and item.get("type") == "tool_use":
                    tool_use_total += 1
                    if not isinstance(item.get("id"), str):
                        tool_use_missing_id += 1

    layer_a_pairs = [pair_stability(a, b) for a, b in zip(bodies, bodies[1:])]

    # Layer B: production proxy conversion on the recorded bodies.
    sys.path.insert(0, str(ROOT))
    import future_huanxin_future_proxy as proxy
    stub = SimpleNamespace(model_name="GLM-5.3", max_input_chars=440000)
    upstreams = [proxy.build_upstream_body(stub, body) for body in bodies]
    layer_b_pairs = []
    for ua, ub in zip(upstreams, upstreams[1:]):
        msgsa, msgsb = ua["messages"], ub["messages"]
        k = len(msgsa)
        ser_a = json.dumps(msgsa)
        full_a, full_b = json.dumps(ua), json.dumps(ub)
        common = os.path.commonprefix([full_a, full_b])
        layer_b_pairs.append({
            "system_content_stable": msgsa[:1] == msgsb[:1],
            "tools_serialization_stable": ser(ua.get("tools")) == ser(ub.get("tools")),
            "messages_prefix_parsed_stable": len(msgsb) >= k and msgsb[:k] == msgsa,
            "messages_prefix_bytes_stable": len(msgsb) >= k and ser(msgsb[:k]) == ser(msgsa),
            # Wire-text divergence point vs the end of turn i's messages array:
            # the upstream's chat template re-renders messages+tools, so what
            # matters is the parsed arrays; the wire common-prefix is reported
            # as a cross-check (should reach the end of msgsa).
            "wire_commonprefix_len": len(common),
            "wire_messages_a_len": len(full_a),
            "expected_prefix_len": len('{"messages": ') + len(ser_a) - 1,
            "messages_counts": [k, len(msgsb)],
        })

    analysis = {
        "recorded_requests": len(records),
        "main_turns": len(bodies),
        "main_actions": [r.get("action") for r in main],
        "aux_requests": sum(1 for r in records if r.get("endpoint") == "messages" and r.get("action") == "auxiliary"),
        "count_tokens_requests": sum(1 for r in records if r.get("endpoint") == "count_tokens"),
        "tool_use_total": tool_use_total,
        "tool_use_missing_id": tool_use_missing_id,
        "layer_a": {
            "pairs": layer_a_pairs,
            "system_fully_stable": bool(bodies) and all_stable(layer_a_pairs, "system_order_stable", "system_content_stable"),
            "tools_fully_stable": bool(bodies) and all_stable(layer_a_pairs, "tools_order_stable", "tools_content_stable", "tools_names_equal"),
            "messages_prefix_fully_stable": bool(bodies) and all_stable(layer_a_pairs, "messages_prefix_parsed_stable", "messages_prefix_bytes_stable"),
        },
        "layer_b": {
            "pairs": layer_b_pairs,
            "system_fully_stable": bool(upstreams) and all_stable(layer_b_pairs, "system_content_stable"),
            "tools_fully_stable": bool(upstreams) and all_stable(layer_b_pairs, "tools_serialization_stable"),
            "messages_prefix_fully_stable": bool(upstreams) and all_stable(layer_b_pairs, "messages_prefix_parsed_stable", "messages_prefix_bytes_stable"),
            "uuid4_fallback_would_fire": tool_use_missing_id > 0,
        },
        "per_turn": [{
            "action": r.get("action"),
            "n_messages": len(b.get("messages") or []),
            "tools_count": len(b.get("tools") or []),
            "system_chars": len(ser(b.get("system"))) if b.get("system") is not None else 0,
            "tools_chars": len(ser(b.get("tools") or [])),
            "messages_chars": len(ser(b.get("messages") or [])),
            "body_chars": len(r["raw"]),
        } for r, b in zip(main, bodies)],
    }
    (out / "analysis.json").write_text(json.dumps(analysis, indent=2) + "\n")
    with open(out / "requests.jsonl", "w") as sink:
        for r in records:
            sink.write(json.dumps({k: v for k, v in r.items() if k != "seq"}) + "\n")
    return analysis


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--binary", type=Path, default=ROOT / "future-code")
    parser.add_argument("--timeout", type=int, default=180)
    args = parser.parse_args()
    out = args.out.resolve()
    if out.exists():
        raise SystemExit(f"output dir already exists: {out}")
    out.mkdir(parents=True)
    workspace = prepare_workspace(out)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Recorder)
    server.records = []
    server.record_lock = threading.Lock()
    server.record_seq = itertools.count()
    server.workspace = workspace
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_port

    argv = [str(args.binary), "--bare", "--print", "--output-format", "json",
            "--no-session-persistence", "--permission-mode", "acceptEdits",
            "--model", MODEL, PROMPT]
    started = time.time()
    try:
        run = subprocess.run(argv, cwd=workspace, env=child_env(port, out),
                             capture_output=True, text=True, timeout=args.timeout)
        exit_code, stdout, stderr = run.returncode, run.stdout, run.stderr
    except subprocess.TimeoutExpired as exc:
        exit_code = None
        stdout = exc.stdout.decode() if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        stderr = exc.stderr.decode() if isinstance(exc.stderr, bytes) else (exc.stderr or "")
    finally:
        server.shutdown()
        thread.join()
        server.server_close()
    (out / "agent.stdout.log").write_text(stdout or "")
    (out / "agent.stderr.log").write_text(stderr or "")

    metrics_py = (workspace / "metrics.py").read_text()
    edit_applied = NEW in metrics_py and OLD not in metrics_py
    analysis = analyze(server.records, out)
    analysis["cli_exit_code"] = exit_code
    analysis["cli_duration_s"] = round(time.time() - started, 2)
    analysis["edit_applied"] = edit_applied
    (out / "analysis.json").write_text(json.dumps(analysis, indent=2) + "\n")

    print(json.dumps({
        "out": str(out),
        "main_turns": analysis["main_turns"],
        "main_actions": analysis["main_actions"],
        "cli_exit_code": exit_code,
        "cli_duration_s": analysis["cli_duration_s"],
        "edit_applied": edit_applied,
        "layer_a_system_stable": analysis["layer_a"]["system_fully_stable"],
        "layer_a_tools_stable": analysis["layer_a"]["tools_fully_stable"],
        "layer_a_messages_prefix_stable": analysis["layer_a"]["messages_prefix_fully_stable"],
        "layer_b_system_stable": analysis["layer_b"]["system_fully_stable"],
        "layer_b_tools_stable": analysis["layer_b"]["tools_fully_stable"],
        "layer_b_messages_prefix_stable": analysis["layer_b"]["messages_prefix_fully_stable"],
        "tool_use_missing_id": analysis["tool_use_missing_id"],
    }, indent=2))

    problems = []
    if analysis["main_turns"] < 3:
        problems.append(f"expected >=3 main turns, got {analysis['main_turns']}")
    if not edit_applied:
        problems.append("scripted edit did not apply to workspace metrics.py")
    if exit_code != 0:
        problems.append(f"cli exit code {exit_code}")
    raw_bodies = [r["raw"] for r in server.records if r.get("endpoint") == "messages" and r.get("action") not in (None, "auxiliary")]
    if len(raw_bodies) >= 2 and len(set(raw_bodies)) < len(raw_bodies):
        problems.append("consecutive main-turn bodies are byte-identical (history did not grow)")
    if problems:
        print("HARNESS PROBLEMS: " + "; ".join(problems), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
