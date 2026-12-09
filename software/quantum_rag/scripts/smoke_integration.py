"""End-to-end smoke: integration augmentation + HTTP server, using a REAL
gpt2-style prompt built by the frozen grader.

This proves the M5 integration contract against the actual sibling eval prompt
construction (`grader.qhe139_runner.build_user_prompt`) without running a model:

  1. Build a held-out-style user prompt with the frozen runner.
  2. Augment it with qrag context (in-process).
  3. Assert the augmentation preserves the original prompt verbatim (eval-safe).
  4. Zoom: assert the augmented prompt does NOT contain benchmark answer text
     (solutions/tests) — cross-check the leak guard on the *rendered* context.
  5. Start the HTTP server on an ephemeral port, call /health and /context,
     assert parity with the in-process context.

Run: python3 scripts/smoke_integration.py
"""
import json
import os
import socket
import sys
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

GPT2 = "/Users/daxu/software/quantum-gpt2"

from qrag.integrations import augment_user_prompt, HttpContextClient  # noqa: E402
from qrag.library import get_library  # noqa: E402
from qrag.server import make_server  # noqa: E402
from qrag.guard import _norm, _shared_run, _strip_imports, load_benchmark_items  # noqa: E402

lib = get_library()
print(f"[smoke] library: {lib.stats()}")

# 1. Build a real held-out-style prompt with the frozen runner, if available.
user_prompt = None
row_ref = None
if os.path.isdir(GPT2):
    sys.path.insert(0, GPT2)
    try:
        from grader import qhe139_runner as R
        rows = R.load_rows("hard_instruction")
        row_ref = rows[3]  # qiskitHumanEval/3-ish, arbitrary held-out-style row
        user_prompt = R.build_user_prompt(row_ref, "hard_instruction")
        print(f"[smoke] built real gpt2 prompt: {row_ref['task_id']} ({len(user_prompt)} chars)")
    except Exception as e:  # noqa: BLE001
        print(f"[smoke] could not load gpt2 runner ({e}); using fallback prompt")

if user_prompt is None:
    user_prompt = ("Write a Python function that builds a 3-qubit GHZ state on a "
                   "QuantumCircuit and returns it. Use the modern Qiskit API.")

# 2. Augment in-process.
aug = augment_user_prompt(user_prompt, k=4, max_chars=3000, library=lib)
assert aug != user_prompt, "augmentation produced no context"
assert aug.endswith(user_prompt), "eval-safety violated: original prompt not preserved verbatim"
print(f"[smoke] augmented prompt: {len(aug)} chars (context {len(aug)-len(user_prompt)})")

# 3. Leak cross-check on the RENDERED context (not just the raw docs).
ctx_only = aug[: len(aug) - len(user_prompt)]
if os.path.isdir(GPT2):
    bench = [os.path.join(GPT2, "problems/qhe139/qiskit_humaneval_139_hard_instruction.jsonl")]
    items = load_benchmark_items(bench)
    nctx = _norm(_strip_imports(ctx_only))
    leaks = 0
    for it in items:
        for fld in (it.solution, it.test):
            nf = _norm(_strip_imports(fld))
            if len(nf) >= 60 and _shared_run(nctx, nf):
                leaks += 1
    assert leaks == 0, f"rendered context leaks {leaks} benchmark answer runs"
    print(f"[smoke] rendered-context leak check: 0 shared answer runs vs {len(items)} items")

# 4. HTTP server parity on an ephemeral port.
sock = socket.socket(); sock.bind(("127.0.0.1", 0)); port = sock.getsockname()[1]; sock.close()
srv = make_server("127.0.0.1", port, knowledge=None)
t = threading.Thread(target=srv.serve_forever, daemon=True); t.start()
time.sleep(0.3)
client = HttpContextClient(f"http://127.0.0.1:{port}")
health = client.health()
assert health["status"] == "ok" and health["docs"] == lib.stats()["docs"]
http_ctx = client.context(user_prompt, k=4, max_chars=3000)
assert http_ctx == lib.context(user_prompt, k=4, max_chars=3000), "HTTP/in-process context mismatch"
hits = client.search("replace execute with backend run", k=3)
assert hits and hits[0]["id"] == "migration.execute_removed"
srv.shutdown()
print(f"[smoke] HTTP server: health={health['status']} docs={health['docs']} parity=OK search=OK")

print("\n[smoke] RESULT: PASS — integration augmentation is eval-safe, leak-free, and HTTP parity holds")
