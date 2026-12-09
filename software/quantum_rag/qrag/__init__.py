"""qrag — a separable, leak-safe Qiskit quantum knowledge RAG.

Public API::

    from qrag import get_library
    lib = get_library()
    lib.context("how do I run a circuit on a simulator")  # prompt block
    lib.search("assign_parameters parameter binding", k=3)
    lib.coverage(); lib.leakcheck([...])

Philosophy: it is a *knowledge library*, not an answer key — documents teach
modern Qiskit 2.x APIs, legacy->modern migrations, patterns, error signatures
and output format, authored independently of any benchmark.
"""
from .library import Library, get_library
from .schema import Document, load_knowledge
from .retriever import Retriever, Hit, tokenize
from .render import render_context

__version__ = "1.0.0"
__all__ = [
    "Library", "get_library", "Document", "load_knowledge",
    "Retriever", "Hit", "tokenize", "render_context", "__version__",
]
