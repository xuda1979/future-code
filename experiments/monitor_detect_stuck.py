#!/usr/bin/env python3
"""Per-session stuck-loop detector for the /loop monitor.

Signals:
  1. "Context trimmed by local Huanxin proxy" markers (proxy compaction
     evicting the oldest tool turn — the weight-space mechanism). Markers are
     injected proxy-side into the upstream request body, so they surface in the
     client transcript only if the client logs them; absence is NOT proof of no
     compaction.
  2. Conversation size vs the proxy input budget: once the raw transcript text
     length far exceeds the budget, a proxy on the default/stale budget is
     compacting server-side on every request regardless of visible markers.
  3. Intent-repetition: assistant text-turn opening lines that repeatedly
     re-orient to the same fixed intent over a bounded trailing window while
     net tool progress is flat.

Usage: monitor_detect_stuck.py <transcript.jsonl> [window_turns] [budget]
"""
import json
import re
import sys
from collections import Counter

MARKER = "Context trimmed by local Huanxin proxy"

# The proxy injects a trim by REPLACING a whole tool turn with a single
# role:"user" message whose content is exactly this note (see compact_messages).
# Any other appearance of "Context trimmed..." — in a tool result, a source
# listing, or a conversation summary describing the proxy — is an echo, not a
# real compaction. Counting echoes produced phantom TRIM-COMPACTION verdicts on
# transcripts that had merely read the proxy source.
TRIM_NOTE = (
    "Context trimmed by local Huanxin proxy: an older tool-use turn was "
    "dropped to fit the window."
)


def is_trim_marker(d):
    """True only for a genuine proxy-inserted trim note message."""
    if d.get("type") != "user":
        return False
    c = event_content(d)
    if isinstance(c, str):
        return c.strip() == TRIM_NOTE
    if isinstance(c, list) and len(c) == 1 and isinstance(c[0], dict):
        return (c[0].get("type") == "text"
                and (c[0].get("text") or "").strip() == TRIM_NOTE)
    return False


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


def content_texts(blocks):
    """Every text-bearing string from a message.content structure (str/list/dict).

    Yields text-block "text", tool_result "content" (plain str or nested
    {"type": "text", "text": ...} blocks), and tool_use "input"
    (JSON-serialized), omitting structural keys (type, name, tool_use_id, id)
    so each string is counted exactly once — the old dict-walk double-counted
    "text" by yielding it and then re-walking the dict's values.
    """
    if isinstance(blocks, str):
        yield blocks
    elif isinstance(blocks, list):
        for b in blocks:
            yield from content_texts(b)
    elif isinstance(blocks, dict):
        t = blocks.get("text")
        if isinstance(t, str):
            yield t
        c = blocks.get("content")
        if isinstance(c, str):
            yield c
        if isinstance(c, (list, dict)):
            yield from content_texts(c)
        i = blocks.get("input")
        if isinstance(i, dict):
            yield json.dumps(i, ensure_ascii=False)


def event_content(d):
    """Return the content of a user/assistant event.

    Empirically verified: top-level "content" is always None for user/assistant
    events; the list/str lives at d["message"]["content"].
    """
    mc = d.get("message")
    if isinstance(mc, dict) and mc.get("content") is not None:
        return mc.get("content")
    return d.get("content")


def assistant_text(d):
    c = event_content(d)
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


def default_budget_for(events):
    """Proxy input budget implied by the session's model.

    Mirrors future_huanxin_future_proxy.py: DeepSeek-family turns get
    DEEPSEEK_DEFAULT_MAX_INPUT_CHARS (200000); GLM 5.2/5.3 get a window-sized
    budget (~window x 3.5 chars); everything else keeps the proxy-wide 24000.
    The old hard-coded 24000 made every large DeepSeek transcript read as
    "39x/171x over budget -> TRIM-COMPACTION" even when the live proxy was on
    the larger budget and compacting nothing.
    """
    model = ""
    for d in reversed(events):
        m = d.get("message")
        if isinstance(m, dict) and m.get("model"):
            model = str(m["model"]).lower()
            break
        if d.get("model"):
            model = str(d["model"]).lower()
            break
    if "deepseek" in model:
        return 200000
    if "glm" in model:
        return int(131072 * 3.5)
    return 24000


