---
id: pattern.statevector_unitary
title: Extract statevector or unitary with quantum_info
kind: pattern
tags: [statevector, unitary, quantum_info, Operator, global phase, equiv, simulate]
api: [Statevector, Operator, Statevector.from_instruction]
---

To inspect the final state or the overall operator of a circuit, use
`qiskit.quantum_info` (no backend needed).

```python
from qiskit.quantum_info import Statevector, Operator

sv = Statevector.from_instruction(qc)      # statevector of unitary circuit
amps = sv.data                             # numpy complex array

op = Operator(qc)                          # full unitary matrix
matrix = op.data
```

Correctness of a circuit against a target is usually judged **up to global
phase**: compare `Statevector.equiv(other)` or `Operator.equiv(other)`, not raw
equality. `Operator.equiv` ignores global phase; multiply by `exp(i*theta)` if
you must match exactly.
