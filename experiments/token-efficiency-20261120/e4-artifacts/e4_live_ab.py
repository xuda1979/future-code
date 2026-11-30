#!/usr/bin/env python3
"""E4 live A/B: tool-result distillation OFF vs ON, real binary, real upstream.

Chain (per PLAN.md E4 live arm):
    future-code (real binary, --print one-shot, fixture workspace)
      -> local huanxin proxy (worktree copy, free port)
        -> LAN GLM-5.3 (http://192.168.137.70:8800)

Both arms use the SAME proxy code; only HUANXIN_PROXY_DISTILL_TOOL_RESULTS
differs (off vs "1"). Metric: summed provider input_tokens from E0 telemetry
(usage_source == "provider" — PLAN.md §3 forbids estimated-token wins).
Ship bar: R_i tokens drop >= 40% w/ 100% root-cause recall offline AND no
rise in retry turns live + completion parity. This harness measures the live
clauses: input_tokens, turns, retry turns, completion, root-cause recall.

The fixture workspace is rebuilt identically per arm (same seeds, same
files), and each arm gets a fresh git repo so the model sees the same
starting state. Non-determinism between arms (model sampling) is mitigated
by comparing token mass, not exact transcripts.
"""

import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO = Path("/home/david/software/fc-token-efficiency")
ART = REPO / "experiments/token-efficiency-20261120/e4-artifacts"
BINARY = Path("/home/david/software/future-code/future-code")
PROXY = REPO / "future_huanxin_future_proxy.py"
UPSTREAM = "http://192.168.137.70:8800"
MODEL = "GLM-5.3"
NO_PROXY = "127.0.0.1,localhost,192.168.137.70"
TMP = Path(os.environ.get("E4_LIVE_TMP", "") or tempfile.mkdtemp(prefix="e4-live-"))
TMP.mkdir(parents=True, exist_ok=True)

PROMPT = """You are verifying a small workspace. Do exactly this, using the available tools:

1. Run `bun test bun_fail.test.ts` and note the failing assertion.
2. Run `python3 -m pytest test_bad.py` and note the failing assertions.
3. Run `python3 chip_check.py pass` and note the verdict.
4. Run `python3 chip_check.py fail` and note the verdict and diagnostic.
5. Read the file `notes.md` twice (two separate Read calls).
6. Then answer, in plain text:
   a. The bun test: which expect failed, expected vs received values, file:line.
   b. pytest: every failing assertion with expected vs actual values, file:line for each.
   c. chip pass verdict, and chip fail verdict + diagnostic text.
   d. The full content of notes.md (quote it verbatim).
   Do not re-run any command. Report from what you already observed."""

BUN_FAIL_TEST = '''import { expect, test } from "bun:test";

function add(a: number, b: number): number {
  return a + b;
}

test("add(1, 1) is 3", () => {
  expect(add(1, 1)).toBe(3);
});

test("add(0, 0) is 0", () => {
  expect(add(0, 0)).toBe(0);
});

test("add(-1, -1) is -2", () => {
  expect(add(-1, -1)).toBe(-2);
});
'''

PYTEST_FAIL = '''def add(a, b):
    return a + b


def test_add_positive():
    assert add(1, 1) == 3, "add(1,1) must equal 3"


def test_add_zero():
    assert add(0, 0) == 0


def test_add_negative():
    assert add(-1, -1) == -1, "add(-1,-1) must equal -2"
'''

CHIP_DRIVER = '''import json, sys, tempfile
from pathlib import Path
sys.path.insert(0, "/home/david/software/fc-token-efficiency/adapters/chip-verification")
from runner import run_plan

MODE = sys.argv[1]
root = Path(tempfile.mkdtemp(prefix="e4-chip-"))

BASE_PLAN = {"schema": 1, "name": "protocol-test", "inputs": ["producer.py"],
             "maxParallel": 2, "timeoutMs": 3000, "maxOutputBytes": 4096, "maxArtifactBytes": 16384,
             "requirements": [{"id": "behavior", "description": "Declared fixture behavior", "evidence": "simulation", "cases": ["trial"]}],
             "cases": [{"id": "trial", "seeds": [1, 17], "steps": [
                 {"argv": [sys.executable, "{project}/producer.py", "{seed}"], "timeoutMs": 1500}],
                 "evidence": {"format": "checks-json", "path": "result.json", "checks": ["order"]}}],
             "coverage": [{"id": "edges", "case": "trial", "bins": ["empty", "full"], "minimum": 1.0}]}

PRODUCER_PASS = \'\'\'import json,sys
from pathlib import Path
seed=int(sys.argv[1])
Path("result.json").write_text(json.dumps({"schema":1,"seed":seed,
"checks":[{"id":"order","passed":True}],"bins":{"empty":int(seed==1),"full":int(seed==17)}}))
\'\'\'

PRODUCER_FAIL = \'\'\'import sys
print("design mismatch",flush=True)
raise SystemExit(1)
\'\'\'

(root / "producer.py").write_text(PRODUCER_PASS if MODE == "pass" else PRODUCER_FAIL)
report = run_plan(BASE_PLAN, root, root / "out")
print(json.dumps(report, indent=1))
sys.exit(0 if report["verdict"] == "PASS" else 1)
'''

