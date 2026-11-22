#!/usr/bin/env python3
"""E4 deterministic tool-result distiller — offline prototype (BLUEPRINT.md D).

Properties (by construction):
- Zero LLM, zero network: pure deterministic text transforms.
- Fail-safe: any parse doubt returns the ORIGINAL content verbatim.
  Information is never dropped when the distiller is unsure.
- Fail outputs are self-sufficient: failing evidence (root-cause lines,
  diagnostics, file:line frames) stays inline — no read_log handle needed.
- Only recognized check runners (bun test, pytest/unittest, chip-verification
  JSON report) and repeat Reads are touched. grep/find/cat and unknown
  commands pass through byte-identical.

Proxy-visible classification inputs: (tool_name, command, content).
Failure detection: BashTool appends a final "Exit code N" line on non-zero
exit (BashTool.tsx ~700); pass outputs carry no marker.
"""
from __future__ import annotations

import hashlib
import json
import re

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


def _split_marker(content: str):
    """Split a trailing 'Exit code N' marker line off the content."""
    lines = content.splitlines()
    if lines:
        m = EXIT_MARKER.match(lines[-1].strip())
        if m:
            return "\n".join(lines[:-1]), lines[-1]
    return content, None


def distill_bun(content: str) -> str:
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
    if marker is None:
        if "pass" not in counts or ran is None:
            return content  # unrecognized shape -> verbatim (fail-safe)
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
    return "\n".join(lines[start:]) + "\n" + marker


def distill_pytest(content: str) -> str:
    body, marker = _split_marker(content)
    lines = body.splitlines()
    if marker is None:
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
    return "\n".join(lines[min(section_idx):]) + "\n" + marker


def distill_unittest(content: str) -> str:
    """unittest-style runner output (python3 tests/.../test_x.py). Pass-only
    summarizer: a failing run falls back verbatim (fail-safe)."""
    body, marker = _split_marker(content)
    if marker is not None:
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


def distill_chip(content: str) -> str:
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
    if marker is None:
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
    out.append(marker)
    return "\n".join(out)


class DistillSession:
    """Session-scoped state for read-hash dedup.

    Models the proxy's per-request rendering: a repeat Read whose
    (file_path, span, content_sha256) matches a read still present verbatim
    in the active context collapses to a one-line pointer. Content changes
    (different sha) never dedup.
    """

    def __init__(self):
        self.reads: list = []  # [(key, content)] still active in context

    def process(self, fixture: dict) -> str:
        content = fixture["content"]
        if fixture.get("tool_name") == "Read" or fixture.get("category") == "read":
            file_path = fixture.get("file_path")
            if not file_path:
                return content
            span = fixture.get("span", "?")
            sha = hashlib.sha256(content.encode()).hexdigest()
            key = (file_path, span, sha)
            for k, _c in self.reads:
                if k == key:
                    return (f"[Unchanged sha256:{sha[:12]} — identical Read of "
                            f"{file_path}:{span} already in context above]")
            self.reads.append((key, content))
            return content
        cmd = fixture.get("command", "")
        if CMD_BUN.search(cmd):
            return distill_bun(content)
        if CMD_PYTEST.search(cmd):
            return distill_pytest(content)
        if CMD_CHIP.search(cmd):
            return distill_chip(content)
        if CMD_UNITTEST.search(cmd):
            return distill_unittest(content)
        return content
