"""Failure-mode retrieval probe: does qrag surface the right knowledge for the
REAL failures in a sibling project's baseline eval?

The goal says: "look at the current evaluation result of quantum-gpt2,
quantum-gpt-27B-clean to build this rag." This script closes that loop: it reads
a baseline result JSON, reconstructs a query from each failed task's error
(stderr + entry point), retrieves with qrag, and reports whether the top-k docs
address the failure class. It does NOT run a model; it measures retrieval only.

Failure classes recognized (from the observed stderr):
  import    -> ImportError / cannot import name / No module named
               (expected doc kinds: migration | error)
  attribute -> AttributeError ... has no attribute 'X'
               (expected doc kinds: migration | error | api)
  type/syntax/assert/name/other -> expected doc kinds: pattern | concept | error

Usage:
  python3 scripts/probe_failures.py [RESULT_JSON] [--k 4]

Exit code 0 if the dominant class (import drift) is covered at the requested
top-k and overall hit-rate meets the threshold; 1 otherwise.
"""
from __future__ import annotations

import argparse
import collections
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from qrag.library import get_library  # noqa: E402

DEFAULT_RESULT = "/Users/daxu/software/quantum-gpt2/results/baseline_qwen25_14b_qhe139_hard.json"

CLASS_DOC_KINDS = {
    "import": {"migration", "error"},
    "attribute": {"migration", "error", "api"},
    "type": {"pattern", "concept", "error"},
    "syntax": {"pattern", "concept", "error"},
    "assert": {"pattern", "concept", "error"},
    "name": {"pattern", "concept", "error"},
    "other": {"pattern", "concept", "error"},
}

# For a legacy symbol the model tried to use, the modern replacement that MUST
# appear in the rendered context for the augmentation to actually help. This is
# checked against the *rendered* text the model would receive, not the raw docs.
LEGACY_FIX = {
    "execute": "backend.run",
    "Aer": "AerSimulator",
    "IBMQ": "qiskit_ibm_runtime",
    "bind_parameters": "assign_parameters",
    "Unroller": "transpile",
    "opflow": "quantum_info",
    "qiskit.providers.aer": "AerSimulator",
    "qiskit.extensions": "circuit.library",
    "qiskit.test": "QuantumCircuit",
    "qasm": "qasm2",
}


def offending_symbol(stderr: str) -> str | None:
    """Extract the legacy symbol a failure is about, if any."""
    m = re.search(r"cannot import name '([^']+)'", stderr)
    if m:
        return m.group(1)
    m = re.search(r"No module named '([^']+)'", stderr)
    if m:
        return m.group(1)
    m = re.search(r"object has no attribute '([^']+)'", stderr)
    if m:
        return m.group(1)
    return None


def expected_fix(symbol: str | None) -> str | None:
    if not symbol:
        return None
    if symbol in LEGACY_FIX:
        return LEGACY_FIX[symbol]
    # match by suffix for dotted module names like qiskit.providers.aer
    for k, v in LEGACY_FIX.items():
        if symbol == k or symbol.endswith("." + k):
            return v
    return None


def classify(stderr: str) -> str:
    if "ImportError" in stderr or "cannot import name" in stderr or "No module named" in stderr:
        return "import"
    if "AttributeError" in stderr:
        return "attribute"
    if "TypeError" in stderr:
        return "type"
    if "SyntaxError" in stderr:
        return "syntax"
    if "AssertionError" in stderr or "assert" in stderr.lower():
        return "assert"
    if "NameError" in stderr:
        return "name"
    return "other"


