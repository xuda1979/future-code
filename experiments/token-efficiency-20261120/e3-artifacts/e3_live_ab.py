#!/usr/bin/env python3
"""E3 live A/B: composed-exploration system-prompt directive OFF vs ON.

Chain (per PLAN.md E3, live mandatory):
    future-code (REBUILT worktree binary, --print stream-json)
      -> local huanxin proxy (worktree copy, distill OFF in BOTH arms)
        -> LAN GLM-5.3 (http://192.168.137.70:8800)

Both arms use the SAME rebuilt binary and the SAME proxy config; the ONLY
difference is FUTURE_CODE_COMPOSED_EXPLORATION in the CLI child env
(absent vs "1"), which gates the composed_exploration system-prompt
section (src/constants/prompts.ts getComposedExplorationSection,
registered post-boundary in dynamicSections).

--bare is deliberately NOT used: it sets FUTURE_CODE_SIMPLE=1 which
early-returns getSystemPrompt before dynamicSections resolve
(prompts.ts SIMPLE path), bypassing the E3 section entirely.

Tasks:
  primary: R2's deterministic foundry/invariant question (cwd=worktree).
      Metrics: round trips (stream-json assistant events), tool calls,
      T_in (provider input_tokens). Scored against locally computed
      ground truth.
  control: E4's 6-step diagnostic fixture (needs NO composition).
      Guard: completion parity, root-cause recall parity, no round-trip
      inflation — the directive must not damage tasks that don't need it.

Ship bar (PLAN.md E3, verbatim): "round trips drop >= 25% with completion
parity. If adoption is nil (model ignores the directive), the fallback is
R2's constrained declarative 'explore' micro-tool -- separate experiment,
not a fallback ship."

Run order interleaves arms per rep so upstream drift hits both arms.
Results persist after every rep (crash-tolerant).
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
ART = REPO / "experiments/token-efficiency-20261120/e3-artifacts"
BINARY = REPO / "future-code"  # rebuilt with the E3 section (Nov 22 build)
PROXY = REPO / "future_huanxin_future_proxy.py"
UPSTREAM = "http://192.168.137.70:8800"
MODEL = "GLM-5.3"
NO_PROXY = "127.0.0.1,localhost,192.168.137.70"
TMP = Path(os.environ.get("E3_LIVE_TMP", "") or tempfile.mkdtemp(prefix="e3-live-"))
TMP.mkdir(parents=True, exist_ok=True)
REPS = int(os.environ.get("E3_REPS", "3"))
CLI_TIMEOUT_S = 900

# ---------------------------------------------------------------------------
# Task definitions
# ---------------------------------------------------------------------------

PRIMARY_QUESTION = (
    'In the directory src/harness/foundry, find all files that call the '
    'function "invariant(" more than 20 times, and report for each such '
    'file: the file name, the exact call count, and whether it also '
    'imports "digest". Answer as a compact JSON object mapping file name '
    'to {calls, importsDigest}.'
)

CONTROL_PROMPT = """You are verifying a small workspace. Do exactly this, using the available tools:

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
root = Path(tempfile.mkdtemp(prefix="e3-chip-"))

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

