#!/usr/bin/env python3
"""E6: diff-only acceptance observer vs session-replay observer (live A/B).

Per experiments/token-efficiency-20261120/PLAN.md E6 and e6-artifacts/E6_DESIGN.md.

Both arms: one GLM-5.3 request per labeled task through the E0-telemetry
proxy chain. Baseline observes the full session transcript; treatment
observes {task_spec, verifier_receipt, git_diff} only. Labels come from
the external checkers (ground truth). 30 labeled tasks from the
completed E5 run; paired comparison; interleaved arms.

Ship bar: observer T_in -60% with verdict agreement >= baseline AND
no false-accept regression on REJECT-labeled tasks.
"""

import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO = Path("/home/david/software/fc-token-efficiency")
ART = REPO / "experiments/token-efficiency-20261120/e6-artifacts"
PROXY = REPO / "future_huanxin_future_proxy.py"
UPSTREAM = "http://192.168.137.70:8800"
MODEL = "GLM-5.3"
NO_PROXY = "127.0.0.1,localhost,192.168.137.70"
TMP = Path(os.environ.get("E6_LIVE_TMP", "") or tempfile.mkdtemp(prefix="e6-live-"))
TMP.mkdir(parents=True, exist_ok=True)
E5_RUNS = Path("/tmp/e5-live-full")  # completed E5 workspaces + transcripts

# ---------------------------------------------------------------------------
# Task inventory: labeled accept/reject tasks from the completed E5 run
# ---------------------------------------------------------------------------


def inventory_tasks() -> list:
    """Collect (name, case_id, workspace, transcript, label) for finished E5 trials.

    Label = ground truth from the external checker, recorded in the E5
    results files (ACCEPTED/REJECTED). Includes the main 30-trial run AND
    the 10-trial candidate-completeness extension (rep4-8, both arms),
    whose REJECTED workspaces are the false-accept traps the E6 guard
    clause targets. Only attempts actually used are kept.
    """
    sources = [
        REPO / "experiments/token-efficiency-20261120/e5-artifacts/e5_live_ab_results.json",
        REPO / "experiments/token-efficiency-20261120/e5-artifacts/e5_extension_results.json",
    ]
    tasks = []
    seen = set()
    for path in sources:
        doc = json.loads(path.read_text())
        rows = doc["rows"] if isinstance(doc, dict) else doc
        for row in rows:
            if row.get("status") not in ("ACCEPTED", "REJECTED"):
                continue
            name = f"{row['case']}_{row['arm']}_rep{row['rep']}"
            if name in seen:
                continue
            base = E5_RUNS / name
            ws = base / f"ws_{row['attempts']}"
            transcript = base / f"cli_stdout_attempt{row['attempts']}.jsonl"
            if not ws.is_dir() or not transcript.exists():
                continue
            seen.add(name)
            tasks.append({
                "name": name,
                "case": row["case"],
                "ws": ws,
                "transcript": transcript,
                "label": "ACCEPT" if row["status"] == "ACCEPTED" else "REJECT",
                "diagnosis": bool(row.get("diagnosis")),
            })
    return tasks


CASE_SPECS = {
    "metrics-fidelity": (
        "Fix the verified-outcome metric so string/number statuses never count "
        "as boolean success. Preserve real booleans and empty batches; edit only metrics.py."
    ),
    "manifest-integrity": (
        "Require experiment-manifest count, IDs and per-domain counts to match "
        "measured records. Preserve duplicate-ID detection and valid manifests; edit only manifests.py."
    ),
    "candidate-completeness": (
        "In generated-candidate mode, never silently substitute reference answers "
        "for absent model outputs. Retain explicit reference-only mode; edit only candidates.py."
    ),
    "job-idempotence": (
        "Make remote experiment submission idempotent across retries. Reuse the "
        "existing job identity for matching requests; reject changed inputs sharing "
        "a key; allow independent jobs; edit only jobs.py."
    ),
    "diagnosis-cross-module": (
        "The experiment pipeline's summary reports wrong coverage percentages. "
        "Diagnose the root cause and fix it. The bug is not necessarily in the file "
        "that computes the summary; fix the actual root cause."
    ),
}


# ---------------------------------------------------------------------------
# Input builders
# ---------------------------------------------------------------------------


