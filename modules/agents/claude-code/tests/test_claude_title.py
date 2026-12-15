import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

_MODULE_DIR = Path(__file__).resolve().parent.parent
if str(_MODULE_DIR) not in sys.path:
    sys.path.insert(0, str(_MODULE_DIR))
_LIB_DIR = _MODULE_DIR.parent / "lib" / "terminal-title"
if str(_LIB_DIR) not in sys.path:
    sys.path.insert(0, str(_LIB_DIR))

import terminal_title
import tool_state
import tool_timer


class TranscriptTitleTest(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp_dir.cleanup)
        self.transcript = Path(self.tmp_dir.name) / "session.jsonl"

    def write(self, *records):
        with open(self.transcript, "a") as handle:
            for record in records:
                handle.write(json.dumps(record) + "\n")

    def test_custom_title_wins_over_the_generated_one(self):
        self.write({"type": "ai-title", "aiTitle": "AI Title"})
        self.write({"type": "custom-title", "customTitle": "My Title"})
        self.assertEqual(tool_timer.transcript_title(self.transcript, {}), "My Title")

    def test_ai_title_is_used_without_a_rename(self):
        self.write({"type": "ai-title", "aiTitle": "AI Title"})
        self.assertEqual(tool_timer.transcript_title(self.transcript, {}), "AI Title")

    def test_a_rescan_reads_only_the_appended_lines(self):
        # A long transcript is appended to all session long; each hook must not rescan it.
        self.write({"type": "ai-title", "aiTitle": "First"})
        state = {}
        self.assertEqual(tool_timer.transcript_title(self.transcript, state), "First")
        pos = state["transcript_pos"]
        self.write({"type": "custom-title", "customTitle": "Renamed"})
        with patch("tool_timer.open", wraps=open) as opened:
            self.assertEqual(tool_timer.transcript_title(self.transcript, state), "Renamed")
        self.assertEqual(state["transcript_pos"] > pos, True)
        self.assertEqual(opened.call_count, 1)

    def test_a_half_written_line_is_read_once_it_ends(self):
        with open(self.transcript, "w") as handle:
            handle.write('{"type": "ai-title", "aiTi')
        state = {}
        self.assertEqual(tool_timer.transcript_title(self.transcript, state), "")
        with open(self.transcript, "a") as handle:
            handle.write('tle": "Late"}\n')
        self.assertEqual(tool_timer.transcript_title(self.transcript, state), "Late")

    def test_a_truncated_transcript_is_read_from_the_start(self):
        # A resumed session can rewrite the file shorter, so the saved offset is dropped.
        self.write({"type": "ai-title", "aiTitle": "A rather long generated title"})
        state = {}
        tool_timer.transcript_title(self.transcript, state)
        self.transcript.write_text(json.dumps({"type": "ai-title", "aiTitle": "New"}) + "\n")
        self.assertEqual(tool_timer.transcript_title(self.transcript, state), "New")


class RelayIdTest(unittest.TestCase):
    def test_the_record_of_the_agent_pid_or_its_child_names_the_title(self):
        with tempfile.TemporaryDirectory() as root:
            (Path(root) / "sessions").mkdir()
            (Path(root) / "sessions/49bcd.json").write_text(json.dumps({"id": "49bcd", "pid": 4242}))
            (Path(root) / "sessions/broken.json").write_text("{")
            with patch.object(terminal_title, "RELAY_ROOT", Path(root)), \
                 patch.object(terminal_title, "proc_stat", lambda pid: ("x", 777) if pid == 4242 else None):
                self.assertEqual(terminal_title.relay_id(4242), "49bcd")
                self.assertEqual(terminal_title.relay_id(777), "49bcd")
                self.assertEqual(terminal_title.relay_id(5), "")
        self.assertEqual(
            terminal_title.compose_title("✻", terminal_title.with_relay("Fix it", "49bcd"), "⏱ Bash 2s"),
            "✻ 49bcd · Fix it · ⏱ Bash 2s",
        )
        self.assertEqual(terminal_title.with_relay("Fix it", ""), "Fix it")