NOTES_MD = """# Session notes (E4 fixture)

- line one: the quick brown fox
- line two: jumps over the lazy dog
- line three: pack my box with five dozen liquor jugs
- line four: the five boxing wizards jump quickly
- line five: bright vixens jump; dozy fowl quack
"""

ROOT_CAUSE_LABELS = {
    "bun": [
        "error: expect(received).toBe(expected)",
        "Expected: 3",
        "Received: 2",
        "bun_fail.test.ts:8",
    ],
    "pytest": [
        "AssertionError: add(1,1) must equal 3",
        "test_bad.py:6",
        "AssertionError: add(-1,-1) must equal -2",
        "test_bad.py:14",
    ],
    "chip_fail": [
        "design mismatch",
        "TOOL_EXIT",
    ],
    "notes": [
        "line one: the quick brown fox",
        "line five: bright vixens jump; dozy fowl quack",
    ],
}

# Expected tool calls for the fixture task; more executed tool results than
# this means the model re-ran something (retry turns).
EXPECTED_TOOL_CALLS = 6


def free_port() -> int:
    import socket
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def build_workspace(ws: Path) -> None:
    ws.mkdir(parents=True, exist_ok=True)
    (ws / "bun_fail.test.ts").write_text(BUN_FAIL_TEST)
    (ws / "test_bad.py").write_text(PYTEST_FAIL)
    (ws / "chip_check.py").write_text(CHIP_DRIVER)
    (ws / "notes.md").write_text(NOTES_MD)
    subprocess.run(["git", "init", "-q"], cwd=ws, check=True)
    subprocess.run(["git", "add", "-A"], cwd=ws, check=True)
    subprocess.run(
        ["git", "-c", "user.name=e4", "-c", "user.email=e4@local", "commit", "-qm", "fixture"],
        cwd=ws, check=True,
    )


def wait_http(port: int, timeout: float = 15.0) -> None:
    import socket
    deadline = time.time() + timeout
    while time.time() < deadline:
        with socket.socket() as s:
            s.settimeout(0.5)
            if s.connect_ex(("127.0.0.1", port)) == 0:
                return
        time.sleep(0.2)
    raise RuntimeError(f"proxy on port {port} never opened")


