import io
import json
import sys
import tempfile
import types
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

    def pre_tool(self, tool_name, tool_input=None, call_id="t1"):
        self.run_hook("SessionStart", {"session_id": "s"})
        return self.run_hook("PreToolUse", {
            "session_id": "s",
            "tool_name": tool_name,
            "tool_input": tool_input or {},
            "tool_use_id": call_id,
        })

    def test_bash_description_is_stored_and_the_command_is_not(self):
        self.pre_tool("Bash", {"command": "curl -H 'Authorization: x'", "description": "Fetch status"})
        record = tool_state.load("s")
        self.assertEqual(record["detail"], "Fetch status")
        raw = Path(tool_state.path("s")).read_text()
        self.assertNotIn("Authorization", raw)
        self.assertNotIn("curl", raw)

    def test_bash_without_description_has_no_detail(self):
        self.pre_tool("Bash", {"command": "ls"})
        self.assertNotIn("detail", tool_state.load("s"))

    def test_read_stores_only_the_base_name(self):
        self.pre_tool("Read", {"file_path": "/a/b/c.ts"})
        self.assertEqual(tool_state.load("s")["detail"], "c.ts")

    def test_file_and_subagent_tool_tables(self):
        cases = [
            ("Edit", {"file_path": "/a/b/e.py"}, "e.py"),
            ("Write", {"file_path": "/a/b/w.md"}, "w.md"),
            ("NotebookEdit", {"notebook_path": "/a/b/n.ipynb"}, "n.ipynb"),
            ("Agent", {"description": "Explore code"}, "Explore code"),
            ("Task", {"description": "Run tests"}, "Run tests"),
        ]
        for idx, (name, args, expected) in enumerate(cases):
            with self.subTest(name=name):
                self.pre_tool(name, args, call_id=f"t{idx}")
                self.assertEqual(tool_state.load("s")["detail"], expected)

    def test_mcp_tool_with_description_has_no_detail(self):
        self.pre_tool("call_mcp_tool", {
            "ServerName": '"agent-relay"',
            "ToolName": '"send"',
            "description": "should not show",
            "toolSummary": "should not show",
        })
        record = tool_state.load("s")
        self.assertEqual(record["tool"], "agent-relay/send")
        self.assertNotIn("detail", record)
        self.assertNotIn("should not show", Path(tool_state.path("s")).read_text())

    def test_mcp_prefixed_tool_has_no_detail(self):
        self.pre_tool("mcp__agent-relay__send", {"description": "should not show"})
        self.assertNotIn("detail", tool_state.load("s"))

    def test_multiline_description_becomes_one_line(self):
        self.pre_tool("Bash", {"command": "true", "description": "First line\n  second   line"})
        self.assertEqual(tool_state.load("s")["detail"], "First line second line")

    def test_long_description_is_truncated_to_80_characters(self):
        self.pre_tool("Bash", {"command": "true", "description": "y" * 100})
        self.assertEqual(len(tool_state.load("s")["detail"]), 80)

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

    def test_a_prompt_clears_a_tool_record_left_by_an_interrupt(self):
        # An interrupted tool posts no exit hook, so the next prompt must drop its timer.
        self.run_hook("SessionStart", {"session_id": "s"})
        self.run_hook("PreToolUse", {"session_id": "s", "tool_name": "Bash", "tool_use_id": "t1"})
        self.assertEqual(tool_state.load("s").get("tool"), "Bash")
        self.run_hook("UserPromptSubmit", {"session_id": "s"})
        self.assertEqual(tool_state.load("s"), None)

    def test_stop_clears_a_tool_record_left_by_an_interrupt(self):
        self.run_hook("SessionStart", {"session_id": "s"})
        self.run_hook("PreToolUse", {"session_id": "s", "tool_name": "Bash", "tool_use_id": "t1"})
        self.run_hook("Stop", {"session_id": "s"})
        self.assertEqual(tool_state.load("s"), None)

    def test_an_interrupt_clears_the_tool_and_stops_the_glyph(self):
        # Esc fires Interrupt instead of the tool's exit hook and instead of Stop.
        self.run_hook("SessionStart", {"session_id": "s"})
        self.run_hook("PreToolUse", {"session_id": "s", "tool_name": "Bash", "tool_use_id": "t1"})
        state = self.run_hook("Interrupt", {"session_id": "s", "source": "user"})
        self.assertEqual(tool_state.load("s"), None)
        self.assertEqual(state.get("working"), False)

    def test_session_start_and_end_clear_a_tool_record_left_by_an_interrupt(self):
        for event in ("SessionStart", "SessionEnd"):
            self.run_hook("SessionStart", {"session_id": "s"})
            self.run_hook("PreToolUse", {"session_id": "s", "tool_name": "Bash", "tool_use_id": "t1"})
            with patch.object(terminal_title, "emit_to_tty"):
                self.run_hook(event, {"session_id": "s"})
            self.assertEqual(tool_state.load("s"), None, event)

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

    def run_topic(self, gen, prompt, result):
        # shortcut: stub until lib/terminal-title/agent_title.py lands; then patch its generate.
        stub = types.SimpleNamespace(generate=lambda p, current=None, timeout=20: result(p, current))
        with patch.dict(sys.modules, {"agent_title": stub}), patch("sys.stdin", io.StringIO(prompt)):
            tool_timer.main(["topic", self.TTY, "12345", str(gen)])
        return terminal_title.load(self.TTY)

    def test_a_prompt_spawns_a_detached_topic_worker_and_returns(self):
        self.run_hook("SessionStart", {"session_id": "s"})
        with patch("tool_timer.subprocess.Popen") as popen:
            state = self.run_hook("UserPromptSubmit", {"session_id": "s", "prompt": "fix the title"})
        argv = popen.call_args.args[0]
        self.assertEqual(argv[2:], ["topic", self.TTY, "12345", "1"])
        self.assertEqual(popen.call_args.kwargs["start_new_session"], True)
        self.assertEqual(state.get("topic_gen"), 1)

    def test_the_worker_gets_the_prompt_and_the_current_topic(self):
        self.run_hook("SessionStart", {"session_id": "s"})
        with patch("tool_timer.subprocess.Popen"):
            self.run_hook("UserPromptSubmit", {"session_id": "s", "prompt": "a"})
        seen = []
        state = self.run_topic(1, "fix the title", lambda p, cur: seen.append((p, cur)) or "Title fix")
        self.assertEqual(seen, [("fix the title", None)])
        self.assertEqual((state.get("topic"), state.get("name")), ("Title fix", "Title fix"))
        with patch("tool_timer.subprocess.Popen"):
            self.run_hook("UserPromptSubmit", {"session_id": "s", "prompt": "b"})
        self.run_topic(2, "now tests", lambda p, cur: seen.append((p, cur)) or "Tests")
        self.assertEqual(seen[-1], ("now tests", "Title fix"))

    def test_a_late_result_for_an_older_prompt_is_dropped(self):
        self.run_hook("SessionStart", {"session_id": "s"})
        with patch("tool_timer.subprocess.Popen"):
            self.run_hook("UserPromptSubmit", {"session_id": "s", "prompt": "old"})
            self.run_hook("UserPromptSubmit", {"session_id": "s", "prompt": "new"})
        self.run_topic(2, "new", lambda p, cur: "New topic")
        state = self.run_topic(1, "old", lambda p, cur: "Old topic")
        self.assertEqual((state.get("topic"), state.get("name")), ("New topic", "New topic"))

    def test_a_failed_generation_keeps_the_title(self):
        self.transcript.write_text(json.dumps({"type": "ai-title", "aiTitle": "AI"}) + "\n")
        with patch("tool_timer.subprocess.Popen"):
            self.run_hook("UserPromptSubmit", {"session_id": "s", "prompt": "x", "transcript_path": str(self.transcript)})
        state = self.run_topic(1, "x", lambda p, cur: None)
        self.assertEqual((state.get("topic"), state.get("name")), (None, "AI"))

    def test_without_the_generator_the_worker_leaves_the_title(self):
        terminal_title.save(self.TTY, {"agent": 12345, "topic_gen": 1, "name": "Kept"})
        # A None entry in sys.modules makes the import raise ImportError.
        with patch.dict(sys.modules, {"agent_title": None}), patch("sys.stdin", io.StringIO("x")):
            self.assertEqual(tool_timer.main(["topic", self.TTY, "12345", "1"]), 0)
        state = terminal_title.load(self.TTY)
        self.assertEqual((state.get("name"), state.get("topic")), ("Kept", None))

    def test_a_result_for_another_tty_owner_is_dropped(self):
        terminal_title.save(self.TTY, {"agent": 999, "topic_gen": 1, "name": "Other"})
        state = self.run_topic(1, "x", lambda p, cur: "Mine")
        self.assertEqual((state.get("agent"), state.get("name"), state.get("topic")), (999, "Other", None))

    def test_display_name_precedence(self):
        state = {"title_custom": "Renamed", "topic": "Topic", "title_ai": "AI"}
        self.assertEqual(tool_timer.display_name(state), "Renamed")
        del state["title_custom"]
        self.assertEqual(tool_timer.display_name(state), "Topic")
        del state["topic"]
        self.assertEqual(tool_timer.display_name(state), "AI")
        self.assertEqual(tool_timer.display_name({}), "")

    def test_an_unknown_event_prints_the_empty_hook_reply(self):
        with patch("sys.stdout", new=io.StringIO()) as out, patch("sys.stdin", new=io.StringIO("{}")):
            tool_timer.main(["Notification"])
        self.assertEqual(out.getvalue().strip(), "{}")


if __name__ == "__main__":
    unittest.main()
