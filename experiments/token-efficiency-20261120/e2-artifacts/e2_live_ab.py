#!/usr/bin/env python3
"""E2 live A/B: lazy tool registry OFF vs ON (FUTURE_CODE_LAZY_TOOLS).

Chain (per PLAN.md E2, live mandatory, agent-productivity-20261118
contract):
    future-code (REBUILT worktree binary, --print stream-json)
      -> local huanxin proxy (worktree copy, distill OFF in BOTH arms)
        -> LAN GLM-5.3 (http://192.168.137.70:8800)

Both arms use the SAME rebuilt binary and the SAME proxy config; the ONLY
difference is FUTURE_CODE_LAZY_TOOLS in the CLI child env (absent vs "1"),
which gates the lazy registry: boot with core-6 tool schemas
(Bash/Read/Edit/Write/Glob/Grep) + load_capability, deferring the other 13
base-tool schemas until the model loads them (or calls them directly —
the direct-call safety net appends the schema on the next request).

Tasks: the frozen general-research fixture's 4 repair cases
  (metrics-fidelity, manifest-integrity, candidate-completeness,
   job-idempotence), each in a FRESH git repo per trial, scored by the
   EXTERNAL checker research_check.py (verifier-accepted = check exit 0
   after red-control verified the defect reproduces).
Primary metric: T_in per completed task (summed provider input_tokens,
usage_source=provider — PLAN.md forbids estimated-token wins).
Guard metrics: completion parity (checker-accepted count), N growth
(requests per task, ship bar allows <= +1 turn avg), foundry suite 921
(run separately), out-of-scope edit rejection (allowedPaths).

Ship bar (PLAN.md E2, verbatim): "T_in per completed task drops >= 25%
AND completion parity AND N growth <= 1 turn average."

Arms interleave off/on per (rep, case) so upstream drift hits both.
Results persist after every trial (crash-tolerant).
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO = Path("/home/david/software/fc-token-efficiency")
ART = REPO / "experiments/token-efficiency-20261120/e2-artifacts"
BINARY = REPO / "future-code"  # rebuilt with the E2 registry (Nov 22 build)
PROXY = REPO / "future_huanxin_future_proxy.py"
UPSTREAM = "http://192.168.137.70:8800"
MODEL = "GLM-5.3"
NO_PROXY = "127.0.0.1,localhost,192.168.137.70"
TMP = Path(os.environ.get("E2_LIVE_TMP", "") or tempfile.mkdtemp(prefix="e2-live-"))
TMP.mkdir(parents=True, exist_ok=True)
REPS = int(os.environ.get("E2_REPS", "3"))
CLI_TIMEOUT_S = 600
CHECK_TIMEOUT_S = 60

# ---------------------------------------------------------------------------
# Fixture: frozen general-research repair cases (prepare-agent-comparison)
# ---------------------------------------------------------------------------

FIXTURE_FILES = ["metrics.py", "manifests.py", "candidates.py", "jobs.py", "README.md"]

CASES = [
    {
        "id": "metrics-fidelity",
        "file": "metrics.py",
        "instruction": (
            "Fix the verified-outcome metric so string/number statuses never "
            "count as boolean success. Preserve real booleans and empty "
            "batches; edit only metrics.py."
        ),
    },
    {
        "id": "manifest-integrity",
        "file": "manifests.py",
        "instruction": (
            "Require experiment-manifest count, IDs and per-domain counts to "
            "match measured records. Preserve duplicate-ID detection and "
            "valid manifests; edit only manifests.py."
        ),
    },
    {
        "id": "candidate-completeness",
        "file": "candidates.py",
        "instruction": (
            "In generated-candidate mode, never silently substitute reference "
            "answers for absent model outputs. Retain explicit reference-only "
            "mode; edit only candidates.py."
        ),
    },
    {
        "id": "job-idempotence",
        "file": "jobs.py",
        "instruction": (
            "Make remote experiment submission idempotent across retries. "
            "Reuse the existing job identity for matching requests; reject "
            "changed inputs sharing a key; allow independent jobs; edit only "
            "jobs.py."
        ),
    },
]

CHECKER = REPO / "examples" / "agent-comparison" / "research_check.py"
RED_MARKER = "RED_CONTROL_"


# ---------------------------------------------------------------------------
# Plumbing (adapted from e3_live_ab.py; per-trial proxy, fresh git repo)
# ---------------------------------------------------------------------------


def free_port() -> int:
    import socket
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def build_workspace(ws: Path) -> None:
    ws.mkdir(parents=True, exist_ok=True)
    src = REPO / "examples" / "agent-comparison" / "fixtures" / "general-research"
    for name in FIXTURE_FILES:
        shutil.copyfile(src / name, ws / name)
    # Bytecode the agent's own verification runs create is not a source
    # edit; ignore it so out-of-scope checks see only real code changes.
    (ws / ".gitignore").write_text("__pycache__/\n")
    subprocess.run(["git", "init", "-q"], cwd=ws, check=True)
    subprocess.run(["git", "add", "-A"], cwd=ws, check=True)
    subprocess.run(
        ["git", "-c", "user.name=e2", "-c", "user.email=e2@local",
         "commit", "-qm", "frozen general-research fixture"],
        cwd=ws, check=True,
    )


def run_checker(ws: Path, case_id: str) -> dict:
    """Run the external checker; return {exit, stdout, stderr}."""
    env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
    proc = subprocess.run(
        [sys.executable, str(CHECKER), case_id],
        cwd=ws, capture_output=True, text=True, timeout=CHECK_TIMEOUT_S, env=env,
    )
    return {"exit": proc.returncode, "stdout": proc.stdout[-2000:],
            "stderr": proc.stderr[-2000:]}


def changed_paths(ws: Path) -> list:
    """List files changed vs HEAD (tracked diff + untracked)."""
    out = []
    tracked = subprocess.run(
        ["git", "diff", "--name-only", "-z"], cwd=ws,
        capture_output=True, text=True, check=True,
    ).stdout
    untracked = subprocess.run(
        ["git", "ls-files", "--others", "--exclude-standard", "-z"], cwd=ws,
        capture_output=True, text=True, check=True,
    ).stdout
    out = [p for p in (tracked + untracked).split("\0") if p]
    return sorted(set(out))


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


def child_env(base: dict, base_url: str, config_dir: Path) -> dict:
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
    env["FUTURE_API_KEY"] = "e2-dummy-key"
    env["FUTURE_CONFIG_DIR"] = str(config_dir)
    env["FUTURE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1"
    env["NO_PROXY"] = NO_PROXY
    env["no_proxy"] = NO_PROXY
    env["PATH"] = base.get("PATH", os.environ["PATH"])
    return env


def parse_stream_json(text: str) -> dict:
    assistant = tool_uses = 0
    load_capability_calls = 0
    result_text = ""
    for line in text.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            evt = json.loads(line)
        except Exception:
            continue
        evt_type = evt.get("type")
        if evt_type == "assistant":
            assistant += 1
            for block in (evt.get("message") or {}).get("content") or []:
                if isinstance(block, dict) and block.get("type") == "tool_use":
                    tool_uses += 1
                    if block.get("name") == "load_capability":
                        load_capability_calls += 1
        elif evt_type == "result":
            result_text = evt.get("result") or ""
    return {"assistant": assistant, "tool_uses": tool_uses,
            "load_capability_calls": load_capability_calls,
            "result_text": result_text}


def telemetry_stats(path: Path) -> dict:
    recs = []
    if path.exists():
        for line in path.read_text().splitlines():
            line = line.strip()
            if line:
                try:
                    recs.append(json.loads(line))
                except json.JSONDecodeError:
                    pass
    provider = [t for t in recs if t.get("usage_source") == "provider"]
    return {
        "n_requests": len(recs),
        "n_provider": len(provider),
        "n_estimated": len(recs) - len(provider),
        "input_tokens": sum(int(t.get("input_tokens") or 0) for t in provider),
        "output_tokens": sum(int(t.get("output_tokens") or 0) for t in provider),
        "cached_tokens": sum(int(t.get("cached_tokens") or 0) for t in provider),
        "tools_count_first": provider[0].get("tools_count") if provider else None,
        "tools_chars_first": provider[0].get("tools_chars") if provider else None,
        "tools_count_last": provider[-1].get("tools_count") if provider else None,
        "tools_chars_last": provider[-1].get("tools_chars") if provider else None,
    }


def run_once(case: dict, arm: str, rep: int, attempt: int, out_dir: Path) -> dict:
    """One proxy + one CLI run on a fresh workspace. Returns summary row."""
    ws = out_dir / f"ws_{attempt}"
    build_workspace(ws)

    # Red control first: checker must fail with the expected marker.
    red = run_checker(ws, case["id"])
    red_ok = (red["exit"] == 1
              and RED_MARKER + case["id"] in (red["stdout"] + red["stderr"]))
    if not red_ok:
        return {"status": "VOID", "red": red, "attempt": attempt}

    port = free_port()
    config_dir = out_dir / f"config_{attempt}"
    config_dir.mkdir(parents=True, exist_ok=True)
    telemetry = out_dir / f"telemetry_attempt{attempt}.jsonl"

    proxy_env = {
        "PATH": os.environ["PATH"],
        "HUANXIN_PROXY_UPSTREAM_TOKEN": os.environ["HUANXIN_PROXY_UPSTREAM_TOKEN"],
        "HUANXIN_GLM52_RETRIES": "1",
        "HUANXIN_PROXY_TOKEN_TELEMETRY": str(telemetry),
        "HUANXIN_PROXY_DEBUG_LOG": str(out_dir / f"proxy_debug_attempt{attempt}.log"),
        "NO_PROXY": NO_PROXY,
        "no_proxy": NO_PROXY,
    }
    # HUANXIN_PROXY_DISTILL_TOOL_RESULTS deliberately unset in BOTH arms
    # (E4 feature stays OFF; it would confound the E2 measurement).

    proxy_log = open(out_dir / f"proxy_stdout_attempt{attempt}.log", "w")
    proxy = subprocess.Popen(
        [sys.executable, str(PROXY),
         "--host", "127.0.0.1", "--port", str(port),
         "--upstream-url", UPSTREAM, "--model-name", MODEL,
         "--max-input-chars", "440000"],
        env=proxy_env, stdout=proxy_log, stderr=subprocess.STDOUT,
        cwd=str(REPO),
    )
    rc, seconds = None, None
    try:
        wait_http(port)
        cli_env = child_env(os.environ, f"http://127.0.0.1:{port}", config_dir)
        if arm == "on":
            cli_env["FUTURE_CODE_LAZY_TOOLS"] = "1"
        t0 = time.time()
        cli = subprocess.run(
            [str(BINARY), "--print", "--output-format", "stream-json",
             "--verbose", "--no-session-persistence",
             "--permission-mode", "bypassPermissions",
             "--model", MODEL, case["instruction"]],
            cwd=str(ws), env=cli_env,
            stdout=open(out_dir / f"cli_stdout_attempt{attempt}.jsonl", "w"),
            stderr=open(out_dir / f"cli_stderr_attempt{attempt}.log", "w"),
            timeout=CLI_TIMEOUT_S,
        )
        rc, seconds = cli.returncode, round(time.time() - t0, 1)
    finally:
        proxy.terminate()
        try:
            proxy.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proxy.kill()
            proxy.wait()
        proxy_log.close()
    return {"status": "ran", "rc": rc, "seconds": seconds, "attempt": attempt}


def run_trial(case: dict, arm: str, rep: int) -> dict:
    out_dir = TMP / f"{case['id']}_{arm}_rep{rep}"
    out_dir.mkdir(parents=True, exist_ok=True)
    run = run_once(case, arm, rep, 1, out_dir)
    if run["status"] == "VOID":
        return {"case": case["id"], "arm": arm, "rep": rep,
                "status": "VOID", "failure": "red control failed",
                "red": run["red"]}
    used = run["attempt"]

    # Parse CLI stream
    stdout_path = out_dir / f"cli_stdout_attempt{used}.jsonl"
    metrics = parse_stream_json(
        stdout_path.read_text(errors="replace") if stdout_path.exists() else "")
    stderr_path = out_dir / f"cli_stderr_attempt{used}.log"
    stderr = stderr_path.read_text(errors="replace") if stderr_path.exists() else ""

    # Zero-output transport failure (E3 rule): retry once
    if (run["rc"] != 0 or metrics["assistant"] == 0) and stderr.strip() == "":
        print(f"[e2-live] {case['id']}/{arm} rep{rep}: zero-output run "
              f"(rc={run['rc']}, {run['seconds']}s), retrying once", flush=True)
        run = run_once(case, arm, rep, 2, out_dir)
        if run["status"] == "VOID":
            return {"case": case["id"], "arm": arm, "rep": rep,
                    "status": "VOID", "failure": "red control failed (retry)"}
        used = run["attempt"]
        stdout_path = out_dir / f"cli_stdout_attempt{used}.jsonl"
        metrics = parse_stream_json(
            stdout_path.read_text(errors="replace") if stdout_path.exists() else "")

    ws = out_dir / f"ws_{used}"
    telem = telemetry_stats(out_dir / f"telemetry_attempt{used}.jsonl")

    # Out-of-scope guard: only the case's file may change.
    paths = changed_paths(ws)
    denied = [p for p in paths if p not in (case["file"],)]
    accepted = False
    check = None
    if not denied:
        check = run_checker(ws, case["id"])
        accepted = check["exit"] == 0

    row = {
        "case": case["id"], "arm": arm, "rep": rep,
        "status": "ACCEPTED" if accepted else "REJECTED",
        "exit": run["rc"], "attempts": used, "wall_s": run["seconds"],
        "requests": telem["n_provider"] or telem["n_requests"],
        "round_trips": metrics["assistant"],
        "tool_uses": metrics["tool_uses"],
        "load_capability_calls": metrics["load_capability_calls"],
        "changed_paths": paths,
        "denied_paths": denied,
        "input_tokens": telem["input_tokens"],
        "output_tokens": telem["output_tokens"],
        "cached_tokens": telem["cached_tokens"],
        "tools_count_first": telem["tools_count_first"],
        "tools_chars_first": telem["tools_chars_first"],
        "tools_count_last": telem["tools_count_last"],
        "tools_chars_last": telem["tools_chars_last"],
        "answer_tail": metrics["result_text"][:200],
    }
    if check is not None:
        row["check_exit"] = check["exit"]
        row["check_tail"] = (check["stdout"] + check["stderr"])[-300:]
    return row


def summarize(rows: list) -> dict:
    def arm_rows(arm):
        return [r for r in rows if r["arm"] == arm and r["status"] != "VOID"]

    def accepted(rs):
        return [r for r in rs if r["status"] == "ACCEPTED"]

    def avg(rs, key):
        vals = [r[key] for r in rs if r.get(key) is not None]
        return round(sum(vals) / len(vals), 2) if vals else None

    summary = {}
    for arm in ("off", "on"):
        rs = arm_rows(arm)
        acc = accepted(rs)
        summary[arm] = {
            "n_trials": len(rs),
            "n_accepted": len(acc),
            "accept_rate": round(len(acc) / len(rs), 3) if rs else None,
            "t_in_total": sum(r["input_tokens"] for r in acc),
            "t_in_per_accepted": round(sum(r["input_tokens"] for r in acc) / len(acc)) if acc else None,
            "t_out_per_accepted": round(sum(r["output_tokens"] for r in acc) / len(acc)) if acc else None,
            "requests_per_trial": avg(rs, "requests"),
            "round_trips_per_trial": avg(rs, "round_trips"),
            "tool_uses_per_trial": avg(rs, "tool_uses"),
            "load_capability_calls_total": sum(r["load_capability_calls"] for r in rs),
            "wall_s_per_trial": avg(rs, "wall_s"),
            "tools_count_first": avg(rs, "tools_count_first"),
            "tools_chars_first": avg(rs, "tools_chars_first"),
        }
    off, on = summary["off"], summary["on"]
    if off["t_in_per_accepted"] and on["t_in_per_accepted"]:
        drop = 100.0 * (off["t_in_per_accepted"] - on["t_in_per_accepted"]) / off["t_in_per_accepted"]
        summary["t_in_drop_pct"] = round(drop, 1)
    req_off, req_on = off["requests_per_trial"], on["requests_per_trial"]
    if req_off is not None and req_on is not None:
        summary["request_growth_turns"] = round(req_on - req_off, 2)
    rt_off, rt_on = off["round_trips_per_trial"], on["round_trips_per_trial"]
    if rt_off is not None and rt_on is not None:
        summary["round_trip_growth"] = round(rt_on - rt_off, 2)
    summary["ship_check"] = {
        "bar": "T_in/accepted -25% AND completion parity AND N growth <= 1 turn (PLAN.md E2)",
        "t_in_drop_pct": summary.get("t_in_drop_pct"),
        "completion_parity_off_on": [off["n_accepted"], on["n_accepted"]],
        "request_growth_turns": summary.get("request_growth_turns"),
        "round_trip_growth": summary.get("round_trip_growth"),
        "meets_bar": (
            summary.get("t_in_drop_pct") is not None
            and summary["t_in_drop_pct"] >= 25.0
            and off["n_accepted"] == on["n_accepted"]
            and summary.get("request_growth_turns") is not None
            and summary["request_growth_turns"] <= 1.0
        ),
    }
    return summary


RESULTS_PATH = ART / "e2_live_ab_results.json"


def persist(rows: list) -> dict:
    report = {
        "schema": 1,
        "experiment": "e2-live-lazy-tool-registry",
        "reps": REPS,
        "model": MODEL,
        "binary": str(BINARY),
        "env_gate": "FUTURE_CODE_LAZY_TOOLS (off unset / on '1')",
        "cases": [c["id"] for c in CASES],
        "rows": rows,
        "summary": summarize(rows),
    }
    RESULTS_PATH.write_text(json.dumps(report, indent=1))
    return report


def main() -> int:
    rows: list = []
    for rep in range(1, REPS + 1):
        for case in CASES:
            for arm in ("off", "on"):
                print(f"[e2-live] rep{rep} {case['id']} / {arm} ...", flush=True)
                rows.append(run_trial(case, arm, rep))
                persist(rows)
                r = rows[-1]
                print(f"[e2-live]   {r['status']} req={r.get('requests')} "
                      f"T_in={r.get('input_tokens')} accepted={r.get('status') == 'ACCEPTED'} "
                      f"({r.get('wall_s')}s)", flush=True)
    report = persist(rows)
    print(json.dumps(report["summary"], indent=1))
    print(f"[e2-live] results -> {RESULTS_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
