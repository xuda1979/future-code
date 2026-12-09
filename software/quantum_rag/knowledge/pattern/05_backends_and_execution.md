---
id: pattern.backends_execution
title: Backends, running jobs, and fake/mock backends
kind: pattern
tags: [backend, run, AerSimulator, GenericBackendV2, num_qubits, coupling_map, execution, job]
api: [AerSimulator, AerSimulator.run, GenericBackendV2, QuantumCircuit.num_qubits]
---

A circuit is executed by handing it to a backend's `.run`. For a simulator:

```python
from qiskit import QuantumCircuit, transpile
from qiskit_aer import AerSimulator

qc = QuantumCircuit(2, 2)
qc.h(0); qc.cx(0, 1); qc.measure([0, 1], [0, 1])
backend = AerSimulator()
job = backend.run(transpile(qc, backend), shots=512)
counts = job.result().get_counts()
```

Useful circuit/backend attributes for introspection tasks:
- `qc.num_qubits` / `qc.num_clbits` - sizes of the circuit.
- `backend.configuration()` / `backend.options` - backend config (gates, coupling map).
- `backend.coupling_map` - connectivity for layout tasks.

For a hardware-like test backend without real hardware, build one with
`GenericBackendV2`:

```python
from qiskit.providers.fake_provider import GenericBackendV2
fake = GenericBackendV2(num_qubits=5)
tqc = transpile(qc, fake)
```

Legacy `FakeBackend` / named fake backends (`FakeKyoto`, etc.) are gone in
2.x - use `GenericBackendV2` or `qiskit_ibm_runtime.fake_provider`.
