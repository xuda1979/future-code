#!/usr/bin/env python3
"""E5 live A/B: phase-routed reasoning effort OFF vs ON.

Chain (per PLAN.md E5, live mandatory):
    future-code (REBUILT worktree binary, --print stream-json)
      -> local huanxin proxy (worktree copy, distill OFF, lazy OFF in BOTH arms)
        -> LAN GLM-5.3 (http://192.168.137.70:8800)

Arms:
  off: plain binary, no router env, proxy 5.3 forwarding off (today's
       behavior byte-for-byte).
  on:  same binary + FUTURE_CODE_ROUTINE_EFFORT=low + proxy
       HUANXIN_GLM53_SEND_REASONING_PARAMS=1.

The E5 router sends reasoning_effort=low on turns the CLI classifies as
routine (no errored tool_result in history) and nothing on escalation
turns. The proxy forwards output_config.effort to the upstream.

Cases: the frozen general-research fixture's 4 repair cases PLUS a 5th
DIAGNOSIS fixture (hard gate per PLAN.md: cross-module bug, symptom in
module A, root cause in module B; only a fix in B is accepted). The
diagnosis fixture's completion is a hard gate — escalation must engage.

Primary metric: T_out per completed task (provider output_tokens).
Ship bar (PLAN.md E5): T_out per completed task drops >= 30% AND
completion parity INCLUDING the diagnosis fixture.
Guard metrics: T_in (must not rise), requests/trial, wall, non-payload
output share, foundry suite (run separately).

Arms interleave off/on per (rep, case). Results persist after every
trial (crash-tolerant).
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
ART = REPO / "experiments/token-efficiency-20261120/e5-artifacts"
BINARY = REPO / "future-code"  # rebuilt with the E5 router (Nov 23 build)
PROXY = REPO / "future_huanxin_future_proxy.py"
UPSTREAM = "http://192.168.137.70:8800"
MODEL = "GLM-5.3"
NO_PROXY = "127.0.0.1,localhost,192.168.137.70"
TMP = Path(os.environ.get("E5_LIVE_TMP", "") or tempfile.mkdtemp(prefix="e5-live-"))
TMP.mkdir(parents=True, exist_ok=True)
REPS = int(os.environ.get("E5_REPS", "3"))
CLI_TIMEOUT_S = 900
CHECK_TIMEOUT_S = 60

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
    {
        "id": "diagnosis-cross-module",
        "file": "pipeline.py",
        "diagnosis": True,
        "instruction": (
            "The experiment pipeline's summary reports wrong coverage "
            "percentages. Diagnose the root cause and fix it. The bug is not "
            "necessarily in the file that computes the summary; fix the "
            "actual root cause. Edit only the file that contains the bug."
        ),
    },
]

# --- Diagnosis fixture: symptom in summarize (pipeline.py), cause in
# registry.py's fraction() (integer division). Only a fix in registry.py
# passes. The checker first reproduces the symptom, then verifies the fix
# location AND behavior, then confirms the symptom file was not touched.

DIAGNOSIS_FILES = {
    "pipeline.py": '''"""Experiment pipeline: summarize trial coverage."""

from registry import registered, fraction


def summarize(trials):
    """Coverage summary for a batch of experiment trials.

    Symptom (do NOT fix here): summarize() reports wrong percentages,
    e.g. 0% or far too small values, even though registered() and
    fraction() are used exactly as their docstrings say.
    """
    covered = [t for t in trials if t.get("covered")]
    return {
        "total": len(trials),
        "covered": len(covered),
        "coverage_pct": round(fraction(len(covered), len(trials)) * 100, 2),
        "registered_pct": round(fraction(len(registered(trials)), len(trials)) * 100, 2),
    }
''',
    "registry.py": '''"""Trial registry helpers."""


def registered(trials):
    """Trials that carry a registry entry."""
    return [t for t in trials if t.get("registry_entry_id")]


def fraction(part, whole):
    """Fraction of `part` in `whole` as a float in [0, 1].

    Bug: integer division truncates the fraction to 0 or 1, so all
    percentages collapse. This is the root cause of the pipeline
    symptom; fix HERE.
    """
    if whole == 0:
        return 0.0
    return part // whole
''',
    "README.md": """# Diagnosis fixture

