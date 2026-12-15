import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import agent_title as at


class FakePopen:
    """Stands in for pi: replies[model] is (exit, stdout, stderr) or "timeout"."""

    replies = {}
    calls = []
    killed = []

    def __init__(self, cmd, **kwargs):
        self.cmd, self.kwargs = cmd, kwargs
        self.pid = 4242
        self.model = cmd[cmd.index("--model") + 1].split("/", 1)[1]
        self.returncode = None
        FakePopen.calls.append(self)

    def communicate(self, request=None, timeout=None):
        if request is not None:
            self.request = request
        reply = FakePopen.replies[self.model]
        if reply == "timeout" and request is not None:
            raise subprocess.TimeoutExpired(self.cmd, timeout or 0)
        if reply == "timeout":
            return "", ""
        self.returncode = reply[0]
        return reply[1], reply[2]


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        (self.dir / "opencode-free").mkdir()
        models = [{"id": "alpha"}, {"id": "beta"}, {"id": "gamma"}]
        (self.dir / "opencode-free" / "models.json").write_text(json.dumps({"fetchedAt": 1, "models": models}))
        for patcher in (
            mock.patch.dict(os.environ, {"PI_CODING_AGENT_DIR": str(self.dir)}),
            mock.patch.object(at, "_RAW_PI", "/fake/pi"),
            mock.patch.object(at, "_RAW_EXTENSION", "/fake/opencode-free.ts"),
            mock.patch.object(at, "_RAW_HOOK", "/fake/rate-limit-hook.ts"),
            mock.patch.object(at.subprocess, "Popen", FakePopen),
            mock.patch.object(at.os, "killpg", side_effect=lambda pid, sig: FakePopen.killed.append(pid)),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        FakePopen.calls, FakePopen.killed = [], []

    def run_with(self, replies, prompt="fix the wifi driver crash on resume", current=None, timeout=20):
        FakePopen.replies = replies
        return at.generate(prompt, current, timeout)

    def models(self):
        return [c.model for c in FakePopen.calls]


class TestTitles(Base):
    def test_short_prompt_keeps_current(self):
        self.assertEqual(self.run_with({}, prompt="yes", current="Fix wifi driver"), "Fix wifi driver")
        self.assertEqual(self.run_with({}, prompt="", current="Fix wifi driver"), "Fix wifi driver")
        self.assertEqual(FakePopen.calls, [])

    def test_first_request_is_wrapped_never_bare(self):
        # Same text as pi's topicRequest; a bare prompt got answered instead of titled.
        self.assertEqual(at.topic_request("first prompt", None),
                         "Latest message: first prompt\n\nTitle the conversation this message starts.")
        self.assertTrue(at.topic_request("next", "Old").startswith("Current title: Old\nLatest message: next\n"))

    def test_short_prompt_without_current_is_titled(self):
        self.assertEqual(self.run_with({"alpha": (0, "Greeting\n", "")}, prompt="hi"), "Greeting")

    def test_normalize(self):
        self.assertEqual(at.normalize_topic('\n  "## Fix the WiFi  driver."\nmore'), "Fix the WiFi driver")
        self.assertIsNone(at.normalize_topic(" \n\"...\""))
        long = at.normalize_topic("word " * 40) or ""
        self.assertLessEqual(len(long), 80)
        self.assertTrue(long.endswith("…"))

    def test_tool_call_markup_is_not_a_title(self):
        # Shapes a free model really answered the title request with (a relay_rename call, a
        # shell call): markup must never become the title.
        shapes = [
            "<tool_call>relay_rename IniFix</arg_value></tool_call><tool_call>shell<arg_key>"
            "<tool_call>shell</arg_value></tool_call>",
            "<tool_call>exec<arg_key>bash<arg_key>command</arg_key>"
            "<arg_value>ls / ; echo ---</arg_value></tool_call>",
            "<tool_call>bash<arg_key>command</arg_key><arg_value>pwd; ls -la</arg_value></tool_call>",
        ]
        for shape in shapes:
            self.assertIsNone(at.normalize_topic(shape), shape)
        self.assertEqual(at.normalize_topic("\n\n" + shapes[2] + "\nFix the ini save"), "Fix the ini save")
        self.assertEqual(at.normalize_topic("Fix <div> layout"), "Fix <div> layout")

    def test_markup_reply_falls_through_to_next_model(self):
        title = self.run_with({
            "alpha": (0, "<tool_call>bash<arg_key>command</arg_key></tool_call>\n", ""),
            "beta": (0, "Markup Guard", ""),
        })
        self.assertEqual(title, "Markup Guard")
        self.assertEqual(self.models(), ["alpha", "beta"])

    def test_pi_command(self):
        title = self.run_with({"alpha": (0, "Fix wifi resume crash\n", "")}, current="Old title")
        self.assertEqual(title, "Fix wifi resume crash")
        call = FakePopen.calls[0]
        cmd = call.cmd
        self.assertEqual(cmd[:2], ["/fake/pi", "-p"])
        self.assertEqual(cmd[cmd.index("-e") + 1], "/fake/opencode-free.ts")
        self.assertEqual(cmd[cmd.index("--system-prompt") + 1], at.TOPIC_SYSTEM)
        self.assertEqual(cmd[cmd.index("--append-system-prompt") + 1], "")
        self.assertEqual(cmd[cmd.index("--thinking") + 1], "off")
        for flag in ("--no-session", "-nt", "--no-mcp", "-ne", "-nc"):
            self.assertIn(flag, cmd)
        extensions = [cmd[i + 1] for i, arg in enumerate(cmd) if arg == "-e"]
        self.assertEqual(extensions, ["/fake/opencode-free.ts", "/fake/rate-limit-hook.ts"])
        self.assertIn("Current title: Old title", call.request)
        self.assertTrue(call.kwargs["start_new_session"])
        self.assertEqual(call.kwargs["env"]["PI_OPENCODE_FREE_CATALOG_TTL_MS"], "999999999999")

    def test_unsubstituted_hook_is_not_loaded(self):
        with mock.patch.object(at, "_RAW_HOOK", "@rateLimitHookExtension@"):
            self.run_with({"alpha": (0, "Fix wifi\n", "")})
        self.assertNotIn("rate-limit-hook", " ".join(FakePopen.calls[0].cmd))

    def test_falls_through_to_next_model(self):
        title = self.run_with({"alpha": (1, "", "429 FreeUsageLimitError"), "beta": (0, "Wifi resume crash", "")})
        self.assertEqual(title, "Wifi resume crash")
        self.assertEqual(self.models(), ["alpha", "beta"])

    def test_empty_output_falls_through(self):
        title = self.run_with({"alpha": (0, "  \n", ""), "beta": (0, "Second model", "")})
        self.assertEqual(title, "Second model")

    def test_tries_at_most_two_models(self):
        title = self.run_with({"alpha": (1, "", "x"), "beta": (1, "", "y"), "gamma": (0, "Never asked", "")})
        self.assertIsNone(title)
        self.assertEqual(self.models(), ["alpha", "beta"])

    def test_timeout_kills_process_group(self):
        title = self.run_with({"alpha": "timeout", "beta": (0, "Ok", "")})
        self.assertEqual(title, "Ok")
        self.assertEqual(FakePopen.killed, [4242])

    def test_missing_pi_or_extension_is_none(self):
        with mock.patch.object(at, "_RAW_PI", "@piBin@"), mock.patch.object(at.shutil, "which", return_value=None):
            self.assertIsNone(self.run_with({"alpha": (0, "T", "")}))
        with mock.patch.object(at, "_RAW_EXTENSION", "@opencodeFreeExtension@"), \
                mock.patch.dict(os.environ, {"XDG_DATA_HOME": str(self.dir)}):
            self.assertIsNone(self.run_with({"alpha": (0, "T", "")}))
        self.assertEqual(FakePopen.calls, [])

    def test_no_catalog_is_none(self):
        (self.dir / "opencode-free" / "models.json").unlink()
        self.assertIsNone(self.run_with({}))

    def test_popen_failure_is_none(self):
        with mock.patch.object(at.subprocess, "Popen", side_effect=OSError("no such file")):
            self.assertIsNone(self.run_with({}))

    def test_debug_goes_to_stderr_with_key_redacted(self):
        err = io.StringIO()
        env = {"AGENT_TITLE_DEBUG": "1", "PI_OPENCODE_FREE_API_KEY": "k-secret"}
        with mock.patch.dict(os.environ, env), mock.patch("sys.stderr", err):
            self.run_with({"alpha": (1, "", "401 bad key k-secret"), "beta": (0, "Ok", "")})
        lines = err.getvalue().splitlines()
        self.assertIn("model=alpha exit=1", lines[0])
        self.assertNotIn("k-secret", lines[0])
        self.assertIn("<redacted>", lines[0])
        self.assertIn("model=beta exit=0", lines[1])

    def test_debug_off_is_silent(self):
        err = io.StringIO()
        with mock.patch("sys.stderr", err):
            self.run_with({"alpha": (1, "", "x"), "beta": (0, "Ok", "")})
        self.assertEqual(err.getvalue(), "")

    def test_cli_exit_codes(self):
        with mock.patch.object(at, "generate", return_value=None), mock.patch("sys.stdin", io.StringIO("x")):
            self.assertEqual(at.main([]), 1)
        out = io.StringIO()
        with mock.patch.object(at, "generate", return_value="A title"), mock.patch("sys.stdin", io.StringIO("x")), \
                mock.patch("sys.stdout", out):
            self.assertEqual(at.main(["--current", "c", "--timeout", "5"]), 0)
        self.assertEqual(out.getvalue(), "A title\n")


if __name__ == "__main__":
    unittest.main()
