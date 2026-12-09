---
id: migration.unroller
title: Replace Unroller with transpile / decompose
kind: migration
tags: [Unroller, transpile, decompose, transpiler, passes, basis, legacy]
api: [Unroller, transpile, QuantumCircuit.decompose, generate_preset_pass_manager]
---

`qiskit.transpiler.passes.Unroller` and the old `unroll` helper are removed in
Qiskit 2.x. To rewrite a circuit into a target gate set or basis, use
`transpile` (with a backend or a `BasisTranslator` pass manager) or
`QuantumCircuit.decompose()` for one-level expansion.

```python
from qiskit import QuantumCircuit, transpile
from qiskit_aer import AerSimulator

qc = QuantumCircuit(2)
qc.h(0); qc.cx(0, 1)
tqc = transpile(qc, backend=AerSimulator())   # modern rewrite
```

Do NOT do `from qiskit.transpiler.passes import Unroller`.
