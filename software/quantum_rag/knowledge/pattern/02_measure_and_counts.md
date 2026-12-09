---
id: pattern.measure_counts
title: Measure circuits and obtain counts distributions
kind: pattern
tags: [measure, measure_all, counts, histogram, shots, sampling, distribution]
api: [QuantumCircuit.measure, QuantumCircuit.measure_all, AerSimulator, backend.run]
---

To get a bitstring distribution, add measurements (into classical bits) then
run shots on a simulator.

```python
from qiskit import QuantumCircuit, transpile
from qiskit_aer import AerSimulator

qc = QuantumCircuit(2, 2)
qc.h(0); qc.cx(0, 1)
qc.measure([0, 1], [0, 1])

backend = AerSimulator()
result = backend.run(transpile(qc, backend), shots=1024).result()
counts = result.get_counts()          # e.g. {'00': 512, '11': 512}
```

`measure_all()` auto-adds classical bits and measures every qubit. If a task
returns measurement *probabilities* rather than shots, use the statevector:
`abs(Statevector.from_instruction(qc).data) ** 2`.
