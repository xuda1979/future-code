#!/usr/bin/env python3
"""Per-session stuck-loop detector for the /loop monitor.

Signals:
  1. "Context trimmed by local Huanxin proxy" markers (proxy compaction
     evicting the oldest tool turn — the weight-space mechanism).
  2. Intent-repetition: assistant text-turn opening lines that repeatedly
     re-orient to the same fixed intent over a bounded trailing window while
     net tool progress is flat.

Usage: monitor_detect_stuck.py <transcript.jsonl> [window_turns]
"""
import json
import re
import sys
from collections import Counter

MARKER = "Context trimmed by local Huanxin proxy"


def load(path):
    events = []
    with open(path) as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                events.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    return events


def assistant_text(d):
    c = d.get("message", {}).get("content") or d.get("content")
    if isinstance(c, list):
        parts = []
        for x in c:
            if isinstance(x, dict):
                if x.get("type") == "text" and x.get("text"):
                    parts.append(x["text"])
        return " ".join(parts).strip()
    if isinstance(c, str):
        return c.strip()
    return ""


def opening_bucket(text):
    t = text.lower()
    if not t:
        return "<no-text>"
    if re.match(r"^(ok|okay|good|great|got it|understood|now|let's|next|continuing|proceeding|the )", t):
        return "<continuation>"
    return " ".join(t.split()[:6])[:60]


def main():
    path = sys.argv[1]
    window = int(sys.argv[2]) if len(sys.argv) > 2 else 30
    events = load(path)

    markers = [d.get("timestamp", "")[:19] for d in events
               if isinstance(d.get("content"), list) and any(
                   isinstance(x, dict) and MARKER in str(x.get("text", ""))
                   for x in d["content"])]

    turns = []
    for d in events:
        if d.get("type") == "assistant":
            text = assistant_text(d)
            turns.append((d.get("timestamp", "")[:19], text))

    w = turns[-window:]
    buckets = Counter(opening_bucket(t) for _, t in w)
    top = buckets.most_common(5)

    tools = Counter()
    results = 0
    err_kinds = Counter()
    tail = events[-250:]
    for d in tail:
        if d.get("type") == "assistant":
            c = d.get("message", {}).get("content") or d.get("content")
            if isinstance(c, list):
                for x in c:
                    if isinstance(x, dict) and x.get("type") == "tool_use":
                        tools[str(x.get("name"))] += 1
        if d.get("type") == "user":
            mc = d.get("message") or {}
            uc = mc.get("content") or d.get("content")
            if isinstance(uc, list):
                for x in uc:
                    if isinstance(x, dict) and x.get("type") == "tool_result":
                        results += 1
                        if x.get("is_error"):
                            content = x.get("content") or ""
                            if not isinstance(content, str):
                                content = str(content)
                            if re.search(r"[Cc]ancelled", content):
                                err_kinds["cancelled"] += 1
                            elif "does not exist" in content or "no such file" in content:
                                err_kinds["file-not-found"] += 1
                            elif "timeout" in content.lower() or "timed out" in content.lower():
                                err_kinds["timeout"] += 1
                            elif "exit code" in content.lower():
                                err_kinds["exit-code"] += 1
                            elif re.search(r"error|failed|falsified", content):
                                err_kinds["error-text"] += 1
                            else:
                                err_kinds[content[:60].replace("\n", " ")] += 1

    print("trim markers (all time):", len(markers), "last:", markers[-3:] if markers else None)
    print("assistant text turns in window:", len(w),
          "span:", w[0][0] if w else "?", "->", w[-1][0] if w else "?")
    print("opening buckets in window:", top)
    print("tool_use in last 250 events:", dict(tools))
    print("tool_result events in last 250:", results)
    print("is_error kinds in last 250:", dict(err_kinds))

    # Stuck verdict: intent bucket dominating the window AND flat tool progress.
    if top and top[0][1] >= max(3, len(w) // 2) and top[0][0] != "<continuation>" and results == 0:
        print("VERDICT: STUCK-REORIENT pattern (dominant intent bucket, no tool progress)")
    elif markers:
        print("VERDICT: TRIM-COMPACTION active (markers present)")
    else:
        print("VERDICT: healthy")


if __name__ == "__main__":
    main()