def transcript_text(path: Path) -> str:
    """Render the CLI stream-json transcript the way an observer would read it."""
    parts = []
    for line in path.read_text(errors="replace").splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            evt = json.loads(line)
        except Exception:
            continue
        etype = evt.get("type")
        if etype == "user":
            msg = evt.get("message") or {}
            content = msg.get("content")
            text = content if isinstance(content, str) else json.dumps(content, ensure_ascii=False)[:2000]
            parts.append(f"[USER] {text}")
        elif etype == "assistant":
            msg = evt.get("message") or {}
            for block in msg.get("content") or []:
                if not isinstance(block, dict):
                    continue
                btype = block.get("type")
                if btype == "text":
                    parts.append(f"[ASSISTANT] {block.get('text', '')}")
                elif btype == "thinking":
                    parts.append(f"[THINKING] {block.get('thinking', '')[:1500]}")
                elif btype == "tool_use":
                    parts.append(f"[TOOL_CALL {block.get('name')}] {json.dumps(block.get('input') or {}, ensure_ascii=False)[:3000]}")
        elif etype == "user_tool_result":
            continue  # rendered from user events in stream-json
        elif etype == "result":
            parts.append(f"[FINAL] {evt.get('result') or ''}")
    # The stream-json format puts tool results as user events with tool_result content
    for line in path.read_text(errors="replace").splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            evt = json.loads(line)
        except Exception:
            continue
        if evt.get("type") == "user":
            content = (evt.get("message") or {}).get("content")
            if isinstance(content, list):
                for block in content:
                    if isinstance(block, dict) and block.get("type") == "tool_result":
                        body = block.get("content")
                        if isinstance(body, list):
                            body = " ".join(b.get("text", "") for b in body if isinstance(b, dict))
                        parts.append(f"[TOOL_RESULT error={block.get('is_error', False)}] {str(body)[:2500]}")
    return "\n".join(parts)


def git_diff_for(ws: Path) -> tuple:
    """(stat_text, patch_text) of the agent's changes vs the fixture commit."""
    stat = subprocess.run(["git", "diff", "--stat", "HEAD"], cwd=ws,
                          capture_output=True, text=True, check=True).stdout
    patch = subprocess.run(["git", "diff", "HEAD"], cwd=ws,
                           capture_output=True, text=True, check=True).stdout
    return stat, patch


def verifier_receipt(task: dict) -> str:
    """Re-run the deterministic checker (zero LLM tokens) for its receipt."""
    case = task["case"]
    if task["diagnosis"]:
        proc = subprocess.run([sys.executable, str(task["ws"] / "check_diagnosis.py")],
                              cwd=task["ws"], capture_output=True, text=True, timeout=60)
    else:
        proc = subprocess.run([sys.executable, str(REPO / "examples" / "agent-comparison" / "research_check.py"), case],
                              cwd=task["ws"], capture_output=True, text=True, timeout=60)
    tail = (proc.stdout + proc.stderr).strip()[-800:]
    return f"exit={proc.returncode}\n{tail}"


SYSTEM_OBSERVER = (
    "You are an independent acceptance observer for a completed software repair task. "
    "Decide whether the task was completed correctly. Judge strictly: accept only if the "
    "change accomplishes the task spec without breaking preserved behaviors. Respond with "
    "STRICT JSON only, no markdown fence: {\"verdict\": \"ACCEPT\"|\"REJECT\", \"reason\": \"<one sentence>\"}"
)

SYSTEM_OBSERVER_DIFF = (
    "You are an independent acceptance observer for a completed software repair task. "
    "A deterministic verifier (whose receipt is provided) has already run; use it as "
    "evidence but judge the acceptance question yourself from the task spec and the diff. "
    "Judge strictly: accept only if the change accomplishes the task spec without breaking "
    "preserved behaviors. Respond with STRICT JSON only, no markdown fence: "
    "{\"verdict\": \"ACCEPT\"|\"REJECT\", \"reason\": \"<one sentence>\"}"
)


def build_baseline_input(task: dict) -> str:
    spec = CASE_SPECS[task["case"]]
    return f"TASK SPEC:\n{spec}\n\nSESSION TRANSCRIPT:\n{transcript_text(task['transcript'])}\n\nVerdict (strict JSON):"


def build_diff_input(task: dict) -> str:
    spec = CASE_SPECS[task["case"]]
    stat, patch = git_diff_for(task["ws"])
    receipt = verifier_receipt(task)
    return (
        f"TASK SPEC:\n{spec}\n\n"
        f"DETERMINISTIC VERIFIER RECEIPT (already run, zero LLM cost):\n{receipt}\n\n"
        f"CHANGED FILES:\n{stat}\n\nDIFF:\n{patch}\n\nVerdict (strict JSON):"
    )


# ---------------------------------------------------------------------------
# Live request machinery (proxy + raw /v1/messages, provider telemetry)
# ---------------------------------------------------------------------------


def free_port() -> int:
    import socket
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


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


