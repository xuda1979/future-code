---
id: concept.api_map
title: Qiskit 2.x API map - what lives where
kind: concept
tags: [qiskit, api, modules, quantum_info, circuit, transpiler, primitives, map]
api: [qiskit.quantum_info, qiskit.circuit.library, qiskit.transpiler, qiskit_aer]
---

Where modern Qiskit symbols live (Qiskit 2.x):

- `qiskit.QuantumCircuit`, `QuantumRegister`, `ClassicalRegister` - top-level `qiskit`/`qiskit.circuit`.
- `qiskit.transpile` - top-level; preset pass managers in `qiskit.transpiler.preset_passmanagers` (`generate_preset_pass_manager`).
- State/unitary/density: `qiskit.quantum_info` -> `Statevector`, `Operator`, `DensityMatrix`, `SparsePauliOp`, `partial_trace`, `entropy`.
- Gate library: `qiskit.circuit.library` -> `QFT`, `QFTGate`, `UnitaryGate`, `MCXGate`, `Initialize`, `StatePreparation`, `GroverOperator`, `PhaseEstimation`.
- Parameters: `qiskit.circuit` -> `Parameter`, `ParameterVector`; bind via `assign_parameters`.
- Simulators: **separate package** `qiskit_aer` -> `AerSimulator`.
- Primitives: `qiskit.primitives` -> `StatevectorSampler`, `StatevectorEstimator`, `SamplerV2`, `EstimatorV2`.
- Serialization: `qiskit.qasm2`, `qiskit.qasm3`.
- Visualisation: `qiskit.visualization` -> `plot_histogram`, `plot_bloch_multivector`, `circuit.draw`.

Mental model: circuit construction is in core `qiskit`; execution is via
`qiskit_aer` (or a real backend) + `transpile`; analysis is via
`qiskit.quantum_info`.
