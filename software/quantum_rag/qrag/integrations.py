"""Integration helpers for sibling projects (quantum-gpt2, quantum-gpt-27B-clean).

These are thin, read-only adapters. They never mutate a project's eval protocol:
they only PREPEND leak-safe knowledge context to the user prompt that the
project already builds (``R.build_user_prompt(row, style)``), leaving
``SYS_PROMPT``, chat template, ``extract_code`` and grading untouched. This
preserves the frozen eval contract in both sibling repos.

Two usage modes:

1. In-process (dependency/import):
    from qrag.integrations import augment_user_prompt
    user_msg = augment_user_prompt(R.build_user_prompt(row, style), k=4)
    prompt = tok.apply_chat_template([...system..., {"role":"user","content":user_msg}])

2. HTTP (no shared filesystem / no Python import coupling):
    from qrag.integrations import HttpContextClient
    ctx = HttpContextClient("http://host:8770").context(user_msg, k=4)

Both return the augmented prompt block; an empty query or no hits returns the
input unchanged so evaluation degrades gracefully.
"""
from __future__ import annotations

import json
import urllib.request

from .library import get_library


def augment_user_prompt(user_prompt: str, k: int = 4, max_chars: int = 4000,
                        library=None) -> str:
    """Return ``context + user_prompt`` with leak-safe knowledge prepended.

    Idempotent and additive only: the original user prompt is preserved verbatim
    after the context block, so the model sees the task exactly as before.
    """
    lib = library or get_library()
    ctx = lib.context(user_prompt, k=k, max_chars=max_chars)
    if not ctx:
        return user_prompt
    return ctx + "\n\n" + user_prompt


class HttpContextClient:
    """Minimal stdlib client for a running ``qrag serve`` instance."""

    def __init__(self, base_url: str = "http://127.0.0.1:8770", timeout: float = 10.0):
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    def health(self) -> dict:
        return self._get("/health")

    def search(self, query: str, k: int = 5) -> list[dict]:
        req = urllib.request.Request(
            self.base_url + "/search",
            data=json.dumps({"query": query, "k": k}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=self.timeout) as r:
            return json.loads(r.read().decode())

    def context(self, query: str, k: int = 4, max_chars: int = 4000) -> str:
        req = urllib.request.Request(
            self.base_url + "/context",
            data=json.dumps({"query": query, "k": k, "max_chars": max_chars}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=self.timeout) as r:
            return json.loads(r.read().decode())["context"]

    def _get(self, path: str) -> dict:
        with urllib.request.urlopen(self.base_url + path, timeout=self.timeout) as r:
            return json.loads(r.read().decode())
