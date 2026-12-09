---
id: error.import_signatures
title: ImportError signatures from legacy Qiskit and their modern fixes
kind: error
tags: [ImportError, cannot import name, execute, Aer, IBMQ, deprecated, removed, drift]
api: [execute, Aer, IBMQ, transpile, AerSimulator]
---

These ImportError messages are strong signals the code is using pre-1.0 Qiskit.
Each has a modern replacement:

| Error message | Cause | Fix |
|---|---|---|
| `cannot import name 'execute' from 'qiskit'` | removed top-level `execute` | `backend.run(transpile(qc, backend), shots=N)` |
| `cannot import name 'Aer' from 'qiskit'` | removed top-level `Aer` | `from qiskit_aer import AerSimulator` |
| `cannot import name 'IBMQ' from 'qiskit'` | removed | use `qiskit_ibm_runtime` runtime + saved account |
| `No module named 'qiskit.providers.aer'` | old Aer path | `from qiskit_aer import AerSimulator` |
| `No module named 'qiskit.opflow'` | opflow removed | use `qiskit.quantum_info` |
| `No module named 'qiskit.extensions'` | removed | `qiskit.circuit.library` |
| `No module named 'qiskit.test'` | removed | construct circuits directly |

If you see any of these, do not "try another import path" of the same name -
switch to the modern symbol above.
