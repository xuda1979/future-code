"""Render retrieved knowledge hits into a model-consumable prompt block.

Design goals from the goal statement ("can't release the answers", "knowledge
library"):
- We surface *reference knowledge*, not benchmark solutions. Documents are
  curated API/pattern/migration notes authored independently of the eval set.
- The renderer frames hits as guidance the model should apply itself
  ("prefer the modern API", "common error to avoid"), never as a literal answer
  to copy — and it asks the model to write its own solution.

``render_context`` is the integration hook projects prepend to a user prompt.
"""
from __future__ import annotations

from .retriever import Hit

_KIND_HEADER = {
    "api": "API reference",
    "migration": "Legacy -> modern migration",
    "pattern": "Implementation pattern",
    "error": "Error signature to avoid",
    "format": "Output format requirement",
    "concept": "Background concept",
}


def render_context(hits: list[Hit], max_chars: int = 4000) -> str:
    """Return a compact, leak-safe context block for prompt augmentation.

    Empty string when there is nothing to add, so callers can no-op cleanly.
    """
    if not hits:
        return ""
    lines = [
        "MACHINE-READABLE QISKIT KNOWLEDGE (reference notes, not a solution; "
        "apply the relevant guidance and write your own correct, runnable "
        "Qiskit code using the modern 2.x API):",
    ]
    used = len(lines[0])
    included = 0
    for i, h in enumerate(hits, 1):
        d = h.doc
        header = _KIND_HEADER.get(d.kind, "Reference")
        block = [f"\n[{i}] ({header}) {d.title}"]
        if d.body.strip():
            block.append(d.body.strip())
        if d.code:
            block.append("```python\n" + d.code.strip() + "\n```")
        chunk = "\n".join(block)
        if used + len(chunk) > max_chars:
            # Ensure the top hit always contributes: truncate it to the
            # remaining budget instead of dropping it, so context is never
            # empty when hits exist.
            if included == 0:
                room = max(0, max_chars - used)
                if room > 80:
                    lines.append(chunk[:room].rstrip() + " …")
                    included += 1
            break
        lines.append(chunk)
        used += len(chunk)
        included += 1
    lines.append("\n(End of reference notes. Now solve the actual task.)")
    return "\n".join(lines)


def render_json(hits: list[Hit]) -> list[dict]:
    """Structured form for HTTP/JSON consumers that build their own prompt."""
    return [h.to_dict() for h in hits]
