"""Rank-deduplicated telemetry extraction from training logs.

Multi-rank stack traces collapse to the single root-cause rank; scalar metrics
are summarized into a bounded JSON health receipt. Generic text processing:
the metric name list is passed in by the caller, never hardcoded here.
"""
from __future__ import annotations

import json
import math
import re
import statistics


def require(condition, message):
    if not condition:
        raise ValueError(message)


RANK_TAG = re.compile(r"^\[(?P<rank>[Rr]ank\s?\d+)\]\s?(?P<body>.*)$")
TRACEBACK_START = "Traceback (most recent call last)"
ERROR_LINE = re.compile(
    r"^(?:RuntimeError|CUDA (?:error|out of memory)|NCCL (?:Error|error)|torch\.distributed\.\S*Error|"
    r"ValueError|AssertionError|KeyError|IndexError|OSError|FileNotFoundError)\b.*$")


def _trace_blocks(lines):
    """Split log lines into traceback blocks: [start, end) index pairs.

    A block starts at a traceback marker and continues while lines are part of
    the same rank's trace: indented continuation lines, or lines carrying the
    SAME rank tag. A different rank tag (or untagged traceback start) begins a
    new block, so per-rank repeats stay separate and count as duplicates.
    """
    blocks = []
    index = 0
    while index < len(lines):
        line = lines[index]
        match = RANK_TAG.match(line)
        body = match.group("body") if match else line
        rank = match.group("rank") if match else None
        if TRACEBACK_START in body:
            end = index + 1
            while end < len(lines):
                nxt = lines[end]
                nxt_match = RANK_TAG.match(nxt)
                nxt_rank = nxt_match.group("rank") if nxt_match else None
                if TRACEBACK_START in (nxt_match.group("body") if nxt_match else nxt):
                    break  # a new traceback (any rank) starts a new block
                if nxt.startswith((" ", "\t")) and nxt_rank in (None, rank):
                    end += 1
                elif nxt_rank is not None and nxt_rank == rank:
                    end += 1
                else:
                    break
            blocks.append((index, end))
            index = end
        elif ERROR_LINE.match(body.strip()):
            blocks.append((index, index + 1))
            index += 1
        else:
            index += 1
    return blocks


def _block_signature(lines, span):
    """Signature for duplicate detection: the terminal error line of a block.

    Per-rank tracebacks routinely differ in intermediate frames (line numbers,
    addresses) while sharing the same terminal error. The terminal error line
    is the stable identity; full-block comparison would never deduplicate.
    """
    for line in reversed(lines[span[0]:span[1]]):
        match = RANK_TAG.match(line)
        body = match.group("body") if match else line
        body = body.strip()
        if ERROR_LINE.match(body) or TRACEBACK_START in body:
            return body
    return "\n".join(lines[span[0]:span[1]]).strip()


def deduplicate_ranks(text, max_bytes=4096):
    """Collapse N per-rank tracebacks into the root-cause one.

    Distributed jobs print the same failure once per rank. Keeping all N copies
    wastes the tool-result budget and buries the root cause. Blocks sharing a
    terminal error line are duplicates: the first (lowest rank) wins, the rest
    are counted, not repeated. Genuinely different errors count as distinct.
    """
    require(isinstance(text, str), "log text must be a string")
    lines = text.splitlines()
    blocks = _trace_blocks(lines)
    if not blocks:
        return {"rootCause": text[-max_bytes:].lstrip(), "duplicateTraces": 0, "ranksSeen": [],
                "distinctCauses": 1 if text.strip() else 0}

    def block_body(span):
        bodies = []
        for line in lines[span[0]:span[1]]:
            match = RANK_TAG.match(line)
            bodies.append(match.group("body") if match else line)
        return "\n".join(bodies)

    first_sig = _block_signature(lines, blocks[0])
    seen = {first_sig}
    duplicates, distinct, ranks = 0, 0, []
    for span in blocks[1:]:
        sig = _block_signature(lines, span)
        if sig in seen:
            duplicates += 1
        else:
            seen.add(sig)
            distinct += 1
    for line in lines:
        match = RANK_TAG.match(line)
        if match and match.group("rank") not in ranks:
            ranks.append(match.group("rank"))
    root = block_body(blocks[0])[-max_bytes:]
    return {"rootCause": root, "duplicateTraces": duplicates, "ranksSeen": ranks[:8],
            "distinctCauses": 1 + distinct}


def summarize_metrics(samples, keys):
    """Summarize a list of metric dicts (one per logged step) into a receipt."""
    require(isinstance(samples, list), "samples must be a list")
    require(isinstance(keys, list) and keys, "metric keys are required")
    receipt = {}
    for key in keys:
        values = [s[key] for s in samples if isinstance(s, dict) and isinstance(s.get(key), (int, float))
                  and not isinstance(s.get(key), bool) and math.isfinite(s[key])]
        if not values:
            continue
        receipt[key] = {
            "last": values[-1],
            "min": min(values),
            "max": max(values),
            "mean": round(statistics.fmean(values), 6),
        }
        if len(values) >= 3:
            half = len(values) // 2
            receipt[key]["trend"] = "up" if statistics.fmean(values[half:]) > statistics.fmean(values[:half]) else "down"
    return receipt


def parse_step_line(line, keys):
    """Extract `key=value` or JSON step records for the declared metric keys."""
    require(isinstance(line, str), "line must be a string")
    record = {}
    if line.lstrip().startswith("{"):
        try:
            data = json.loads(line)
            if isinstance(data, dict):
                for key in keys:
                    if key in data and isinstance(data[key], (int, float)) and not isinstance(data[key], bool):
                        record[key] = data[key]
                return record or None
        except (json.JSONDecodeError, ValueError):
            return None
        return None
    for key in keys:
        match = re.search(rf"(?:^|[\s'\"']){re.escape(key)}\s*[:=]\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|nan|inf|-inf)", line)
        if match:
            record[key] = float(match.group(1))
    return record or None


def health_receipt(log_text, metric_keys, max_bytes=4096):
    """Build the bounded health receipt from a raw training log."""
    require(isinstance(metric_keys, list) and 0 < len(metric_keys) <= 32, "invalid metric keys")
    samples = []
    for line in log_text.splitlines():
        record = parse_step_line(line, metric_keys)
        if record:
            samples.append(record)
    return {
        "schema": 1,
        "steps": len(samples),
        "metrics": summarize_metrics(samples, metric_keys),
        "trace": deduplicate_ranks(log_text, max_bytes),
    }
