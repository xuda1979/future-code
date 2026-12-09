#!/usr/bin/env python3
"""Generate JSONL API-reference knowledge docs from the installed Qiskit.

Run in an environment that has qiskit installed:

    python3 scripts/gen_api_reference.py > knowledge/api/generated_api.jsonl

Each row becomes a ``kind: api`` doc: symbol, one-line summary, and signature.
This keeps the API surface accurate to the live SDK without hand-maintenance.
Docs are *reference* (what a symbol does / how to call it), never benchmark
answers.
"""
from __future__ import annotations

import inspect
import json
import sys

# (module_path, [attr names]) — curated to the benchmark-relevant surface.
TARGETS = [
    ("qiskit", ["QuantumCircuit", "QuantumRegister", "ClassicalRegister",
                "transpile", "qasm2", "qasm3"]),
    ("qiskit.circuit", ["Parameter", "ParameterVector"]),
    ("qiskit.circuit.library", ["QFT", "QFTGate", "UnitaryGate", "MCXGate",
                                "Initialize", "StatePreparation", "GroverOperator",
                                "PhaseEstimation", "Diagonal", "EfficientSU2"]),
    ("qiskit.quantum_info", ["Statevector", "Operator", "DensityMatrix",
                             "SparsePauliOp", "partial_trace", "entropy"]),
    ("qiskit.transpiler.preset_passmanagers", ["generate_preset_pass_manager"]),
    ("qiskit.primitives", ["StatevectorSampler", "StatevectorEstimator"]),
    ("qiskit_aer", ["AerSimulator"]),
]

# QuantumCircuit methods worth their own reference row.
QC_METHODS = ["h", "x", "cx", "ccx", "mcx", "rx", "ry", "rz", "p", "swap",
              "measure", "measure_all", "append", "decompose", "inverse",
              "to_gate", "to_instruction", "assign_parameters", "count_ops",
              "depth", "from_qasm_str", "draw"]


def _summarize(obj) -> str:
    doc = inspect.getdoc(obj) or ""
    for line in doc.splitlines():
        line = line.strip()
        if line and not line.startswith(":"):
            return line[:300]
    return ""


def _sig(obj) -> str:
    try:
        return str(inspect.signature(obj))
    except (ValueError, TypeError):
        return ""


def main() -> int:
    rows = []
    for modpath, names in TARGETS:
        try:
            mod = __import__(modpath, fromlist=["*"])
        except Exception as e:  # noqa: BLE001
            print(f"# skip {modpath}: {e}", file=sys.stderr)
            continue
        for name in names:
            obj = getattr(mod, name, None)
            if obj is None:
                continue
            symbol = f"{modpath}.{name}"
            rows.append({
                "id": f"api.{symbol}",
                "title": f"{name}",
                "kind": "api",
                "tags": [name.lower(), modpath.split(".")[-1], "api", "reference"],
                "api": [name, symbol],
                "body": (f"`{module_prefix(modpath)}{name}` — {_summarize(obj)}\n\n"
                         f"Signature: `{name}{_sig(obj)}`"),
                "source": "gen_api_reference.py",
            })
    # QuantumCircuit methods
    try:
        from qiskit import QuantumCircuit
        for m in QC_METHODS:
            fn = getattr(QuantumCircuit, m, None)
            if fn is None:
                continue
            rows.append({
                "id": f"api.QuantumCircuit.{m}",
                "title": f"QuantumCircuit.{m}",
                "kind": "api",
                "tags": [m.lower(), "quantumcircuit", "method", "api"],
                "api": [f"QuantumCircuit.{m}", m],
                "body": (f"`QuantumCircuit.{m}{_sig(fn)}` — {_summarize(fn)}"),
                "source": "gen_api_reference.py",
            })
    except Exception as e:  # noqa: BLE001
        print(f"# skip QuantumCircuit methods: {e}", file=sys.stderr)

    for r in rows:
        print(json.dumps(r, ensure_ascii=False))
    print(f"# emitted {len(rows)} api docs", file=sys.stderr)
    return 0


def module_prefix(modpath: str) -> str:
    return "" if modpath == "qiskit" else modpath + "."


if __name__ == "__main__":
    raise SystemExit(main())
