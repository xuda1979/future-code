---
id: migration.execute_removed
title: Replace the removed qiskit.execute() with backend.run / primitives
kind: migration
tags: [execute, Aer, backend.run, transpile, simulator, legacy, removed]
api: [execute, backend.run, transpile, AerSimulator]
---

In Qiskit 2.x the top-level `execute()` function no longer exists. Importing it
raises `ImportError: cannot import name 'execute' from 'qiskit'`. The same is
true for the top-level `Aer` backend.

Prefer the modern pattern: build a circuit, transpile it for a backend, then
call `backend.run(...)` on a `qiskit_aer` simulator (or use a primitive).

```python
from qiskit import QuantumCircuit, transpile
from qiskit_aer import AerSimulator

def run_circuit(circuit, shots=1024):
    backend = AerSimulator()
    tqc = transpile(circuit, backend)
    return backend.run(tqc, shots=shots).result()
```

Rules:
- `from qiskit import execute, Aer`  ->  `from qiskit import transpile` + `from qiskit_aer import AerSimulator`.
- `execute(qc, backend, shots=1024)` -> `backend.run(transpile(qc, backend), shots=1024)`.
- Import the simulator from `qiskit_aer`, never `qiskit.providers.aer`.
