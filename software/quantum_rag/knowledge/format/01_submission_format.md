---
id: format.submission
title: Output format for benchmark-style coding tasks
kind: format
tags: [format, output, code block, function, signature, markdown, fence, final]
api: []
---

When a task asks for code, return **only the final Python code** - a single
```python code block or bare code, with no prose, no "here is", no repeated
attempts, and no trailing explanation.

Requirements that most often cause failures:

1. **Define exactly the requested function name** (the signature given in the
   prompt). Do not rename it or wrap it.
2. **Include all needed imports** at the top of the code block. Do not assume
   any global imports.
3. **Do not leak markdown fences into the function body** - the code inside the
   block must be syntactically clean Python.
4. **Finish the code** - do not truncate mid-line, mid-import, or leave an
   unclosed `(`, `[`, or string. Avoid degenerate repetition.
5. **If completing a code prefix**, keep the original signature and only fill in
   the body/implementation.
6. **Self-contained**: the function must run given only the prompt's arguments;
   do not rely on undefined global variables.

If a task says "return a `QuantumCircuit`" (or statevector/unitary/counts), make
the return type match exactly.