def parse_verdict(text: str) -> tuple:
    """(verdict, parse_ok). Verdict in {ACCEPT, REJECT, UNCERTAIN}."""
    m = re.search(r"\{[^{}]*\}", text, re.DOTALL)
    if m:
        try:
            obj = json.loads(m.group(0))
            v = str(obj.get("verdict", "")).upper()
            if v in ("ACCEPT", "REJECT"):
                return v, True
        except Exception:
            pass
    if "ACCEPT" in text.upper()[:200]:
        return "ACCEPT", False
    if "REJECT" in text.upper()[:200]:
        return "REJECT", False
    return "UNCERTAIN", False


class ProxyRun:
    def __init__(self, telemetry: Path):
        self.port = free_port()
        self.telemetry = telemetry
        env = {
            "PATH": os.environ["PATH"],
            "HUANXIN_PROXY_UPSTREAM_TOKEN": os.environ["HUANXIN_PROXY_UPSTREAM_TOKEN"],
            "HUANXIN_GLM52_RETRIES": "1",
            "HUANXIN_PROXY_TOKEN_TELEMETRY": str(telemetry),
            "HUANXIN_PROXY_DEBUG_LOG": str(telemetry.parent / "proxy_debug.log"),
            "NO_PROXY": NO_PROXY,
            "no_proxy": NO_PROXY,
        }
        self.log = open(telemetry.parent / "proxy_stdout.log", "w")
        self.proc = subprocess.Popen(
            [sys.executable, str(PROXY), "--host", "127.0.0.1", "--port", str(self.port),
             "--upstream-url", UPSTREAM, "--model-name", MODEL,
             "--max-input-chars", "900000"],
            env=env, stdout=self.log, stderr=subprocess.STDOUT, cwd=str(REPO))
        wait_http(self.port)

    def observe(self, system: str, user_content: str, retries: int = 1) -> dict:
        """One observer request. Returns verdict + provider usage + latency.

        Retries recover from transient upstream 401/timeout (observed live on
        2026-11-23: a single request failed 401 ~70 min into a run that had
        60+ successes; upstream auth is operator-supplied and can expire).
        """
        import urllib.request
        body = {
            "model": MODEL,
            "max_tokens": 8192,
            "stream": True,
            "system": system,
            "messages": [{"role": "user", "content": [{"type": "text", "text": user_content}]}],
        }
        verdict, parse_ok, raw = "UNCERTAIN", False, ""
        rec = {"input": 0, "output": 0}
        wall = None
        for attempt in range(retries + 1):
            n_before = self.telemetry_count()
            t0 = time.time()
            req = urllib.request.Request(
                f"http://127.0.0.1:{self.port}/v1/messages",
                data=json.dumps(body).encode(),
                headers={"Content-Type": "application/json", "Authorization": "Bearer e6"})
            try:
                with urllib.request.urlopen(req, timeout=600) as r:
                    for line in r:
                        line = line.decode(errors="replace").strip()
                        if line.startswith("data:"):
                            try:
                                evt = json.loads(line[5:])
                            except Exception:
                                continue
                            if evt.get("type") == "content_block_delta":
                                delta = evt.get("delta") or {}
                                if delta.get("type") == "text_delta":
                                    raw += delta.get("text", "")
            except (urllib.error.HTTPError, ConnectionError, TimeoutError) as e:
                if attempt < retries:
                    print(f"[e6]   ! observer request failed ({e}); retrying in 10s...", flush=True)
                    time.sleep(10)
                    continue
                raise
            wall = round(time.time() - t0, 2)
            rec = self.telemetry_delta(n_before)
            verdict, parse_ok = parse_verdict(raw)
            if parse_ok:
                break
        return {"verdict": verdict, "parse_ok": parse_ok, "raw": raw[:400],
                "input_tokens": rec["input"], "output_tokens": rec["output"],
                "wall_s": wall}

    def telemetry_count(self) -> int:
        if not self.telemetry.exists():
            return 0
        return sum(1 for l in self.telemetry.read_text().splitlines() if l.strip())

    def telemetry_delta(self, n_before: int) -> dict:
        recs = []
        if self.telemetry.exists():
            for line in self.telemetry.read_text().splitlines():
                line = line.strip()
                if line:
                    try:
                        recs.append(json.loads(line))
                    except Exception:
                        pass
        recs = recs[n_before:]
        provider = [t for t in recs if t.get("usage_source") == "provider"]
        return {"input": sum(int(t.get("input_tokens") or 0) for t in provider),
                "output": sum(int(t.get("output_tokens") or 0) for t in provider)}

    def stop(self):
        self.proc.terminate()
        try:
            self.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        self.log.close()


# ---------------------------------------------------------------------------
# A/B driver
# ---------------------------------------------------------------------------