def child_env(base: dict, base_url: str, config_dir: Path) -> dict[str, str]:
    """Strip proxy/model env, point the CLI at the local proxy."""
    env = {}
    for key, value in base.items():
        kl = key.lower()
        if kl.startswith(("future_", "anthropic_", "claude", "huanxin")):
            continue
        if kl.endswith("_proxy") or kl == "no_proxy":
            continue
        env[key] = value
    env["FUTURE_BASE_URL"] = base_url
    env["FUTURE_API_KEY"] = "e4-dummy-key"
    env["FUTURE_CONFIG_DIR"] = str(config_dir)
    env["FUTURE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1"
    env["NO_PROXY"] = NO_PROXY
    env["no_proxy"] = NO_PROXY
    env["PATH"] = base.get("PATH", os.environ["PATH"])
    return env


def run_arm(arm: str, out: Path) -> dict:
    out.mkdir(parents=True, exist_ok=True)
    ws = out / "workspace"
    build_workspace(ws)
    port = free_port()
    config_dir = out / "config"
    config_dir.mkdir()

    proxy_env = {
        "PATH": os.environ["PATH"],
        "HUANXIN_PROXY_UPSTREAM_TOKEN": os.environ["HUANXIN_PROXY_UPSTREAM_TOKEN"],
        "HUANXIN_GLM52_RETRIES": "1",
        "HUANXIN_PROXY_TOKEN_TELEMETRY": str(out / f"telemetry_{arm}.jsonl"),
        "HUANXIN_PROXY_DEBUG_LOG": str(out / f"proxy_debug_{arm}.log"),
        "NO_PROXY": NO_PROXY,
        "no_proxy": NO_PROXY,
    }
    if arm == "on":
        proxy_env["HUANXIN_PROXY_DISTILL_TOOL_RESULTS"] = "1"

    proxy_log = open(out / f"proxy_stdout_{arm}.log", "w")
    proxy = subprocess.Popen(
        [
            sys.executable, str(PROXY),
            "--host", "127.0.0.1", "--port", str(port),
            "--upstream-url", UPSTREAM, "--model-name", MODEL,
            "--max-input-chars", "440000",
        ],
        env=proxy_env, stdout=proxy_log, stderr=subprocess.STDOUT, cwd=str(REPO),
    )
    result: dict = {"arm": arm, "port": port, "proxy_rc": None, "cli_rc": None}
    try:
        wait_http(port)
        result["proxy_listening"] = True
        cli_env = child_env(os.environ, f"http://127.0.0.1:{port}", config_dir)
        t0 = time.time()
        cli = subprocess.run(
            [
                str(BINARY), "--bare", "--print", "--output-format", "json",
                "--no-session-persistence", "--permission-mode", "bypassPermissions",
                "--model", MODEL, PROMPT,
            ],
            cwd=str(ws), env=cli_env,
            stdout=open(out / f"cli_stdout_{arm}.json", "w"),
            stderr=open(out / f"cli_stderr_{arm}.log", "w"),
            timeout=1800,
        )
        result["cli_rc"] = cli.returncode
        result["cli_seconds"] = round(time.time() - t0, 1)
    finally:
        proxy.terminate()
        try:
            result["proxy_rc"] = proxy.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proxy.kill()
            proxy.wait()
        proxy_log.close()
    return result


def parse_telemetry(path: Path) -> list[dict]:
    records = []
    if not path.exists():
        return records
    for line in path.read_text().splitlines():
        line = line.strip()
        if line:
            try:
                records.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    return records


def final_text(cli_stdout: Path) -> str:
    """Extract the assistant's final text from --print JSON output."""
    try:
        payload = json.loads(cli_stdout.read_text())
    except Exception:
        return cli_stdout.read_text(errors="replace") if cli_stdout.exists() else ""
    if isinstance(payload, dict):
        # {"type":"result","result":"..."} or {"result": "..."}
        for key in ("result", "text", "content"):
            value = payload.get(key)
            if isinstance(value, str):
                return value
            if isinstance(value, list):
                parts = []
                for item in value:
                    if isinstance(item, dict) and item.get("type") == "text":
                        parts.append(item.get("text", ""))
                if parts:
                    return "\n".join(parts)
    return json.dumps(payload)[:4000]


def analyze_arm(out: Path, arm: str, run: dict) -> dict:
    telem = parse_telemetry(out / f"telemetry_{arm}.jsonl")
    provider = [t for t in telem if t.get("usage_source") == "provider"]
    estimated = [t for t in telem if t.get("usage_source") != "provider"]
    input_tokens = sum(int(t.get("input_tokens") or 0) for t in provider)
    output_tokens = sum(int(t.get("output_tokens") or 0) for t in provider)
    # Retry accounting: telemetry's tool_result_count is client-side and
    # cumulative, so the last record's value = total executed tool calls.
    tr_counts = [int(t.get("tool_result_count") or 0) for t in telem]
    answer = final_text(out / f"cli_stdout_{arm}.json")
    recall = {}
    for group, labels in ROOT_CAUSE_LABELS.items():
        found = [lab for lab in labels if lab in answer]
        recall[group] = {"found": len(found), "total": len(labels),
                         "missing": [lab for lab in labels if lab not in answer]}
    return {
        "arm": arm,
        "run": run,
        "n_requests": len(telem),
        "n_provider": len(provider),
        "n_estimated": len(estimated),
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "cached_tokens": sum(int(t.get("cached_tokens") or 0) for t in provider),
        "per_turn_input": [t.get("input_tokens") for t in provider],
        "tool_result_counts": tr_counts,
        "total_tool_calls": tr_counts[-1] if tr_counts else 0,
        "answer_chars": len(answer),
        "recall": recall,
        "answer_path": str(out / f"cli_stdout_{arm}.json"),
        "telemetry_path": str(out / f"telemetry_{arm}.jsonl"),
    }


def main() -> int:
    out_root = TMP / "run"
    print(f"[e4-live] output root: {out_root}", flush=True)
    results = {}
    for arm in ("off", "on"):
        arm_dir = out_root / arm
        print(f"[e4-live] === arm {arm.upper()} ===", flush=True)
        run = run_arm(arm, arm_dir)
        results[arm] = analyze_arm(arm_dir, arm, run)
        print(f"[e4-live] arm {arm}: {json.dumps({k: results[arm][k] for k in ('n_requests', 'n_provider', 'input_tokens', 'output_tokens', 'total_tool_calls')})}", flush=True)

    off, on = results["off"], results["on"]
    delta_pct = None
    if off["input_tokens"] > 0:
        delta_pct = round(100.0 * (off["input_tokens"] - on["input_tokens"]) / off["input_tokens"], 1)
    comparison = {
        "input_tokens_off": off["input_tokens"],
        "input_tokens_on": on["input_tokens"],
        "input_token_drop_pct": delta_pct,
        "requests_off_on": [off["n_requests"], on["n_requests"]],
        "provider_records_off_on": [off["n_provider"], on["n_provider"]],
        "tool_calls_off_on": [off["total_tool_calls"], on["total_tool_calls"]],
        "expected_tool_calls": EXPECTED_TOOL_CALLS,
        "all_provider": off["n_estimated"] == 0 and on["n_estimated"] == 0,
        "completion_parity": {
            "off_rc": off["run"]["cli_rc"],
            "on_rc": on["run"]["cli_rc"],
            "recall_off": off["recall"],
            "recall_on": on["recall"],
        },
    }
    summary = {"schema": 1, "arms": results, "comparison": comparison,
               "prompt_chars": len(PROMPT), "upstream": UPSTREAM, "model": MODEL}
    (ART / "e4_live_ab_results.json").write_text(json.dumps(summary, indent=1))
    print(json.dumps(comparison, indent=1))
    print(f"[e4-live] results -> {ART / 'e4_live_ab_results.json'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
