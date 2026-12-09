---
id: pattern.state_prep
title: Prepare common states (Bell, GHZ, W, uniform superposition)
kind: pattern
tags: [bell, ghz, w_state, uniform, superposition, entanglement, prepare, statevector]
api: [QuantumCircuit, QuantumCircuit.h, QuantumCircuit.cx, QuantumCircuit.ry]
---

Standard state-preparation recipes on `QuantumCircuit(n)` starting from |0...0>.

Bell pair (|00>+|11>)/sqrt(2):
```python
qc = QuantumCircuit(2)
qc.h(0); qc.cx(0, 1)
```

GHZ (|0...0>+|1...1>)/sqrt(2) for n qubits:
```python
qc = QuantumCircuit(n)
qc.h(0)
for i in range(1, n):
    qc.cx(i - 1, i)
```

Uniform superposition (all 2^n basis states equally): apply `h` to every qubit.
```python
qc = QuantumCircuit(n)
for q in range(n):
    qc.h(q)
```

W state (n=3): bit-flip style symmetric construction.
```python
import numpy as np
qc = QuantumCircuit(3)
qc.ry(2 * np.arccos(1 / np.sqrt(3)), 0)
qc.ch(0, 1)
qc.cry(2 * np.arccos(1 / np.sqrt(2)), 1, 2)
qc.cx(1, 0); qc.cx(0, 2); qc.ccx(2, 1, 0)
```
Verify with `Statevector.from_instruction(qc)` and compare up to global phase.
