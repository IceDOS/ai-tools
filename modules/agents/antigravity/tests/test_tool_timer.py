import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent / "lib" / "terminal-title"))
import contextlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import tool_state
import tool_timer

BASE = 1_800_000_000.0


class TestToolTimerHook(unittest.TestCase):
    """The hook agy runs around every tool call: it answers JSON and records the call."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state_dir = Path(tmp.name)
        for patcher in (
            mock.patch("tool_state.STATE_DIR", self.state_dir),
            mock.patch("time.time", mock.Mock(return_value=BASE)),
        ):
            self.addCleanup(patcher.stop)
            patcher.start()

    def run_hook(self, event, payload):
        """Run the hook as agy does: the event in argv, the payload on stdin."""
        out = io.StringIO()
        stdin = io.StringIO(payload if isinstance(payload, str) else json.dumps(payload))
        argv = [event] if event is not None else []
        with mock.patch("sys.stdin", stdin), contextlib.redirect_stdout(out):
            code = tool_timer.main(argv)
        return code, out.getvalue()

    def start(self, call_id="toolu_01", name="run_command", conversation="c1", step=19):
        return self.run_hook(
            "PreToolUse",
            {
                "hookEventName": "PreToolUse",
                "conversationId": conversation,
                "stepIdx": step,
                "toolCall": {"id": call_id, "name": name, "args": {"CommandLine": "sleep 20"}},
            },
        )

    def test_pre_tool_use_records_the_call_and_asks(self):
        code, out = self.start()
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), {"decision": "ask"})
        self.assertEqual(
            tool_state.load("c1"),
            {"tool": "run_command", "start_ts": BASE, "id": "toolu_01", "step": 19, "pid": os.getppid()},
        )

    def pre(self, name="run_command", args=None, conversation="c1", call_id="toolu_02"):
        return self.run_hook(
            "PreToolUse",
            {
                "hookEventName": "PreToolUse",
                "conversationId": conversation,
                "stepIdx": 19,
                "toolCall": {"id": call_id, "name": name, "args": args or {}},
            },
        )

    def test_live_run_command_summary_is_the_detail_without_the_command(self):
        args = {
            "CommandLine": json.dumps("curl -H 'Authorization: x'"),
            "WaitMsBeforeAsync": "0",
            "toolSummary": json.dumps("Fetch status"),
        }
        code, out = self.pre(args=args)
        self.assertEqual((code, json.loads(out)), (0, {"decision": "ask"}))
        record = tool_state.load("c1")
        self.assertEqual(record["detail"], "Fetch status")
        raw = self.state_dir.joinpath("tools/c1.json").read_text()
        self.assertNotIn("Authorization", raw)
        self.assertNotIn("curl", raw)

    def test_run_command_without_summary_has_no_detail(self):
        self.pre(args={"CommandLine": json.dumps("true")})
        self.assertNotIn("detail", tool_state.load("c1"))

    def test_run_command_legacy_explanation_is_used_when_summary_is_absent(self):
        self.pre(args={"CommandLine": json.dumps("true"), "explanation": json.dumps("Legacy summary")})
        self.assertEqual(tool_state.load("c1")["detail"], "Legacy summary")

    def test_file_tools_store_only_the_base_name(self):
        cases = [
            ("read_file", {"Path": json.dumps("/a/b/c.ts")}, "c.ts"),
            ("write_file", {"Path": json.dumps("/a/b/d.py"), "Content": json.dumps("x")}, "d.py"),
            ("edit_file", {"Path": json.dumps("/a/b/e.md"), "Target": json.dumps("x"),
                           "Replacement": json.dumps("y")}, "e.md"),
            ("view_file", {"AbsolutePath": json.dumps("/a/b/legacy.ts")}, "legacy.ts"),
            ("write_to_file", {"TargetFile": json.dumps("/a/b/legacy2.py")}, "legacy2.py"),
        ]
        for idx, (name, args, expected) in enumerate(cases):
            with self.subTest(name=name):
                self.pre(name=name, args=args, conversation=f"c-{idx}")
                self.assertEqual(tool_state.load(f"c-{idx}")["detail"], expected)

    def test_removed_legacy_replace_tools_have_no_detail(self):
        for idx, name in enumerate(("replace_file_content", "multi_replace_file_content")):
            with self.subTest(name=name):
                self.pre(name=name, args={"TargetFile": json.dumps("/a/b/c.ts"),
                                          "Target": json.dumps("x")}, conversation=f"r-{idx}")
                self.assertNotIn("detail", tool_state.load(f"r-{idx}"))

    def test_mcp_call_has_no_detail_even_with_summary_like_arguments(self):
        args = {"ServerName": '"rlm_kernel"', "ToolName": '"ipython"',
                "Arguments": '{"code": "1"}',
                "description": json.dumps("should not show"),
                "toolSummary": json.dumps("should not show")}
        self.pre(name="call_mcp_tool", args=args)
        record = tool_state.load("c1")
        self.assertEqual(record["tool"], "rlm_kernel/ipython")
        self.assertNotIn("detail", record)

    def test_multiline_summary_becomes_one_line(self):
        self.pre(args={"CommandLine": json.dumps("true"),
                       "toolSummary": json.dumps("First line\n  second\tline")})
        self.assertEqual(tool_state.load("c1")["detail"], "First line second line")

    def test_long_summary_is_truncated_to_80_characters(self):
        self.pre(args={"CommandLine": json.dumps("true"), "toolSummary": json.dumps("x" * 100)})
        self.assertEqual(len(tool_state.load("c1")["detail"]), 80)

    def test_detail_build_failure_still_asks_and_records(self):
        with mock.patch("tool_state.detail_for", side_effect=RuntimeError("boom")):
            code, out = self.pre(args={"CommandLine": json.dumps("true"),
                                       "toolSummary": json.dumps("Fetch status")})
        self.assertEqual((code, json.loads(out)), (0, {"decision": "ask"}))
        record = tool_state.load("c1")
        self.assertEqual(record["tool"], "run_command")
        self.assertNotIn("detail", record)

    def test_tool_state_save_sanitizes_detail(self):
        tool_state.save("c1", "run_command", detail="  one\n two  ")
        self.assertEqual(tool_state.load("c1")["detail"], "one two")
        tool_state.save("c2", "run_command", detail="  \n  ")
        self.assertNotIn("detail", tool_state.load("c2"))

    def test_an_mcp_call_is_named_server_slash_tool(self):
        args = {"ServerName": '"rlm_kernel"', "ToolName": '"ipython"', "Arguments": '{"code": "1"}'}
        self.run_hook("PreToolUse", {"conversationId": "c1", "toolCall": {"name": "call_mcp_tool", "args": args}})
        self.assertEqual(tool_state.load("c1")["tool"], "rlm_kernel/ipython")
        self.run_hook("PreToolUse", {"conversationId": "c2", "toolCall": {"name": "call_mcp_tool", "args": {}}})
        self.assertEqual(tool_state.load("c2")["tool"], "call_mcp_tool")

    def test_the_event_also_comes_from_the_payload(self):
        code, _ = self.run_hook(
            None,
            {"hookEventName": "PreToolUse", "conversationId": "c1", "toolCall": {"name": "view_file"}},
        )
        self.assertEqual(code, 0)
        self.assertEqual(tool_state.load("c1")["tool"], "view_file")

    def test_post_tool_use_clears_the_call(self):
        self.start()
        self.run_hook("PostToolUse", {"conversationId": "c1", "toolCall": {"id": "toolu_01"}})
        self.assertIsNone(tool_state.load("c1"))

    def test_post_tool_use_keeps_a_newer_call(self):
        self.start(call_id="toolu_02")
        self.run_hook("PostToolUse", {"conversationId": "c1", "toolCall": {"id": "toolu_01"}})
        self.assertIsNotNone(tool_state.load("c1"))

    def test_stop_with_fully_idle_clears_the_call(self):
        self.start()
        self.run_hook("Stop", {"conversationId": "c1", "fullyIdle": True})
        self.assertIsNone(tool_state.load("c1"))

    def test_stop_while_async_tool_runs_keeps_the_call(self):
        self.start()
        self.run_hook("Stop", {"conversationId": "c1", "fullyIdle": False, "terminationReason": "NO_TOOL_CALL"})
        self.assertIsNotNone(tool_state.load("c1"))

    def test_stop_on_user_canceled_clears_the_call(self):
        self.start()
        self.run_hook("Stop", {"conversationId": "c1", "fullyIdle": False, "terminationReason": "USER_CANCELED"})
        self.assertIsNone(tool_state.load("c1"))

    def test_stop_on_error_clears_the_call(self):
        self.start()
        self.run_hook("Stop", {"conversationId": "c1", "fullyIdle": False, "terminationReason": "ERROR"})
        self.assertIsNone(tool_state.load("c1"))

    def test_stop_on_invocation_limit_clears_the_call(self):
        for reason in ("MAX_INVOCATIONS", "MAX_TOKEN_BUDGET_EXCEEDED"):
            with self.subTest(reason=reason):
                self.start()
                self.run_hook("Stop", {"conversationId": "c1", "fullyIdle": False, "terminationReason": reason})
                self.assertIsNone(tool_state.load("c1"))

    def test_a_payload_that_is_not_json_still_answers(self):
        code, out = self.run_hook("PreToolUse", "not json")
        self.assertEqual((code, json.loads(out)), (0, {"decision": "ask"}))
        self.assertFalse(self.state_dir.joinpath("tools").exists())

    def test_the_model_call_events_keep_the_call(self):
        """The invocation events fire while an async tool still runs, so only PostToolUse clears."""
        for event in ("PreInvocation", "PostInvocation"):
            with self.subTest(event=event):
                self.start()
                self.run_hook(event, {"hookEventName": event, "conversationId": "c1"})
                self.assertIsNotNone(tool_state.load("c1"))

    def test_an_unknown_event_records_nothing(self):
        self.start()
        self.run_hook("SessionStart", {"conversationId": "c2"})
        self.assertIsNone(tool_state.load("c2"))
        self.assertIsNotNone(tool_state.load("c1"))

    def test_a_call_without_a_conversation_records_nothing(self):
        self.run_hook("PreToolUse", {"toolCall": {"name": "run_command"}})
        self.assertFalse(self.state_dir.joinpath("tools").exists())

    def test_a_record_started_20_plus_min_ago_still_loads(self):
        tool_state.save("c1", "run_command", started=BASE - 1300)
        self.assertIsNotNone(tool_state.load("c1"))

    def test_dead_pid_drops_the_record(self):
        tool_state.save("c1", "run_command", started=BASE, pid=42)
        with mock.patch("tool_state.pid_alive", return_value=False):
            self.assertIsNone(tool_state.load("c1"))
        self.assertFalse(self.state_dir.joinpath("tools/c1.json").exists())

    def test_alive_pid_keeps_the_record(self):
        tool_state.save("c1", "run_command", started=BASE, pid=os.getpid())
        self.assertIsNotNone(tool_state.load("c1"))


if __name__ == "__main__":
    unittest.main()
