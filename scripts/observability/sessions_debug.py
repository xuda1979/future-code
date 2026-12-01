"""debugpy-driven stress harness for src/terminal/sessions.py.

Exercises scenarios beyond the unit suite: rapid create/list/stop churn,
concurrent attach clients, stop races, and log rotation, while the module runs
under debugpy so exceptions carry full stack traces. Prints a JSON verdict.

Run:  PYTHONPATH=scripts/observability FUTURE_OBSERVABILITY=1 \
      python3 scripts/observability/sessions_debug.py
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SESSIONS = ROOT / "src" / "terminal" / "sessions.py"
LAUNCHER = ROOT / "future-code.sh"

failures: list[dict] = []


def note(name: str, detail: str) -> None:
    failures.append({"scenario": name, "detail": detail})
    print(f"FAIL [{name}] {detail}", file=sys.stderr)


def env_for(tmp: Path) -> dict:
    env = {**os.environ, "FUTURE_CODE_SESSION_DIR": str(tmp / "sessions"), "TERM": "xterm-256color"}
    for key in ("TMUX", "STY", "FUTURE_CODE_SESSION_CHILD", "FUTURE_CODE_PERSIST",
                "FUTURE_CODE_CONFIG_FILE", "FUTURE_CODE_BIN"):
        env.pop(key, None)
    return env


def run(env, *args, timeout=20, check=False):
    return subprocess.run(["bash", str(LAUNCHER), *args], env=env, text=True,
                          capture_output=True, timeout=timeout, check=check)


def status(env, sid):
    out = run(env, "--session-status", sid)
    return json.loads(out.stdout) if out.stdout.strip() else {"_stderr": out.stderr, "_rc": out.returncode}


def wait_state(env, sid, states, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        st = status(env, sid)
        if st.get("state") in states:
            return st
        time.sleep(0.03)
    return status(env, sid)


def scenario_churn(tmp):
    env = env_for(tmp)
    ids = [run(env, "--detach", "--", sys.executable, "-c", "import time;time.sleep(.2)").stdout.strip()
           for _ in range(8)]
    ids = [i for i in ids if i]
    for sid in ids:
        wait_state(env, sid, {"EXITED", "FAILED"})
    listed = set()
    for line in run(env, "--sessions").stdout.splitlines():
        if line.strip():
            listed.add(json.loads(line)["id"])
    missing = [i for i in ids if i not in listed]
    if missing:
        note("churn", f"--sessions omitted live-completed ids: {missing}")


def scenario_concurrent_attach(tmp):
    env = env_for(tmp)
    sid = run(env, "--detach", "--", sys.executable, "-c",
              "import time;print('READY',flush=True);time.sleep(4)").stdout.strip()
    if not sid:
        note("concurrent-attach", "no sid")
        return
    wait_state(env, sid, {"RUNNING"})
    # Non-tty attach must be rejected (not hang / not kill the session).
    r = run(env, "--attach", sid)
    if "requires an interactive terminal" not in r.stderr:
        note("concurrent-attach", f"non-tty attach did not reject: rc={r.returncode} err={r.stderr[:200]}")
    # Many simultaneous status reads should all succeed.
    results = []
    def reader():
        results.append(status(env, sid).get("state"))
    threads = [threading.Thread(target=reader) for _ in range(24)]
    for t in threads: t.start()
    for t in threads: t.join()
    if any(s not in {"RUNNING", "EXITED"} for s in results):
        note("concurrent-attach", f"concurrent status returned odd states: {set(results)}")


def scenario_stop_race(tmp):
    env = env_for(tmp)
    sid = run(env, "--detach", "--", sys.executable, "-c",
              "import time;time.sleep(30)").stdout.strip()
    wait_state(env, sid, {"RUNNING"})
    outcomes = []
    def stopper():
        outcomes.append(run(env, "--stop-session", sid))
    threads = [threading.Thread(target=stopper) for _ in range(6)]
    for t in threads: t.start()
    for t in threads: t.join()
    ok = [r for r in outcomes if r.returncode == 0]
    if len(ok) != 1:
        note("stop-race", f"expected exactly one successful stop, got {len(ok)} of {len(outcomes)}")
    final = wait_state(env, sid, {"STOPPED", "EXITED", "UNKNOWN"})
    if final.get("state") != "STOPPED":
        note("stop-race", f"final state after stop race: {final.get('state')}")


def scenario_log_rotation(tmp):
    env = env_for(tmp)
    code = "import sys;sys.stdout.write('x'*(9*1024*1024));sys.stdout.flush()"
    sid = run(env, "--detach", "--", sys.executable, "-c", code, timeout=40).stdout.strip()
    st = wait_state(env, sid, {"EXITED", "FAILED"}, timeout=40)
    if st.get("state") != "EXITED":
        note("log-rotation", f"large-output session did not exit cleanly: {st}")
        return
    log = run(env, "--session-log", sid, timeout=40).stdout
    if len(log) < 4 * 1024 * 1024:
        note("log-rotation", f"rotated log too small: {len(log)} bytes (previous may be unread)")


def scenario_symlink_escape(tmp):
    env = env_for(tmp)
    root = Path(env["FUTURE_CODE_SESSION_DIR"])
    root.mkdir(parents=True, mode=0o700, exist_ok=True)
    root.chmod(0o700)
    # A symlinked session dir must be rejected by session_path/status.
    target = tmp / "evil"
    target.mkdir()
    (target / "status.json").write_text(json.dumps({"state": "RUNNING", "exitCode": None}))
    link = root / ("a" * 16)
    link.symlink_to(target)
    r = run(env, "--session-status", "a" * 16)
    if "unknown session" not in r.stderr:
        note("symlink-escape", f"symlinked session dir not rejected: rc={r.returncode} err={r.stderr[:200]}")


SCENARIOS = [scenario_churn, scenario_concurrent_attach, scenario_stop_race,
             scenario_log_rotation, scenario_symlink_escape]


def main() -> int:
    debugpy_ok = False
    try:
        import debugpy
        # Attach debugpy to *this* process; child sessions are separate pythons
        # but we can still breakpoint-catch our harness. Connect lazily.
        debugpy.listen(("127.0.0.1", 5679))
        debugpy.wait_for_client() if os.environ.get("DEBUGPY_WAIT") == "1" else None
        debugpy_ok = True
        print("debugpy listening on 127.0.0.1:5679", file=sys.stderr)
    except Exception as error:
        print(f"debugpy unavailable: {error}", file=sys.stderr)

    for scenario in SCENARIOS:
        tmp = Path(tempfile.mkdtemp(prefix="fc-debug-"))
        try:
            scenario(tmp)
        except Exception:
            note(scenario.__name__, "raised:\n" + traceback.format_exc())
        finally:
            for path in (tmp / "sessions").glob("*") if (tmp / "sessions").exists() else []:
                subprocess.run(["tmux", "-L", f"future-code-{os.getuid()}-{path.name}", "kill-server"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
            shutil.rmtree(tmp, ignore_errors=True)

    verdict = {"debugpy": debugpy_ok, "failures": failures, "scenarios": [s.__name__ for s in SCENARIOS]}
    print(json.dumps(verdict, indent=2))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
