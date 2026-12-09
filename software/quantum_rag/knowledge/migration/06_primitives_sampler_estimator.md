---
id: migration.primitives
title: Use StatevectorSampler/Estimator or SamplerV2 primitives
kind: migration
tags: [Sampler, Estimator, primitives, sampler, estimator, run, shots, primitive]
api: [StatevectorSampler, StatevectorEstimator, Sampler, Estimator, SamplerV2]
---

Old primitive classes `qiskit.primitives.Sampler` / `Estimator` were changed.
In Qiskit 2.x use `StatevectorSampler` / `StatevectorEstimator` for local
statevector primitives, or the V2 primitives (`SamplerV2`, `EstimatorV2`).

```python
from qiskit import QuantumCircuit
from qiskit.primitives import StatevectorSampler

qc = QuantumCircuit(2)
qc.h(0); qc.cx(0, 1); qc.measure_all()
sampler = StatevectorSampler()
result = sampler.run([qc], shots=1024).result()
counts = result[0].data.meas.get_counts()
```

Pitfall seen in eval failures: constructing a bare `Sampler()` with no backend
raises "A backend or session must be specified". Use `StatevectorSampler()`
(local) or pass an explicit session/backend.
