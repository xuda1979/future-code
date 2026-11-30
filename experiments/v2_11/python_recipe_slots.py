"""Verify Python slot splices against the outside AST and byte structure."""
from __future__ import annotations

import argparse
import ast
from dataclasses import dataclass
from pathlib import Path
import json


@dataclass(frozen=True)
class Slot:
    start: int
    end: int
    node_type: str
    replacement: str


def validate(source: bytes, candidate: bytes, slots: list[Slot], *, feature_minor: int) -> None:
    if not slots or type(feature_minor) is not int or feature_minor < 8:
        raise ValueError("Expected declared slots and a pinned Python grammar version")
    parts = []
    moved = []
    prior = 0
    shift = 0
    for slot in sorted(slots, key=lambda value: value.start):
        if (type(slot.start) is not int or type(slot.end) is not int or
                not prior <= slot.start < slot.end <= len(source) or not slot.node_type):
            raise ValueError("Invalid or overlapping Python slot")
        replacement = slot.replacement.encode("utf-8")
        if not replacement:
            raise ValueError("A slot must retain its declared subtree")
        parts.extend((source[prior:slot.start], replacement))
        start = slot.start + shift
        end = start + len(replacement)
        moved.append((start, end, slot))
        shift = end - slot.end
        prior = slot.end
    parts.append(source[prior:])
    if b"".join(parts) != candidate:
        raise ValueError("Python recipe changed bytes outside its declared slots")

    def structure(data: bytes, spans: list[tuple[int, int, Slot]], map_position):
        text = data.decode("utf-8")
        tree = ast.parse(text, feature_version=(3, feature_minor), type_comments=True)
        line_offsets = [0] + [idx + 1 for idx, byte in enumerate(data) if byte == 10]
        slot_lookup = {(a, b, slot.node_type): index for index, (a, b, slot) in enumerate(spans)}
        masked: set[int] = set()

        def visit(value):
            if isinstance(value, ast.AST):
                kind = type(value).__name__
                span = None
                if hasattr(value, "lineno") and getattr(value, "end_lineno", None) is not None:
                    start = line_offsets[value.lineno - 1] + value.col_offset
                    end = line_offsets[value.end_lineno - 1] + value.end_col_offset
                    slot_index = slot_lookup.get((start, end, kind))
                    if slot_index is not None:
                        if slot_index in masked:
                            raise ValueError("Ambiguous Python slot subtree")
                        masked.add(slot_index)
                        return "slot", slot_index, kind, map_position(start), map_position(end)
                    span = map_position(start), map_position(end)
                return kind, span, tuple((name, visit(item)) for name, item in ast.iter_fields(value))
            if isinstance(value, list):
                return tuple(visit(element) for element in value)
            return value

        shape = visit(tree)
        if len(masked) != len(spans):
            raise ValueError("Each Python slot must resolve to exactly one declared subtree")
        return shape

    def original_position(position: int) -> int:
        shift = 0
        for start, end, slot in moved:
            if position <= start:
                return position - shift
            if position < end:
                raise ValueError("An outside Python node overlaps the interior of a recipe slot")
            shift = end - slot.end
        return position - shift

    original = [(slot.start, slot.end, slot) for _, _, slot in moved]
    if structure(source, original, lambda position: position) != structure(candidate, moved, original_position):
        raise ValueError("Python AST types, spans or parentage changed outside the declared slots")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("slots", type=Path)
    parser.add_argument("--python-minor", type=int, required=True)
    args = parser.parse_args()
    slots = [Slot(**spec) for spec in json.loads(args.slots.read_bytes())]
    validate(args.base.read_bytes(), args.candidate.read_bytes(), slots, feature_minor=args.python_minor)
    print(json.dumps({"slot_structure": "PASS", "grammar": [3, args.python_minor]}))
