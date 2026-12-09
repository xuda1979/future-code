---
id: error.attribute_type
title: Common AttributeError / TypeError / CircuitError in Qiskit 2.x
kind: error
tags: [AttributeError, TypeError, CircuitError, bind_parameters, run, qasm, sampler]
api: [QuantumCircuit.qasm, bind_parameters, assign_parameters, Sampler]
---

Frequent runtime errors and their causes:

- `AttributeError: 'QuantumCircuit' object has no attribute 'bind_parameters'`
  -> use `assign_parameters(...)`.
- `AttributeError: 'QuantumCircuit' object has no attribute 'qasm'`
  -> use `from qiskit import qasm2; qasm2.dumps(qc)`.
- `AttributeError: 'QuantumCircuit' object has no attribute 'run'`
  -> run via `backend.run(transpile(qc, backend))`.
- `TypeError: ... 'int' object is not iterable` when calling `qc.h(n)`
  -> qubit specifier must be an int OR a list/range; `qc.h(range(n))` is fine,
  `qc.h([0, 1])` is fine; do not pass a generator that is consumed twice.
- `CircuitError: 'Duplicate ...'` / "already present in circuit"
  -> do not add the same classical register/instruction twice.
- Primitive "A backend or session must be specified"
  -> use `StatevectorSampler()` (local) or pass a backend/session.

Rule: when a method attribute is missing, the symbol was usually renamed or
moved module in 2.x - check the modern replacement, not a legacy alias.