USAGE = "Usage: monitor_detect_stuck.py <transcript.jsonl> [window_turns] [budget]"


def main():
    if len(sys.argv) < 2:
        print(USAGE, file=sys.stderr)
        sys.exit(2)
    if sys.argv[1] in ("-h", "--help"):
        print(USAGE)
        return
    path = sys.argv[1]

    def int_arg(index, name):
        if len(sys.argv) <= index:
            return None
        try:
            value = int(sys.argv[index])
        except ValueError:
            print(f"monitor_detect_stuck: {name} must be a positive integer, "
                  f"got {sys.argv[index]!r}", file=sys.stderr)
            print(USAGE, file=sys.stderr)
            sys.exit(2)
        # Non-positive values silently corrupt the analysis rather than
        # erroring: window_turns=-5/0 makes turns[-window:] the whole
        # transcript (1380 turns instead of 30) and budget=-1 yields an
        # `infx` ratio and a bogus COMPACTION-EXPECTED verdict.
        if value <= 0:
            print(f"monitor_detect_stuck: {name} must be a positive integer, "
                  f"got {sys.argv[index]!r}", file=sys.stderr)
            print(USAGE, file=sys.stderr)
            sys.exit(2)
        return value

    window = int_arg(2, "window_turns")
    if window is None:
        window = 30
    try:
        events = load(path)
    except OSError as exc:
        print(f"monitor_detect_stuck: cannot read {path}: {exc}", file=sys.stderr)
        print(USAGE, file=sys.stderr)
        sys.exit(2)
    budget = int_arg(3, "budget")
    if budget is None:
        budget = default_budget_for(events)

    markers = []
    conv_chars = 0
    for d in events:
        if d.get("type") not in ("user", "assistant"):
            continue
        for t in content_texts(event_content(d)):
            conv_chars += len(t)
        if is_trim_marker(d):
            markers.append(d.get("timestamp", "")[:19])

    turns = []
    for d in events:
        if d.get("type") == "assistant":
            text = assistant_text(d)
            turns.append((d.get("timestamp", "")[:19], text))

    # The intent window must hold TURNS THAT SAID SOMETHING. Tool_use-only
    # assistant records carry no text, and they dominate real transcripts
    # (session 0150a472: 9886 assistant events but 1197 with prose; its last-30
    # window held 20 "<no-text>" slots). Counting them as window positions pads
    # the denominator so no genuine opening bucket can ever reach len(w)//2 and
    # STUCK-REORIENT is structurally unreachable -- 0 fires across 197 live
    # transcripts. Keep the raw span for reporting, but bucket and test
    # dominance over the text-bearing turns only.
    text_turns = [(ts, t) for ts, t in turns if t]
    w = text_turns[-window:]
    buckets = Counter(opening_bucket(t) for _, t in w)
    top = buckets.most_common(5)

    tools = Counter()
    results = 0
    err_kinds = Counter()
    # Progress must be measured over CONVERSATIONAL events. `system` records
    # (api_error retry storms from a dropped proxy connection) can fill the raw
    # tail completely: live sessions 9fc8e3a2/bc968f39/0f76eab9/35c08225 reported
    # "tool_result events in last 250: 0" and a STUCK-REORIENT verdict while
    # their last 250 conversational events held 74-94 tool results.
    tail = [d for d in events if d.get("type") in ("user", "assistant")][-250:]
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

    ratio = conv_chars / budget if budget > 0 else float("inf")
    print("trim markers (all time):", len(markers), "last:", markers[-3:] if markers else None)
    print("conversation text chars:", conv_chars, f"vs budget {budget} ({ratio:.1f}x)")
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
        print("VERDICT: TRIM-COMPACTION (markers present)")
    elif conv_chars > max(budget * 3, budget + 50_000):
        print("VERDICT: COMPACTION-EXPECTED "
              f"(conversation {conv_chars} chars >> budget {budget}; "
              "markers invisible client-side)")
    else:
        print("VERDICT: healthy")


if __name__ == "__main__":
    main()