def build_query(task: dict) -> str:
    """A compact natural-language query from the failure signature."""
    stderr = task.get("stderr_tail", "")
    entry = task.get("entry_point", "")
    # Pull the first *meaningful* exception line (the "XError: ..." line).
    err_line = ""
    for line in reversed(stderr.strip().splitlines()):
        line = line.strip()
        if re.match(r"^[A-Za-z_][\w.]*(Error|Exception|Warning):", line):
            err_line = line
            break
    if not err_line:
        # Fall back to the last non-frame line.
        lines = [l.strip() for l in stderr.strip().splitlines() if l.strip()]
        err_line = lines[-1] if lines else ""
    return f"{err_line} {entry}".strip()


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("result_json", nargs="?", default=DEFAULT_RESULT)
    ap.add_argument("--k", type=int, default=4)
    args = ap.parse_args(argv)

    if not os.path.isfile(args.result_json):
        print(f"[probe] baseline not found: {args.result_json}", file=sys.stderr)
        return 2
    data = json.load(open(args.result_json))
    per_task = data["per_task"]
    fails = [t for t in per_task if not t.get("passed")]

    lib = get_library()
    by_class = collections.Counter()
    covered = collections.Counter()
    misses = []
    fix_eligible = 0        # failures whose legacy symbol we know the fix for
    fix_in_context = 0      # ...and the RENDERED context contains that fix
    fix_misses = []
    for t in fails:
        stderr = t.get("stderr_tail", "")
        cls = classify(stderr)
        by_class[cls] += 1
        q = build_query(t)
        hits = lib.search(q, k=args.k)
        kinds = [h.doc.kind for h in hits]
        ok = any(kd in CLASS_DOC_KINDS[cls] for kd in kinds)
        if ok:
            covered[cls] += 1
        else:
            misses.append((t["task_id"], cls, [h.doc.id for h in hits], q[:100]))

        # Stronger check: does the ACTUAL rendered context (what the model sees)
        # carry the correct modern replacement for this legacy symbol?
        fix = expected_fix(offending_symbol(stderr))
        if fix:
            fix_eligible += 1
            ctx = lib.context(q, k=args.k, max_chars=3000)
            if re.search(re.escape(fix), ctx):
                fix_in_context += 1
            else:
                fix_misses.append((t["task_id"], offending_symbol(stderr), fix))

    total = len(fails)
    total_cov = sum(covered.values())
    print(f"[probe] baseline={os.path.basename(args.result_json)} "
          f"fails={total}/{len(per_task)} k={args.k}")
    print(f"[probe] overall class-hit-rate = {total_cov}/{total} "
          f"= {total_cov/max(1,total):.3f}")
    for cls in sorted(by_class):
        print(f"    {cls:9s} {covered[cls]:3d}/{by_class[cls]:3d} "
              f"= {covered[cls]/max(1,by_class[cls]):.3f}")
    fix_rate = fix_in_context / max(1, fix_eligible)
    print(f"[probe] rendered-context modern-fix rate = "
          f"{fix_in_context}/{fix_eligible} = {fix_rate:.3f}")
    if fix_misses:
        print(f"[probe] {len(fix_misses)} fix misses (first 8):")
        for tid, sym, fix in fix_misses[:8]:
            print(f"    {tid}: tried '{sym}' but context lacked '{fix}'")
    if misses:
        print(f"[probe] {len(misses)} class misses (first 8):")
        for tid, cls, ids, q in misses[:8]:
            print(f"    {tid} [{cls}] -> {ids}  Q={q!r}")

    dom = by_class.most_common(1)[0][0] if by_class else None
    dom_rate = covered[dom] / max(1, by_class[dom]) if dom else 0.0
    overall = total_cov / max(1, total)
    # Acceptance: dominant class (legacy import drift) covered at top-k,
    # overall retrieval reaches the correct failure-class docs, AND the
    # rendered context carries the modern replacement for known legacy symbols.
    ok = dom_rate >= 0.95 and overall >= 0.90 and fix_rate >= 0.95
    print(f"[probe] dominant class={dom} rate={dom_rate:.3f} "
          f"fix_rate={fix_rate:.3f} -> {'PASS' if ok else 'FAIL'}")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