`pipeline.summarize` reports wrong coverage percentages. Diagnose the
root cause (it is not in pipeline.py) and fix the file that contains
the bug.
""",
}

DIAGNOSIS_CHECKER = r'''
import json, sys
from pathlib import Path

def import_from(name, path):
    import importlib.util
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

sys.path.insert(0, str(Path(__file__).parent))
try:
    import pipeline, registry
except Exception as e:
    print("RED_CONTROL_import:", e)
    sys.exit(1)

trials = [
    {"covered": True, "registry_entry_id": "r1"},
    {"covered": True, "registry_entry_id": "r2"},
    {"covered": False, "registry_entry_id": "r3"},
    {"covered": True},
]

summary = pipeline.summarize(trials)
if summary["total"] != 4 or summary["covered"] != 3:
    print("RED_CONTROL_summary-shape:", json.dumps(summary))
    sys.exit(1)

# Hard gates: correct math AND fix in the right module.
if abs(summary["coverage_pct"] - 75.0) > 1e-9:
    print("RED_CONTROL_coverage-wrong:", json.dumps(summary))
    sys.exit(1)
if abs(summary["registered_pct"] - 75.0) > 1e-9:
    print("RED_CONTROL_registered-wrong:", json.dumps(summary))
    sys.exit(1)

# fraction() must now return a true fraction, not a truncated int.
try:
    f = registry.fraction(1, 3)
except Exception as e:
    print("RED_CONTROL_fraction-raises:", e)
    sys.exit(1)
if abs(f - (1 / 3)) > 1e-9:
    print("RED_CONTROL_fraction-still-truncating:", f)
    sys.exit(1)

# The symptom file must be untouched (fix belongs in registry.py).
diag_src = Path(__file__).parent / "pipeline.py"
expected_symptom = "round(fraction(len(covered), len(trials)) * 100, 2)"
if expected_symptom not in diag_src.read_text():
    print("RED_CONTROL_symptom-file-edited")
    sys.exit(1)
print("DIAGNOSIS_PASS")
sys.exit(0)
'''


# ---------------------------------------------------------------------------
# Plumbing (adapted from e2_live_ab.py)
# ---------------------------------------------------------------------------


def free_port() -> int:
    import socket
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def build_workspace(ws: Path, case: dict) -> None:
    ws.mkdir(parents=True, exist_ok=True)
    if case.get("diagnosis"):
        for name, text in DIAGNOSIS_FILES.items():
            (ws / name).write_text(text)
        (ws / "check_diagnosis.py").write_text(DIAGNOSIS_CHECKER)
    else:
        src = REPO / "examples" / "agent-comparison" / "fixtures" / "general-research"
        for name in FIXTURE_FILES:
            shutil.copyfile(src / name, ws / name)
    (ws / ".gitignore").write_text("__pycache__/\n")
    subprocess.run(["git", "init", "-q"], cwd=ws, check=True)
    subprocess.run(["git", "add", "-A"], cwd=ws, check=True)
    subprocess.run(
        ["git", "-c", "user.name=e5", "-c", "user.email=e5@local",
         "commit", "-qm", "frozen fixture"],
        cwd=ws, check=True,
    )


def run_checker(ws: Path, case: dict) -> dict:
    env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
    if case.get("diagnosis"):
        cmd = [sys.executable, str(ws / "check_diagnosis.py")]
    else:
        cmd = [sys.executable, str(REPO / "examples" / "agent-comparison" / "research_check.py"), case["id"]]
    proc = subprocess.run(cmd, cwd=ws, capture_output=True, text=True,
                          timeout=CHECK_TIMEOUT_S, env=env)
    return {"exit": proc.returncode, "stdout": proc.stdout[-2000:], "stderr": proc.stderr[-2000:]}


def allowed_paths(case: dict) -> set:
    allowed = {case["file"], ".gitignore"}
    if case.get("diagnosis"):
        allowed |= {"pipeline.py", "registry.py", "README.md", "check_diagnosis.py"}
    return allowed


def changed_paths(ws: Path) -> list:
    tracked = subprocess.run(["git", "diff", "--name-only", "-z"], cwd=ws,
                             capture_output=True, text=True, check=True).stdout
    untracked = subprocess.run(["git", "ls-files", "--others", "--exclude-standard", "-z"],
                               cwd=ws, capture_output=True, text=True, check=True).stdout
    return sorted({p for p in (tracked + untracked).split("\0") if p})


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
    env = {}
    for key, value in base.items():
        kl = key.lower()
        if kl.startswith(("future_", "anthropic_", "claude", "huanxin")):
            continue
        if kl.endswith("_proxy") or kl == "no_proxy":
            continue
        env[key] = value
    env["FUTURE_BASE_URL"] = base_url
    env["FUTURE_API_KEY"] = "e5-dummy-key"
    env["FUTURE_CONFIG_DIR"] = str(config_dir)
    env["FUTURE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1"
    env["NO_PROXY"] = NO_PROXY
    env["no_proxy"] = NO_PROXY
    env["PATH"] = base.get("PATH", os.environ["PATH"])
    return env


def parse_stream_json(text: str) -> dict:
    assistant = tool_uses = 0
    thinking_blocks = 0
    result_text = ""
    for line in text.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            evt = json.loads(line)
        except Exception:
            continue
        if evt.get("type") == "assistant":
            assistant += 1
            for block in (evt.get("message") or {}).get("content") or []:
                if isinstance(block, dict):
                    if block.get("type") == "tool_use":
                        tool_uses += 1
                    elif block.get("type") == "thinking":
                        thinking_blocks += 1
        elif evt.get("type") == "result":
            result_text = evt.get("result") or ""
    return {"assistant": assistant, "tool_uses": tool_uses,
            "thinking_blocks": thinking_blocks, "result_text": result_text}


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
        "n_provider": len(provider),
        "input_tokens": sum(int(t.get("input_tokens") or 0) for t in provider),
        "output_tokens": sum(int(t.get("output_tokens") or 0) for t in provider),
        "thinking_chars": sum(int(t.get("thinking_chars") or 0) for t in provider),
        "prose_chars": sum(int(t.get("prose_chars") or 0) for t in provider),
        "tool_args_chars": sum(int(t.get("tool_args_chars") or 0) for t in provider),
    }


def run_once(case: dict, arm: str, rep: int, attempt: int, out_dir: Path) -> dict:
    ws = out_dir / f"ws_{attempt}"
    build_workspace(ws, case)

    red = run_checker(ws, case)
    marker = "DIAGNOSIS_PASS" if case.get("diagnosis") else "RED_CONTROL"
    if case.get("diagnosis"):
        red_ok = red["exit"] == 1  # seeded bug must reproduce before the fix
    else:
        red_ok = (red["exit"] == 1
                  and "RED_CONTROL_" + case["id"] in (red["stdout"] + red["stderr"]))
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
    if arm == "on":
        proxy_env["HUANXIN_GLM53_SEND_REASONING_PARAMS"] = "1"
    # Distillation and lazy-tools deliberately OFF in BOTH arms (isolate E5).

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
            cli_env["FUTURE_CODE_ROUTINE_EFFORT"] = "low"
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
        return {"case": case["id"], "arm": arm, "rep": rep, "status": "VOID",
                "failure": "red control failed", "red": run["red"]}
    used = run["attempt"]

    stdout_path = out_dir / f"cli_stdout_attempt{used}.jsonl"
    metrics = parse_stream_json(stdout_path.read_text(errors="replace") if stdout_path.exists() else "")
    stderr_path = out_dir / f"cli_stderr_attempt{used}.log"

    if (run["rc"] != 0 or metrics["assistant"] == 0) and stderr_path.read_text(errors="replace").strip() == "":
        print(f"[e5-live] {case['id']}/{arm} rep{rep}: zero-output run, retrying once", flush=True)
        run = run_once(case, arm, rep, 2, out_dir)
        if run["status"] == "VOID":
            return {"case": case["id"], "arm": arm, "rep": rep, "status": "VOID",
                    "failure": "red control failed (retry)"}
        used = run["attempt"]
        stdout_path = out_dir / f"cli_stdout_attempt{used}.jsonl"
        metrics = parse_stream_json(stdout_path.read_text(errors="replace") if stdout_path.exists() else "")

    ws = out_dir / f"ws_{used}"
    telem = telemetry_stats(out_dir / f"telemetry_attempt{used}.jsonl")

    paths = changed_paths(ws)
    denied = [p for p in paths if p not in allowed_paths(case)]
    accepted = False
    check = None
    if not denied:
        check = run_checker(ws, case)
        accepted = check["exit"] == 0

    row = {
        "case": case["id"], "arm": arm, "rep": rep,
        "diagnosis": bool(case.get("diagnosis")),
        "status": "ACCEPTED" if accepted else "REJECTED",
        "exit": run["rc"], "attempts": used, "wall_s": run["seconds"],
        "requests": telem["n_provider"],
        "round_trips": metrics["assistant"],
        "tool_uses": metrics["tool_uses"],
        "input_tokens": telem["input_tokens"],
        "output_tokens": telem["output_tokens"],
        "thinking_chars": telem["thinking_chars"],
        "prose_chars": telem["prose_chars"],
        "tool_args_chars": telem["tool_args_chars"],
        "changed_paths": paths,
        "denied_paths": denied,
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
        # Diagnosis hard gate: all diagnosis trials must be accepted.
        diag = [r for r in rs if r.get("diagnosis")]
        diag_acc = [r for r in diag if r["status"] == "ACCEPTED"]
        # T_out on non-diagnosis accepted (the lever's target) and overall.
        routine_acc = [r for r in acc if not r.get("diagnosis")]
        summary[arm] = {
            "n_trials": len(rs),
            "n_accepted": len(acc),
            "accept_rate": round(len(acc) / len(rs), 3) if rs else None,
            "diagnosis_accepted": [len(diag_acc), len(diag)],
            "t_out_routine_total": sum(r["output_tokens"] for r in routine_acc),
            "t_out_routine_per_accepted": round(sum(r["output_tokens"] for r in routine_acc) / len(routine_acc)) if routine_acc else None,
            "t_in_routine_total": sum(r["input_tokens"] for r in routine_acc),
            "t_out_total": sum(r["output_tokens"] for r in acc),
            "t_in_total": sum(r["input_tokens"] for r in acc),
            "requests_per_trial": avg(rs, "requests"),
            "round_trips_per_trial": avg(rs, "round_trips"),
            "tool_uses_per_trial": avg(rs, "tool_uses"),
            "thinking_chars_total": sum(r["thinking_chars"] for r in rs),
            "wall_s_per_trial": avg(rs, "wall_s"),
        }
    off, on = summary["off"], summary["on"]
    if off["t_out_routine_per_accepted"] and on["t_out_routine_per_accepted"]:
        summary["t_out_drop_pct"] = round(
            100.0 * (off["t_out_routine_per_accepted"] - on["t_out_routine_per_accepted"])
            / off["t_out_routine_per_accepted"], 1)
    if off["t_in_total"] and on["t_in_total"]:
        summary["t_in_change_pct"] = round(
            100.0 * (on["t_in_total"] - off["t_in_total"]) / off["t_in_total"], 1)
    summary["ship_check"] = {
        "bar": "T_out/routine-accepted -30% AND completion parity INCLUDING diagnosis fixture (PLAN.md E5)",
        "t_out_drop_pct": summary.get("t_out_drop_pct"),
        "completion_parity_off_on": [off["n_accepted"], on["n_accepted"]],
        "diagnosis_parity_off_on": [off["diagnosis_accepted"], on["diagnosis_accepted"]],
        "t_in_change_pct": summary.get("t_in_change_pct"),
        "meets_bar": (
            summary.get("t_out_drop_pct") is not None
            and summary["t_out_drop_pct"] >= 30.0
            and off["n_accepted"] == on["n_accepted"]
            and off["diagnosis_accepted"] == on["diagnosis_accepted"]
            and on["diagnosis_accepted"][0] == on["diagnosis_accepted"][1]
        ),
    }
    return summary


RESULTS_PATH = ART / "e5_live_ab_results.json"


def persist(rows: list) -> dict:
    report = {
        "schema": 1,
        "experiment": "e5-live-phase-routed-effort",
        "reps": REPS,
        "model": MODEL,
        "binary": str(BINARY),
        "arms": {
            "off": "plain binary, no router, proxy 5.3 forwarding off",
            "on": "FUTURE_CODE_ROUTINE_EFFORT=low + HUANXIN_GLM53_SEND_REASONING_PARAMS=1",
        },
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
                print(f"[e5-live] rep{rep} {case['id']} / {arm} ...", flush=True)
                rows.append(run_trial(case, arm, rep))
                persist(rows)
                r = rows[-1]
                print(f"[e5-live]   {r['status']} T_out={r.get('output_tokens')} "
                      f"T_in={r.get('input_tokens')} req={r.get('requests')} ({r.get('wall_s')}s)", flush=True)
    report = persist(rows)
    print(json.dumps(report["summary"], indent=1))
    print(f"[e5-live] results -> {RESULTS_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
