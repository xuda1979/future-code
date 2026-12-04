"""Regression gate: the stuck-loop detector's marker scan reads the right
content path and sizes the conversation against the proxy input budget.

Context (2026-12-03 monitor audit): monitor_detect_stuck.py scanned
d.get("content") for "Context trimmed by local Huanxin proxy" markers, but
user/assistant events in the client transcript always have None at top level —
the list/str lives at d["message"]["content"]. Every live-session reading of
0 markers was therefore a false negative. Additionally, markers are injected
proxy-side into the upstream request body, so the client transcript can show 0
markers while the stale deployed proxy compacts a 4M-char conversation against
a 24000-char budget on every request; the conversation-size-vs-budget ratio is
the authoritative compaction signal.

Gate contract:
  - Markers embedded in message.content of user or assistant events are
    detected (the old top-level-content scan would report 0).
  - A conversation whose text length vastly exceeds the budget yields the
    COMPACTION-EXPECTED verdict even with no visible markers (mirrors the real
    live sessions: 185x-495x the 24000 budget).
  - A small conversation with no markers and healthy tool activity is healthy.
"""
import contextlib
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location(
    "monitor_detect_stuck", ROOT / "experiments" / "monitor_detect_stuck.py"
)
detector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(detector)

MARKER = "Context trimmed by local Huanxin proxy"


def write_transcript(events, path):
    with open(path, "w") as fh:
        for e in events:
            fh.write(json.dumps(e) + "\n")


def run_detector(path, argv_extra):
    """Run detector.main with a patched sys.argv; return captured stdout."""
    old_argv = sys.argv
    sys.argv = ["monitor_detect_stuck.py", path] + argv_extra
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            detector.main()
    finally:
        sys.argv = old_argv
    return buf.getvalue()


class DetectStuckTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.temp.cleanup()

    def path(self, name):
        return str(Path(self.temp.name) / name)

    def test_exact_trim_note_in_message_content_is_detected(self):
        """Old code scanned top-level d.get('content') (always None for
        user/assistant events) -> 0 markers. The fixed scan reads
        message.content and must find the exact proxy trim note."""
        events = [
            {
                "type": "user",
                "timestamp": "2026-12-03T09:00:00Z",
                "message": {"content": [{"type": "text", "text": detector.TRIM_NOTE}]},
            },
            {
                "type": "assistant",
                "timestamp": "2026-12-03T09:00:01Z",
                "message": {"content": [{"type": "text", "text": "Continuing."}]},
            },
        ]
        p = self.path("marker.jsonl")
        write_transcript(events, p)
        out = run_detector(p, [])
        self.assertIn("trim markers (all time): 1", out)
        self.assertIn("TRIM-COMPACTION", out)

    def test_echoed_marker_in_tool_result_is_not_counted(self):
        """A partial/embedded occurrence of the marker text — e.g. reading the
        proxy source or a docstring that quotes the note — is an echo, not a
        real compaction. It must NOT be counted (regression for the phantom
        TRIM-COMPACTION verdicts fixed in 8d7113b)."""
        events = [
            {
                "type": "user",
                "timestamp": "2026-12-03T09:00:00Z",
                "message": {
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": "toolu_1",
                            "content": 'note = "' + MARKER + ': ... dropped to fit the window."',
                        }
                    ]
                },
            },
            {
                "type": "assistant",
                "timestamp": "2026-12-03T09:00:01Z",
                "message": {"content": [{"type": "text", "text": "Read the proxy source."}]},
            },
        ]
        p = self.path("echo.jsonl")
        write_transcript(events, p)
        out = run_detector(p, ["30", "24000"])
        self.assertIn("trim markers (all time): 0", out)
        self.assertNotIn("TRIM-COMPACTION", out)

    def test_huge_conversation_without_markers_flags_compaction_expected(self):
        """A transcript of repeated tool turns whose aggregate text length is
        Nx the budget yields COMPACTION-EXPECTED (markers invisible
        client-side), mirroring the live sessions at 185x-495x."""
        events = []
        for i in range(20):
            events.append(
                {
                    "type": "user",
                    "timestamp": "2026-12-03T09:%02d:00Z" % i,
                    "message": {"content": [{"type": "tool_result", "tool_use_id": "u%d" % i, "content": "x" * 6000}]},
                }
            )
            events.append(
                {
                    "type": "assistant",
                    "timestamp": "2026-12-03T09:%02d:01Z" % i,
                    "message": {"content": [{"type": "text", "text": "Working on step %d." % i}]},
                }
            )
        p = self.path("big.jsonl")
        write_transcript(events, p)
        out = run_detector(p, ["30", "24000"])
        # 20 tool results * 6000 chars = 120000 chars >> 24000 budget
        self.assertIn("COMPACTION-EXPECTED", out)
        self.assertNotIn("VERDICT: healthy", out)

    def test_help_and_no_args_print_usage_instead_of_traceback(self):
        """Live-session 2f5506d6 ran `monitor_detect_stuck.py --help` and got a
        FileNotFoundError traceback (it tried to open '--help' as a transcript).
        -h/--help must print usage and exit 0; no args must print usage to
        stderr and exit 2; an unreadable path must not raise a raw OSError."""
        old_argv = sys.argv
        try:
            sys.argv = ["monitor_detect_stuck.py", "--help"]
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                detector.main()
            self.assertIn("Usage:", buf.getvalue())

            sys.argv = ["monitor_detect_stuck.py"]
            with contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as ctx:
                    detector.main()
            self.assertEqual(ctx.exception.code, 2)

            sys.argv = ["monitor_detect_stuck.py", self.path("absent.jsonl")]
            with contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as ctx:
                    detector.main()
            self.assertEqual(ctx.exception.code, 2)
        finally:
            sys.argv = old_argv

    def test_non_integer_args_print_usage_instead_of_valueerror(self):
        """A live session passed a non-numeric window/budget and got a raw
        ValueError traceback from int(). Both must print usage to stderr and
        exit 2 instead."""
        p = self.path("small.jsonl")
        write_transcript(
            [{"type": "assistant", "timestamp": "2026-12-04T09:00:00Z",
              "message": {"content": [{"type": "text", "text": "ok"}]}}],
            p,
        )
        old_argv = sys.argv
        try:
            for argv in (
                ["monitor_detect_stuck.py", p, "abc"],
                ["monitor_detect_stuck.py", p, "30", "abc"],
            ):
                sys.argv = argv
                err = io.StringIO()
                with contextlib.redirect_stderr(err):
                    with self.assertRaises(SystemExit) as ctx:
                        detector.main()
                self.assertEqual(ctx.exception.code, 2)
                self.assertIn("Usage:", err.getvalue())
        finally:
            sys.argv = old_argv

    def test_non_positive_args_print_usage_instead_of_corrupting_analysis(self):
        """window_turns=-5/0 makes turns[-window:] the whole transcript (on the
        real 3447c446 session: 1380 turns instead of 30) and budget=-1 yields
        an `infx` ratio plus a bogus COMPACTION-EXPECTED verdict. Non-positive
        arguments must be rejected like non-integers."""
        p = self.path("small-pos.jsonl")
        write_transcript(
            [{"type": "assistant", "timestamp": "2026-12-04T09:00:00Z",
              "message": {"content": [{"type": "text", "text": "ok"}]}}],
            p,
        )
        old_argv = sys.argv
        try:
            for argv in (
                ["monitor_detect_stuck.py", p, "0"],
                ["monitor_detect_stuck.py", p, "-5"],
                ["monitor_detect_stuck.py", p, "30", "0"],
                ["monitor_detect_stuck.py", p, "30", "-1"],
            ):
                sys.argv = argv
                err = io.StringIO()
                with contextlib.redirect_stderr(err):
                    with self.assertRaises(SystemExit) as ctx:
                        detector.main()
                self.assertEqual(ctx.exception.code, 2)
                self.assertIn("must be a positive integer", err.getvalue())
                self.assertIn("Usage:", err.getvalue())
        finally:
            sys.argv = old_argv

    def test_system_error_storm_in_tail_does_not_fake_stuck_verdict(self):
        """Live sessions 9fc8e3a2/bc968f39/0f76eab9/35c08225 ended with
        hundreds of `system` api_error retry records from a dropped proxy
        connection. The progress scan used the raw last 250 events, which were
        then ALL system records -> tool_result count 0 -> false STUCK-REORIENT
        on sessions whose last 250 conversational events had 74-94 tool
        results. Progress must be measured over user/assistant events."""
        events = []
        for i in range(10):
            events.append(
                {
                    "type": "user",
                    "timestamp": "2026-12-03T09:%02d:00Z" % i,
                    "message": {"content": [{"type": "tool_result", "tool_use_id": "u%d" % i, "content": "ok"}]},
                }
            )
            events.append(
                {
                    "type": "assistant",
                    "timestamp": "2026-12-03T09:%02d:01Z" % i,
                    "message": {
                        "content": [
                            {"type": "tool_use", "id": "t%d" % i, "name": "Bash", "input": {"command": "ls"}}
                        ]
                    },
                }
            )
        for i in range(400):
            events.append(
                {
                    "type": "system",
                    "subtype": "api_error",
                    "level": "error",
                    "timestamp": "2026-12-03T10:00:%02dZ" % (i % 60),
                    "cause": {"code": "ConnectionRefused", "path": "http://127.0.0.1:1/v1/messages"},
                }
            )
        p = self.path("error-storm.jsonl")
        write_transcript(events, p)
        out = run_detector(p, ["30", "24000"])
        self.assertIn("tool_result events in last 250: 10", out)
        self.assertNotIn("STUCK-REORIENT", out)

    def test_textless_assistant_turns_do_not_pad_the_intent_window(self):
        """Real transcripts interleave tool_use-only assistant records with prose
        turns: session 0150a472 has 9886 assistant events and only 1197 with
        text, and its last-30 window held 20 "<no-text>" slots. Bucketing every
        assistant record made the window denominator unreachable
        (len(w)//2) so STUCK-REORIENT could never fire -- 0 times across 197
        live transcripts. Here 12 prose turns repeat one intent with no tool
        results at all: pre-fix the 30-slot window held 18 textless slots and
        the 12 intents were only 40% of it; post-fix the intent bucket is the
        whole window and the verdict must fire."""
        events = []
        for i in range(12):
            events.append(
                {
                    "type": "assistant",
                    "timestamp": "2026-12-03T09:%02d:00Z" % i,
                    "message": {
                        "content": [
                            {"type": "text", "text": "I need to re-check the failing deploy step."}
                        ]
                    },
                }
            )
            events.append(
                {
                    "type": "assistant",
                    "timestamp": "2026-12-03T09:%02d:01Z" % i,
                    "message": {
                        "content": [
                            {"type": "tool_use", "id": "t%d" % i, "name": "Bash", "input": {"command": "ls"}}
                        ]
                    },
                }
            )
            events.append(
                {
                    "type": "assistant",
                    "timestamp": "2026-12-03T09:%02d:02Z" % i,
                    "message": {
                        "content": [
                            {"type": "tool_use", "id": "u%d" % i, "name": "Read", "input": {"file_path": "/x"}}
                        ]
                    },
                }
            )
        p = self.path("textless-padding.jsonl")
        write_transcript(events, p)
        out = run_detector(p, ["30", "24000"])
        self.assertIn("assistant text turns in window: 12", out)
        self.assertIn("STUCK-REORIENT", out)

    def test_small_productive_session_is_healthy(self):
        events = []
        for i in range(10):
            events.append(
                {
                    "type": "user",
                    "timestamp": "2026-12-03T09:%02d:00Z" % i,
                    "message": {"content": [{"type": "tool_result", "tool_use_id": "u%d" % i, "content": "ok"}]},
                }
            )
            events.append(
                {
                    "type": "assistant",
                    "timestamp": "2026-12-03T09:%02d:01Z" % i,
                    "message": {"content": [{"type": "text", "text": "Checked step %d." % i}]},
                }
            )
        p = self.path("small.jsonl")
        write_transcript(events, p)
        out = run_detector(p, ["30", "24000"])
        self.assertIn("VERDICT: healthy", out)


if __name__ == "__main__":
    unittest.main()
