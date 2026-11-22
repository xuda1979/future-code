#!/usr/bin/env python3
"""E4 corpus capture: real pass/fail tool outputs in the BashTool envelope format.

Each fixture records the exact content a tool_result would carry:
  - stdout with stderr merged at fd level (BashTool merged-fd behavior)
  - on non-zero exit, "Exit code N" appended as a final line (BashTool.tsx ~700)
  - exit 0 => no marker (pass detection is the absence of the marker)

Fail fixtures get root_cause substrings labeled by inspection of the real
captured output (labels are filled in a second pass, see e4_label_check.py).
Run from anywhere; all paths absolute (shell cwd resets between calls).
"""
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path("/home/david/software/fc-token-efficiency")
ART = REPO / "experiments/token-efficiency-20261120/e4-artifacts"
TMP = Path(tempfile.mkdtemp(prefix="e4-corpus-"))
BUN = "/home/david/.bun/bin/bun"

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

BUN_FAIL_TEST = '''import { expect, test } from "bun:test";

function add(a: number, b: number): number {
  return a + b;
}

test("add handles positive numbers", () => {
  expect(add(1, 1)).toBe(3);
});

test("add handles zero", () => {
  expect(add(0, 0)).toBe(0);
});

test("add handles negative numbers", () => {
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


def run_shell(command, cwd):
    """Run via shell with merged stderr->stdout, like the BashTool merged fd."""
    p = subprocess.run(command, cwd=str(cwd), shell=True,
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                       text=True, timeout=240,
                       env=dict(os.environ, PATH=os.environ["PATH"]))
    out = p.stdout
    if p.returncode != 0:
        if out and not out.endswith("\n"):
            out += "\n"
        out += f"Exit code {p.returncode}"
    return out, p.returncode


def sha256_of(text):
    return hashlib.sha256(text.encode()).hexdigest()


def main():
    ART.mkdir(parents=True, exist_ok=True)
    fixtures = []

    def add_fixture(fid, category, command, cwd, is_fail, extra=None):
        content, rc = run_shell(command, cwd)
        fx = {"id": fid, "category": category, "tool_name": "Bash", "command": command,
              "cwd": str(cwd), "exit_code": rc, "is_fail": is_fail, "content": content,
              "root_cause": [], "chars": len(content)}
        if extra:
            fx.update(extra)
        fixtures.append(fx)
        print(f"[captured] {fid}: rc={rc} chars={len(content)}", flush=True)
        return fx

    # --- check: bun test pass (real repo test) ---
    add_fixture("bun_test_pass", "check",
                f"{BUN} test tests/api/model-config.test.ts", REPO, False)

    # --- check: pytest pass (real repo regression file, direct run) ---
    add_fixture("pytest_repo_pass", "check",
                "python3 tests/correctness/test_token_telemetry.py", REPO, False)

    # --- check: bun test fail (1 of 3 tests fails) ---
    fail_dir = TMP / "bunfail"
    fail_dir.mkdir()
    (fail_dir / "bun_fail.test.ts").write_text(BUN_FAIL_TEST)
    add_fixture("bun_test_fail", "check", f"{BUN} test bun_fail.test.ts", fail_dir, True)

    # --- check: pytest fail (2 of 3 tests fail, real tracebacks) ---
    pyfail_dir = TMP / "pyfail"
    pyfail_dir.mkdir()
    (pyfail_dir / "test_bad.py").write_text(PYTEST_FAIL)
    add_fixture("pytest_fail", "check", "python3 -m pytest test_bad.py", pyfail_dir, True)

    # --- check: chip-verification run_plan pass / fail ---
    chip_dir = TMP / "chip"
    chip_dir.mkdir()
    (chip_dir / "chip_check.py").write_text(CHIP_DRIVER)
    add_fixture("chip_pass", "check", "python3 chip_check.py pass", chip_dir, False)
    add_fixture("chip_fail", "check", "python3 chip_check.py fail", chip_dir, True)

    # --- read: same file read twice (dedup pair) ---
    # The Read tool returns line-numbered content (cat -n style), not a shell
    # command result; synthesize the envelope directly from the file.
    read_path = REPO / "src/constants/toolLimits.ts"
    lines = read_path.read_text().splitlines()
    read_content = "\n".join(f"{i + 1:>6}\t{line}" for i, line in enumerate(lines))
    read_sha = sha256_of(read_content)
    read_meta = {"file_path": str(read_path), "span": f"1-{len(lines)}",
                 "sha256": read_sha, "synthetic_read": True}
    for rid in ("read_first", "read_second"):
        fixtures.append({"id": rid, "category": "read", "tool_name": "Read",
                         "command": f"Read {read_path}",
                         "cwd": str(REPO), "exit_code": 0, "is_fail": False,
                         "content": read_content, "root_cause": [],
                         "chars": len(read_content), **read_meta})
        print(f"[captured] {rid}: rc=0 chars={len(read_content)}", flush=True)

    # --- root-cause labels on fail fixtures (semantic, path-free; asserted) ---
    labels = {
        "bun_test_fail": ["error: expect(received).toBe(expected)",
                          "Expected: 3", "Received: 2", "bun_fail.test.ts:8:21"],
        "pytest_fail": ["AssertionError: add(1,1) must equal 3",
                        "test_bad.py:6: AssertionError",
                        "AssertionError: add(-1,-1) must equal -2",
                        "test_bad.py:14: AssertionError"],
        "chip_fail": ["design mismatch", "TOOL_EXIT"],
    }
    for fx in fixtures:
        if fx["id"] in labels:
            for lab in labels[fx["id"]]:
                assert lab in fx["content"], f"label {lab!r} missing from {fx['id']}"
            fx["root_cause"] = labels[fx["id"]]
    print("[labels] asserted all root-cause labels against captured output", flush=True)

    # --- requested: grep output the model asked for (must stay verbatim) ---
    add_fixture("grep_requested", "requested",
                'grep -n "estimate_tokens_from_chars" future_huanxin_future_proxy.py',
                REPO, False)

    # --- unknown: arbitrary command (must stay verbatim) ---
    add_fixture("unknown_cmd_pass", "unknown",
                "python3 -c \"print('build artifact listing ok')\"", REPO, False)

    corpus = {"schema": 1, "captured_at": __import__("time").strftime("%Y-%m-%d %H:%M:%S"),
              "tmp_root": str(TMP), "repo": str(REPO),
              "est_tokens_rule": "int(len/3.5)+1 (proxy estimate_tokens_from_chars)",
              "fixtures": fixtures}
    out_path = ART / "e4_corpus.json"
    out_path.write_text(json.dumps(corpus, indent=1))
    total = sum(f["chars"] for f in fixtures)
    print(f"\n[done] {len(fixtures)} fixtures, {total} chars total -> {out_path}")


if __name__ == "__main__":
    main()
