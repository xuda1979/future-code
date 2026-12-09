---
id: migration.bind_parameters
title: Use assign_parameters instead of bind_parameters
kind: migration
tags: [bind_parameters, assign_parameters, Parameter, binding, parametrized, circuit]
api: [assign_parameters, bind_parameters, Parameter, ParameterVector]
---

`QuantumCircuit.bind_parameters(...)` is removed in Qiskit 2.x. Use
`assign_parameters(...)`, which accepts a dict, a list, or a whole
`ParameterVector`.

```python
from qiskit import QuantumCircuit
from qiskit.circuit import Parameter

theta = Parameter("theta")
qc = QuantumCircuit(1)
qc.rx(theta, 0)

bound = qc.assign_parameters({theta: 0.7})      # dict form
values = qc.assign_parameters([0.7])             # positional (parameter order)
```

`assign_parameters` returns a NEW circuit unless `inplace=True`. By default it
also propagates into any nested gates/instructions.
