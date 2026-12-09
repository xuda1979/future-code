---
id: pattern.transpile_qasm
title: Transpile circuits and convert to/from QASM
kind: pattern
tags: [transpile, qasm, qasm2, qasm3, export, import, serialization, pass_manager]
api: [transpile, qasm2, qasm3, QuantumCircuit.from_qasm_str, generate_preset_pass_manager]
---

Transpilation rewrites a circuit for a target backend/basis/coupling map.

```python
from qiskit import QuantumCircuit, transpile
from qiskit_aer import AerSimulator
from qiskit.transpiler.preset_passmanagers import generate_preset_pass_manager

tqc = transpile(qc, backend=AerSimulator(), optimization_level=1)
pm = generate_preset_pass_manager(optimization_level=3, backend=AerSimulator())
tqc2 = pm.run(qc)
```

QASM 2/3 round-trip:
```python
from qiskit import qasm2, qasm3
s = qasm2.dumps(qc)            # or qasm3.dumps(qc)
qc2 = QuantumCircuit.from_qasm_str(s)   # parse QASM string
```
`QuantumCircuit.qasm()` (instance method) is removed - use the `qasm2`/`qasm3`
modules.
