---
id: migration.aer_import
title: Import Aer backends from qiskit_aer, not qiskit.providers.aer
kind: migration
tags: [Aer, AerSimulator, qiskit_aer, providers, BasicAer, backend, simulator]
api: [AerSimulator, qiskit_aer, backend.run]
---

`from qiskit import Aer` and `from qiskit.providers.aer import ...` are gone.
The Aer simulator now ships in the separate `qiskit_aer` package.

```python
from qiskit_aer import AerSimulator
from qiskit_aer.primitives import Sampler as AerSampler  # optional primitive path
```

`BasicAer` is removed too. Use `AerSimulator()` for an ideal simulator, or
`AerSimulator(noise_model=...)` for noisy simulation. Run circuits with
`backend.run(transpile(circ, backend), shots=N)`.