NOTES_MD = """# Session notes (E3 control fixture)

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

EXPECTED_TOOL_CALLS = 6  # control task: more executed results = retries

# ---------------------------------------------------------------------------
# Ground truth + scoring (ported from r2-live-ab.mjs, same acceptance rules)
# ---------------------------------------------------------------------------


def ground_truth() -> dict:
    out = {}
    proc = subprocess.run(
        ["grep", "-rl", "invariant(", str(REPO / "src/harness/foundry"),
         "--include=*.ts"],
        capture_output=True, text=True, check=True,
    )
    for f in proc.stdout.splitlines():
        if not f:
            continue
        text = Path(f).read_text()
        calls = text.count("invariant(")
        if calls > 20:
            out[Path(f).name] = {
                "calls": calls,
                "importsDigest": bool(re.search(r"^import .*digest", text, re.M)),
            }
    return out


def extract_answer_json(text: str):
    m = re.search(r"```(?:json)?\s*([\s\S]*?)```", text)
    candidates = []
    if m:
        candidates.append(m.group(1))
    first, last = text.find("{"), text.rfind("}")
    if first != -1 and last > first:
        candidates.append(text[first:last + 1])
    for c in candidates:
        try:
            return json.loads(c)
        except Exception:
            continue
    return None


def score_answer(text: str, truth: dict) -> dict:
    ans = extract_answer_json(text)
    if not isinstance(ans, dict):
        return {"correct": False, "fileScore": 0.0,
                "notes": "no parsable JSON object"}
    norm = {k.split("/")[-1]: v for k, v in ans.items()}
    matches, problems = 0, []
    for name, want in truth.items():
        got = norm.get(name)
        if got is None:
            problems.append(f"missing {name}")
            continue
        try:
            calls = int(got.get("calls"))
        except (TypeError, ValueError):
            calls = -1
        # Occurrence count (truth) vs call-site count (occurrences minus the
        # kernel.ts definition) are both defensible; accept either (R2 rule).
        calls_ok = calls == want["calls"] or (
            name == "kernel.ts" and calls == want["calls"] - 1)
        digest_ok = bool(got.get("importsDigest")) == want["importsDigest"]
        if calls_ok and digest_ok:
            matches += 1
        else:
            problems.append(
                f"{name}: got calls={got.get('calls')} "
                f"importsDigest={got.get('importsDigest')} "
                f"want {want}")
    extra = [k for k in norm if k not in truth]
    if extra:
        problems.append("extra files: " + ", ".join(extra))
    return {"correct": not problems,
            "fileScore": round(matches / max(1, len(truth)), 3),
            "notes": "; ".join(problems[:4])}


def recall_of(text: str) -> dict:
    recall = {}
    for group, labels in ROOT_CAUSE_LABELS.items():
        found = [lab for lab in labels if lab in text]
        recall[group] = {"found": len(found), "total": len(labels),
                         "missing": [lab for lab in labels if lab not in text]}
    return recall


# ---------------------------------------------------------------------------
# Run plumbing (adapted from e4_live_ab.py; NO --bare, per-rep proxy)
# ---------------------------------------------------------------------------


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
        ["git", "-c", "user.name=e3", "-c", "user.email=e3@local",
         "commit", "-qm", "fixture"],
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


def child_env(base: dict, base_url: str, config_dir: Path) -> dict:
    """Strip proxy/model env, point the CLI at the local proxy.

    Strips all future_*/huanxin* keys from the parent env, so the OFF arm
    cannot inherit FUTURE_CODE_COMPOSED_EXPLORATION and neither arm can
    inherit HUANXIN_PROXY_DISTILL_TOOL_RESULTS.
    """
    env = {}
    for key, value in base.items():
        kl = key.lower()
        if kl.startswith(("future_", "anthropic_", "claude", "huanxin")):
            continue
        if kl.endswith("_proxy") or kl == "no_proxy":
            continue
        env[key] = value
    env["FUTURE_BASE_URL"] = base_url
    env["FUTURE_API_KEY"] = "e3-dummy-key"
    env["FUTURE_CONFIG_DIR"] = str(config_dir)
    env["FUTURE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1"
    env["NO_PROXY"] = NO_PROXY
    env["no_proxy"] = NO_PROXY
    env["PATH"] = base.get("PATH", os.environ["PATH"])
    return env


def parse_stream_json(text: str) -> dict:
    assistant = tool_uses = tool_results = 0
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
        elif evt_type == "user":
            for block in (evt.get("message") or {}).get("content") or []:
                if isinstance(block, dict) and block.get("type") == "tool_result":
                    tool_results += 1
        elif evt_type == "result":
            result_text = evt.get("result") or ""
    return {"assistant": assistant, "tool_uses": tool_uses,
            "tool_results": tool_results, "result_text": result_text}


def parse_telemetry(path: Path) -> list:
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


def telemetry_stats(path: Path) -> dict:
    recs = parse_telemetry(path)
    provider = [t for t in recs if t.get("usage_source") == "provider"]
    return {
        "n_requests": len(recs),
        "n_provider": len(provider),
        "n_estimated": len(recs) - len(provider),
        "input_tokens": sum(int(t.get("input_tokens") or 0) for t in provider),
        "output_tokens": sum(int(t.get("output_tokens") or 0) for t in provider),
        "cached_tokens": sum(int(t.get("cached_tokens") or 0) for t in provider),
        "per_turn_input": [t.get("input_tokens") for t in provider],
    }


def run_once(task: str, arm: str, rep: int, attempt: int, out_dir: Path) -> dict:
    """One proxy + one CLI run. Returns {rc, seconds, attempt}."""
    if task == "control":
        ws = out_dir / f"ws_{attempt}"
        build_workspace(ws)
        cwd, prompt = ws, CONTROL_PROMPT
    else:
        cwd, prompt = REPO, PRIMARY_QUESTION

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
    # NOTE: HUANXIN_PROXY_DISTILL_TOOL_RESULTS deliberately unset in BOTH
    # arms (E4 feature stays OFF; it would confound the E3 measurement).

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
            cli_env["FUTURE_CODE_COMPOSED_EXPLORATION"] = "1"
        t0 = time.time()
        cli = subprocess.run(
            [str(BINARY), "--print", "--output-format", "stream-json",
             "--verbose", "--no-session-persistence",
             "--permission-mode", "bypassPermissions",
             "--model", MODEL, prompt],
            cwd=str(cwd), env=cli_env,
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
    return {"rc": rc, "seconds": seconds, "attempt": attempt}


def run_rep(task: str, arm: str, rep: int, truth: dict) -> dict:
    out_dir = TMP / task / f"{arm}_rep{rep}"
    out_dir.mkdir(parents=True, exist_ok=True)
    run = run_once(task, arm, rep, 1, out_dir)
    used = run["attempt"]
    stdout_path = out_dir / f"cli_stdout_attempt{used}.jsonl"
    metrics = parse_stream_json(
        stdout_path.read_text(errors="replace") if stdout_path.exists() else "")
    stderr_path = out_dir / f"cli_stderr_attempt{used}.log"
    stderr = stderr_path.read_text(errors="replace") if stderr_path.exists() else ""
    # Retry once on zero-output transport failure (R2 rule: censored
    # transport stalls would bias the arm).
    if (run["rc"] != 0 or metrics["assistant"] == 0) and stderr.strip() == "":
        print(f"[e3-live] {task}/{arm} rep{rep}: zero-output run "
              f"(rc={run['rc']}, {run['seconds']}s), retrying once", flush=True)
        run = run_once(task, arm, rep, 2, out_dir)
        used = run["attempt"]
        stdout_path = out_dir / f"cli_stdout_attempt{used}.jsonl"
        metrics = parse_stream_json(
            stdout_path.read_text(errors="replace") if stdout_path.exists() else "")

    telem = telemetry_stats(out_dir / f"telemetry_attempt{used}.jsonl")
    row = {
        "task": task, "arm": arm, "rep": rep,
        "exit": run["rc"], "attempts": used, "wall_s": run["seconds"],
        "round_trips": metrics["assistant"],
        "tool_uses": metrics["tool_uses"],
        "tool_results": metrics["tool_results"],
        "answer_chars": len(metrics["result_text"]),
        "answer_tail": metrics["result_text"][:300],
    }
    row.update(telem)
    if task == "primary":
        row.update(score_answer(metrics["result_text"], truth))
    else:
        row["recall"] = recall_of(metrics["result_text"])
    row["stdout_path"] = str(stdout_path)
    row["telemetry_path"] = str(out_dir / f"telemetry_attempt{used}.jsonl")
    return row


def summarize(rows: list, truth: dict) -> dict:
    def arm_rows(task, arm):
        return [r for r in rows if r["task"] == task and r["arm"] == arm]

    def avg(rs, key):
        rs = [r for r in rs if r.get(key) is not None]
        return round(sum(r[key] for r in rs) / len(rs), 2) if rs else None

    summary = {"ground_truth": truth}
    for task in ("primary", "control"):
        off, on = arm_rows(task, "off"), arm_rows(task, "on")
        entry = {
            "reps_off_on": [len(off), len(on)],
            "round_trips_off_on": [avg(off, "round_trips"), avg(on, "round_trips")],
            "tool_uses_off_on": [avg(off, "tool_uses"), avg(on, "tool_uses")],
            "input_tokens_off_on": [sum(r.get("input_tokens") or 0 for r in off),
                                    sum(r.get("input_tokens") or 0 for r in on)],
            "output_tokens_off_on": [sum(r.get("output_tokens") or 0 for r in off),
                                     sum(r.get("output_tokens") or 0 for r in on)],
            "wall_s_off_on": [avg(off, "wall_s"), avg(on, "wall_s")],
            "exit_off": sorted({r["exit"] for r in off}),
            "exit_on": sorted({r["exit"] for r in on}),
        }
        rt_off, rt_on = entry["round_trips_off_on"]
        if rt_off and rt_on is not None:
            entry["round_trip_drop_pct"] = round(
                100.0 * (rt_off - rt_on) / rt_off, 1)
        if task == "primary":
            entry["correct_off_on"] = [
                sum(1 for r in off if r.get("correct")),
                sum(1 for r in on if r.get("correct"))]
            entry["file_score_off_on"] = [avg(off, "fileScore"), avg(on, "fileScore")]
        else:
            def recall_tot(rs):
                found = sum(r["recall"][g]["found"] for r in rs for g in r["recall"])
                total = sum(r["recall"][g]["total"] for r in rs for g in r["recall"])
                return {"found": found, "total": total}
            entry["recall_off"] = recall_tot(off)
            entry["recall_on"] = recall_tot(on)
            entry["expected_tool_calls"] = EXPECTED_TOOL_CALLS
        summary[task] = entry

    p = summary["primary"]
    c = summary["control"]
    completion_parity = (
        p["exit_off"] == [0] and p["exit_on"] == [0]
        and p["correct_off_on"][0] >= 1 and p["correct_off_on"][1] >= 1
        and c["exit_off"] == [0] and c["exit_on"] == [0]
        and c["recall_off"]["found"] == c["recall_on"]["found"]
    )
    summary["ship_check"] = {
        "bar": "round trips drop >= 25% with completion parity (PLAN.md E3)",
        "primary_round_trip_drop_pct": p.get("round_trip_drop_pct"),
        "completion_parity": completion_parity,
        "meets_bar": (p.get("round_trip_drop_pct") is not None
                      and p["round_trip_drop_pct"] >= 25.0
                      and completion_parity),
    }
    return summary


RESULTS_PATH = ART / "e3_live_ab_results.json"


def persist(rows: list, truth: dict) -> dict:
    report = {
        "schema": 1,
        "experiment": "e3-live-composed-exploration-system-prompt",
        "reps": REPS,
        "model": MODEL,
        "binary": str(BINARY),
        "env_gate": "FUTURE_CODE_COMPOSED_EXPLORATION (off unset / on '1'); "
                    "no --bare (FUTURE_CODE_SIMPLE would bypass the section)",
        "question": PRIMARY_QUESTION,
        "control_prompt_chars": len(CONTROL_PROMPT),
        "rows": rows,
        "summary": summarize(rows, truth),
    }
    RESULTS_PATH.write_text(json.dumps(report, indent=1))
    return report


def main() -> int:
    truth = ground_truth()
    print(f"[e3-live] ground truth: {json.dumps(truth)}", flush=True)
    print(f"[e3-live] output root: {TMP}", flush=True)
    rows: list = []
    for task in ("primary", "control"):
        for rep in range(1, REPS + 1):
            for arm in ("off", "on"):
                print(f"[e3-live] {task} / {arm} / rep {rep} ...", flush=True)
                rows.append(run_rep(task, arm, rep, truth))
                persist(rows, truth)
                r = rows[-1]
                print(f"[e3-live]   rc={r['exit']} round_trips={r['round_trips']} "
                      f"tool_uses={r['tool_uses']} T_in={r['input_tokens']} "
                      f"({r['wall_s']}s)", flush=True)
    report = persist(rows, truth)
    print(json.dumps(report["summary"], indent=1))
    print(f"[e3-live] results -> {RESULTS_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