class HookTest(unittest.TestCase):
    TTY = "/dev/pts/99"

    def setUp(self):
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp_dir.cleanup)
        self.state_dir = Path(self.tmp_dir.name) / "title_state"
        for target in (terminal_title, tool_state):
            patcher = patch.object(target, "STATE_DIR", self.state_dir)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.transcript = Path(self.tmp_dir.name) / "session.jsonl"
        self.transcript.write_text("")

        for name, value in (
            ("tty_path", self.TTY),
            ("find_agent", 12345),
        ):
            patcher = patch.object(terminal_title, name, return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)

        self.ticker = patch.object(terminal_title, "start_ticker")
        self.start_ticker = self.ticker.start()
        self.addCleanup(self.ticker.stop)

    def run_hook(self, event, payload, args=None):
        with patch("sys.stdin", io.StringIO(json.dumps(payload))), patch("sys.stdout", new=io.StringIO()):
            tool_timer.main([event] + (args or []))
        return terminal_title.load(self.TTY)

    def test_session_start_saves_the_title_and_starts_the_ticker(self):
        state = self.run_hook("SessionStart", {
            "session_id": "sess-1",
            "session_title": "Test Title",
            "transcript_path": str(self.transcript),
        })
        self.start_ticker.assert_called_once_with(self.TTY)
        self.assertEqual(state.get("conversation"), "sess-1")
        self.assertEqual(state.get("name"), "Test Title")
        self.assertEqual(state.get("working"), False)
        self.assertEqual(state.get("idle_glyph"), "✳")
        self.assertEqual(state.get("working_frames"), ["✶", "✷", "✸", "✹"])
        self.assertEqual(state.get("fallback"), "Claude Code")
        self.assertEqual(state.get("comm_names"), ["claude", ".claude-wrapped"])

    def test_cli_args_reach_the_state(self):
        state = self.run_hook("SessionStart", {"session_id": "s"}, [
            "--idle-glyph", "✦",
            "--working-glyphs", "1 2 3",
            "--fallback", "Custom Claude",
            "--comm-names", "claude_custom",
        ])
        self.assertEqual(state.get("idle_glyph"), "✦")
        self.assertEqual(state.get("working_frames"), ["1", "2", "3"])
        self.assertEqual(state.get("fallback"), "Custom Claude")
        self.assertEqual(state.get("comm_names"), ["claude_custom"])

    def test_a_prompt_marks_the_session_working(self):
        self.run_hook("SessionStart", {"session_id": "s"})
        state = self.run_hook("UserPromptSubmit", {"session_id": "s"})
        self.assertEqual(state.get("working"), True)

    def test_a_tool_call_is_recorded_and_timed(self):
        self.run_hook("SessionStart", {"session_id": "s"})
        state = self.run_hook("PreToolUse", {
            "session_id": "s",
            "tool_name": "Bash",
            "tool_use_id": "t1",
        })
        self.assertEqual(state.get("working"), True)
        self.assertEqual(tool_state.load("s").get("tool"), "Bash")
        self.run_hook("PostToolUse", {"session_id": "s", "tool_use_id": "t1"})
        self.assertEqual(tool_state.load("s"), None)

    def test_an_mcp_tool_shows_its_server(self):
        self.run_hook("SessionStart", {"session_id": "s"})
        self.run_hook("PreToolUse", {
            "session_id": "s",
            "tool_name": "call_mcp_tool",
            "tool_input": {"ServerName": '"agent-relay"', "ToolName": '"send"'},
            "tool_use_id": "t1",
        })
        self.assertEqual(tool_state.load("s").get("tool"), "agent-relay/send")

    def test_a_failed_tool_clears_the_timer(self):
        self.run_hook("SessionStart", {"session_id": "s"})
        self.run_hook("PreToolUse", {"session_id": "s", "tool_name": "Bash", "tool_use_id": "t1"})
        self.run_hook("PostToolUseFailure", {"session_id": "s", "tool_use_id": "t1"})
        self.assertEqual(tool_state.load("s"), None)

    def test_stop_returns_the_title_to_idle(self):
        self.run_hook("SessionStart", {"session_id": "s"})
        self.run_hook("UserPromptSubmit", {"session_id": "s"})
        state = self.run_hook("Stop", {"session_id": "s"})
        self.assertEqual(state.get("working"), False)

    def test_session_end_clears_the_title(self):
        self.run_hook("SessionStart", {"session_id": "s"})
        with patch.object(terminal_title, "emit_to_tty") as emit:
            self.run_hook("SessionEnd", {"session_id": "s"})
        emit.assert_called_once_with(self.TTY, "")

    def test_the_title_comes_from_the_transcript(self):
        self.transcript.write_text(json.dumps({"type": "ai-title", "aiTitle": "Fix the title"}) + "\n")
        state = self.run_hook("SessionStart", {
            "session_id": "s",
            "transcript_path": str(self.transcript),
        })
        self.assertEqual(state.get("name"), "Fix the title")

    def test_an_unknown_event_prints_the_empty_hook_reply(self):
        with patch("sys.stdout", new=io.StringIO()) as out, patch("sys.stdin", new=io.StringIO("{}")):
            tool_timer.main(["Notification"])
        self.assertEqual(out.getvalue().strip(), "{}")


if __name__ == "__main__":
    unittest.main()
