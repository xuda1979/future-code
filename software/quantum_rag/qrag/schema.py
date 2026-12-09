"""Document schema + loaders for the Qiskit Quantum Knowledge RAG.

A knowledge document is a small, human-editable unit. Two on-disk forms are
supported and produce the same in-memory ``Document``:

1. Markdown with a leading ``---`` frontmatter block (hand-authored knowledge).
   The body is Markdown; an optional fenced ```python block is also indexed as
   ``code`` for retrieval and rendering.
2. JSONL rows (used for auto-generated API reference and anything scripted).

Frontmatter fields (all optional except ``id``/``title``)::

    ---
    id: migration.execute
    title: Replace qiskit.execute with backend.run / primitives
    kind: migration            # api | migration | pattern | error | format | concept
    tags: [execute, Aer, legacy, backend.run, transpile]
    api: [execute, Aer, transpile, Sampler]   # API symbols this doc teaches
    ---
    body ...

``kind`` drives how the renderer frames a hit (e.g. ``migration`` -> "modern
replacement", ``error`` -> "error signature to avoid"). ``api`` powers the
coverage report (does the library teach every API the benchmark needs?).
"""
from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass, field, asdict
from typing import Iterable


VALID_KINDS = {"api", "migration", "pattern", "error", "format", "concept"}


@dataclass
class Document:
    id: str
    title: str
    body: str
    kind: str = "concept"
    tags: list[str] = field(default_factory=list)
    api: list[str] = field(default_factory=list)
    code: str = ""
    source: str = "authored"

    def searchable(self) -> str:
        """Text used for lexical indexing. Title/tags/api are weighted by
        repetition so they dominate over incidental body words."""
        parts = [
            self.title, self.title,
            " ".join(self.tags), " ".join(self.tags),
            " ".join(self.api),
            self.body,
            self.code,
        ]
        return "\n".join(p for p in parts if p)

    def to_dict(self) -> dict:
        return asdict(self)


def _parse_frontmatter(text: str) -> tuple[dict, str]:
    """Parse a leading ``---`` YAML-ish block (flat scalars + inline lists).

    Intentionally dependency-free: supports ``key: value`` and
    ``key: [a, b, c]`` only, which is all the knowledge format uses.
    """
    if not text.startswith("---"):
        return {}, text
    lines = text.splitlines()
    # find closing ---
    end = None
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            end = i
            break
    if end is None:
        return {}, text
    meta: dict = {}
    for raw in lines[1:end]:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if ":" not in line:
            continue
        key, val = line.split(":", 1)
        key = key.strip()
        val = val.strip()
        if val.startswith("[") and val.endswith("]"):
            items = [v.strip().strip("'\"") for v in val[1:-1].split(",")]
            meta[key] = [v for v in items if v]
        else:
            meta[key] = val.strip().strip("'\"")
    body = "\n".join(lines[end + 1:])
    return meta, body


_FENCE_RE = re.compile(r"```(?:python)?[ \t]*\n(.*?)```", re.DOTALL)


def _extract_code(body: str) -> str:
    blocks = _FENCE_RE.findall(body)
    return max(blocks, key=len).strip() if blocks else ""


def doc_from_markdown(path: str) -> Document:
    text = open(path, encoding="utf-8").read()
    meta, body = _parse_frontmatter(text)
    if "id" not in meta:
        raise ValueError(f"{path}: frontmatter missing required 'id'")
    kind = str(meta.get("kind", "concept"))
    if kind not in VALID_KINDS:
        raise ValueError(f"{path}: invalid kind {kind!r}; expected one of {sorted(VALID_KINDS)}")
    def _aslist(v):
        if v is None:
            return []
        return v if isinstance(v, list) else [v]
    return Document(
        id=str(meta["id"]),
        title=str(meta.get("title", meta["id"])),
        body=body.strip(),
        kind=kind,
        tags=_aslist(meta.get("tags")),
        api=_aslist(meta.get("api")),
        code=_extract_code(body),
        source=str(meta.get("source", os.path.basename(path))),
    )


def doc_from_jsonl_row(row: dict) -> Document:
    if "id" not in row:
        raise ValueError(f"row missing 'id': {row!r}")
    return Document(
        id=str(row["id"]),
        title=str(row.get("title", row["id"])),
        body=str(row.get("body", row.get("text", ""))),
        kind=str(row.get("kind", "concept")),
        tags=list(row.get("tags", [])),
        api=list(row.get("api", [])),
        code=str(row.get("code", "")),
        source=str(row.get("source", "jsonl")),
    )


def load_knowledge(paths: Iterable[str]) -> list[Document]:
    """Load all docs from a set of files or directories.

    Directories are walked recursively for ``*.md`` (frontmatter) and
    ``*.jsonl`` (row form). Duplicate ids are rejected (fails fast — a
    knowledge library must be unambiguous).
    """
    docs: list[Document] = []
    seen: dict[str, str] = {}

    def _add(doc: Document, where: str):
        if doc.id in seen:
            raise ValueError(f"duplicate doc id {doc.id!r}: {seen[doc.id]} vs {where}")
        seen[doc.id] = where
        docs.append(doc)

    for p in paths:
        if os.path.isdir(p):
            for root, _dirs, files in os.walk(p):
                for fn in sorted(files):
                    fp = os.path.join(root, fn)
                    if fn.endswith(".md") and not fn.upper().startswith("README"):
                        _add(doc_from_markdown(fp), fp)
                    elif fn.endswith(".jsonl"):
                        _add_all_jsonl(fp, _add)
        elif os.path.isfile(p):
            if p.endswith(".md"):
                _add(doc_from_markdown(p), p)
            elif p.endswith(".jsonl"):
                _add_all_jsonl(p, _add)
            else:
                raise ValueError(f"unsupported knowledge file: {p}")
        else:
            raise FileNotFoundError(p)
    return docs


def _add_all_jsonl(fp: str, add) -> None:
    with open(fp, encoding="utf-8") as f:
        for n, line in enumerate(f, 1):
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError as e:
                raise ValueError(f"{fp}:{n}: bad JSON: {e}") from e
            add(doc_from_jsonl_row(row), f"{fp}:{n}")
