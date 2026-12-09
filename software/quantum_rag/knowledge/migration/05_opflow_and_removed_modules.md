---
id: migration.removed_modules
title: Removed modules - opflow, extensions, test, IBMQ, tools
kind: migration
tags: [opflow, aqua, extensions, test, IBMQ, tools, removed, legacy, migration]
api: [SparsePauliOp, Operator, Statevector]
---

Several legacy modules were removed in Qiskit 2.x. Do not import them:

- `qiskit.opflow`          -> use `qiskit.quantum_info` (`SparsePauliOp`, `Operator`) and plain arithmetic.
- `qiskit.aqua`            -> do not use (fully removed).
- `qiskit.extensions`      -> gate classes moved to `qiskit.circuit.library` (e.g. `UnitaryGate`).
- `qiskit.test`            -> removed; construct circuits directly.
- `qiskit.IBMQ`            -> replaced by `qiskit_ibm_runtime` / account management.
- `qiskit.tools`           -> moved; use `qiskit.visualization` and `qiskit.result`.

```python
# opflow PauliSumOp is gone; use SparsePauliOp:
from qiskit.quantum_info import SparsePauliOp
op = SparsePauliOp.from_list([("ZZ", 1.0), ("XX", 0.5)])

# extension gate is gone; use library:
from qiskit.circuit.library import UnitaryGate
```

`QuantumCircuit.run()` is also removed - run via `backend.run(transpile(qc, backend))`.