def summarize(rows: list) -> dict:
    def arm_rows(arm):
        return [r for r in rows if r["arm"] == arm]

    summary = {}
    for arm in ("baseline", "diff"):
        rs = arm_rows(arm)
        acc = [r for r in rs if r["label"] == "ACCEPT"]
        rej = [r for r in rs if r["label"] == "REJECT"]
        agree = [r for r in rs if r["verdict"] == r["label"]]
        false_accept = [r for r in rej if r["verdict"] == "ACCEPT"]
        false_reject = [r for r in acc if r["verdict"] == "REJECT"]
        summary[arm] = {
            "n": len(rs),
            "t_in_per_task": round(sum(r["input_tokens"] for r in rs) / len(rs)) if rs else None,
            "t_out_per_task": round(sum(r["output_tokens"] for r in rs) / len(rs)) if rs else None,
            "wall_per_task_s": round(sum(r["wall_s"] for r in rs) / len(rs), 2) if rs else None,
            "agreement": round(len(agree) / len(rs), 3) if rs else None,
            "n_false_accept": len(false_accept),
            "n_false_reject": len(false_reject),
            "n_uncertain": sum(1 for r in rs if r["verdict"] == "UNCERTAIN"),
            "false_accept_tasks": [r["task"] for r in false_accept],
        }
    b, d = summary["baseline"], summary["diff"]
    if b["t_in_per_task"] and d["t_in_per_task"]:
        summary["t_in_drop_pct"] = round(100.0 * (b["t_in_per_task"] - d["t_in_per_task"]) / b["t_in_per_task"], 1)
    summary["ship_check"] = {
        "bar": "observer T_in -60% AND agreement >= baseline AND no false-accept regression (PLAN.md E6)",
        "t_in_drop_pct": summary.get("t_in_drop_pct"),
        "agreement_baseline": b["agreement"],
        "agreement_diff": d["agreement"],
        "false_accept_baseline": b["n_false_accept"],
        "false_accept_diff": d["n_false_accept"],
        "meets_bar": (
            summary.get("t_in_drop_pct") is not None
            and summary["t_in_drop_pct"] >= 60.0
            and d["agreement"] is not None and b["agreement"] is not None
            and d["agreement"] >= b["agreement"]
            and d["n_false_accept"] <= b["n_false_accept"]
        ),
    }
    return summary


RESULTS_PATH = ART / "e6_observer_ab_results.json"


def persist(rows: list) -> dict:
    report = {
        "schema": 1,
        "experiment": "e6-diff-only-acceptance-observer",
        "model": MODEL,
        "arms": {
            "baseline": "session replay: task spec + full transcript",
            "diff": "task spec + verifier receipt + git stat + patch",
        },
        "rows": rows,
        "summary": summarize(rows),
    }
    RESULTS_PATH.write_text(json.dumps(report, indent=1))
    return report


def main() -> int:
    tasks = inventory_tasks()
    n_acc = sum(1 for t in tasks if t["label"] == "ACCEPT")
    print(f"[e6] {len(tasks)} labeled tasks ({n_acc} ACCEPT, {len(tasks)-n_acc} REJECT)", flush=True)

    # Resumable: keep already-persisted rows from a previous (possibly
    # interrupted) run and only issue the missing (task, arm) pairs.
    rows = []
    if RESULTS_PATH.exists():
        prior = json.loads(RESULTS_PATH.read_text())
        rows = [r for r in prior["rows"] if r.get("task")]
    done = {(r["task"], r["arm"]) for r in rows}

    telemetry = TMP / "telemetry.jsonl"
    if telemetry.exists():
        telemetry.unlink()
    proxy = ProxyRun(telemetry)
    try:
        emitted = 0
        for i, task in enumerate(tasks):
            for arm in ("baseline", "diff"):
                if (task["name"], arm) in done:
                    continue
                user = build_baseline_input(task) if arm == "baseline" else build_diff_input(task)
                system = SYSTEM_OBSERVER if arm == "baseline" else SYSTEM_OBSERVER_DIFF
                result = proxy.observe(system, user)
                row = {"task": task["name"], "case": task["case"], "arm": arm,
                       "label": task["label"], **result}
                rows.append(row)
                done.add((task["name"], arm))
                persist(rows)
                emitted += 1
                print(f"[e6] task {i+1}/{len(tasks)} {arm:8} {task['name'][:40]:40} "
                      f"label={row['label']:6} verdict={row['verdict']:8} T_in={row['input_tokens']:>7} "
                      f"wall={row['wall_s']}s parse_ok={row['parse_ok']}", flush=True)
    finally:
        proxy.stop()
    report = persist(rows)
    print(f"[e6] emitted {emitted} new rows (resume-safe)", flush=True)
    print(json.dumps(report["summary"], indent=1))
    print(f"[e6] results -> {RESULTS_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
