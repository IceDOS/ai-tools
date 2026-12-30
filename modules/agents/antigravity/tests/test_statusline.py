import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent / "lib" / "terminal-title"))
import json
import os
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import statusline
import terminal_title
import tool_state


class TestStatuslineQuota(unittest.TestCase):
    def test_merge_converts_reset_ts_dynamically(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            cache_file = tmp_path / "quota_cache.json"
            base_time = 1_800_000_000.0
            reset_ts = base_time + 3600.0
            cache_file.write_text(json.dumps({
                "ts": base_time,
                "account": "default",
                "quota": {
                    "gemini-5h": {
                        "remaining_fraction": 0.5,
                        "reset_time": "2027-01-15T09:00:00Z",
                        "reset_ts": reset_ts,
                        "reset_in_seconds": 3600.0,
                    }
                }
            }))
            payload = {}
            with mock.patch.dict(os.environ, {}, clear=True), \
                 mock.patch.object(statusline, "QUOTA_CACHE", cache_file), \
                 mock.patch.object(statusline, "QUOTA_LOCK", tmp_path / "quota_fetch.lock"), \
                 mock.patch("time.time", return_value=base_time + 40.0):
                statusline.maybe_refresh_quota(payload)

            q = payload["quota"]["gemini-5h"]
            self.assertEqual(q["remaining_fraction"], 0.5)
            self.assertEqual(q["reset_time"], "2027-01-15T09:00:00Z")
            self.assertAlmostEqual(q["reset_in_seconds"], 3560.0)
            self.assertEqual(payload["quota_account"], "default")

    def test_fetch_quota_records_and_caches(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            cache_file = tmp_path / "quota_cache.json"
            lock_file = tmp_path / "quota_fetch.lock"
            fake_quota_out = json.dumps({
                "command": {
                    "data": {
                        "groups": [{
                            "buckets": [{
                                "id": "gemini-5h",
                                "remaining_fraction": 0.75,
                                "reset_time": "2027-01-15T09:00:00Z",
                            }]
                        }]
                    }
                }
            })
            fake_proc = mock.Mock(returncode=0, stdout=fake_quota_out)
            recorded = []

            def fake_run(cmd, *args, **kwargs):
                if cmd[0] == "mock_agy":
                    return fake_proc
                if len(cmd) >= 2 and cmd[1] == "record":
                    recorded.append(json.loads(kwargs.get("input", "{}")))
                    return mock.Mock(returncode=0)
                return mock.Mock(returncode=0)

            with mock.patch.object(statusline, "CACHE_DIR", tmp_path), \
                 mock.patch.object(statusline, "QUOTA_CACHE", cache_file), \
                 mock.patch.object(statusline, "QUOTA_LOCK", lock_file), \
                 mock.patch("subprocess.run", side_effect=fake_run), \
                 mock.patch("time.time", return_value=1_800_000_000.0):
                code = statusline.fetch_quota(agy_bin="mock_agy")
                self.assertEqual(code, 0)

            cached = json.loads(cache_file.read_text())
            bucket = cached["quota"]["gemini-5h"]
            self.assertEqual(bucket["remaining_fraction"], 0.75)
            self.assertEqual(bucket["reset_time"], "2027-01-15T09:00:00Z")
            self.assertIn("reset_ts", bucket)
            self.assertTrue(len(recorded) > 0)

    def test_fetch_quota_pins_the_session_account(self):
        fake_quota_out = json.dumps({
            "command": {"data": {"groups": [{"buckets": [{
                "id": "gemini-5h",
                "remaining_fraction": 0.75,
                "reset_time": "2027-01-15T09:00:00Z",
            }]}]}}
        })
        for account, quota_account, pin in (("work", "work", True), (None, "default", False)):
            with self.subTest(account=account), tempfile.TemporaryDirectory() as tmp:
                tmp_path = Path(tmp)
                cache_file = tmp_path / "quota_cache.json"
                lock_file = tmp_path / "quota_fetch.lock"
                calls = []
                recorded = []

                def fake_run(cmd, *args, **kwargs):
                    calls.append((cmd, kwargs))
                    if cmd[0] == "mock_agy":
                        return mock.Mock(returncode=0, stdout=fake_quota_out)
                    if len(cmd) >= 2 and cmd[1] == "record":
                        recorded.append(json.loads(kwargs.get("input", "{}")))
                    return mock.Mock(returncode=0)

                environ = {} if account is None else {"AI_ACCOUNT": account}
                with mock.patch.dict(os.environ, environ, clear=True), \
                     mock.patch.object(statusline, "CACHE_DIR", tmp_path), \
                     mock.patch.object(statusline, "QUOTA_CACHE", cache_file), \
                     mock.patch.object(statusline, "QUOTA_LOCK", lock_file), \
                     mock.patch("subprocess.run", side_effect=fake_run), \
                     mock.patch("time.time", return_value=1_800_000_000.0):
                    code = statusline.fetch_quota(agy_bin="mock_agy")
                self.assertEqual(code, 0)

                agy_call = next(call for call in calls if call[0][0] == "mock_agy")
                self.assertEqual(agy_call[0], ["mock_agy", "usage", "--json"])
                if pin:
                    self.assertEqual(agy_call[1]["env"]["AI_ACCOUNT_ANTIGRAVITY"], "work")
                else:
                    self.assertNotIn("AI_ACCOUNT_ANTIGRAVITY", agy_call[1]["env"])
                cached = json.loads(cache_file.read_text())
                self.assertEqual(cached["account"], quota_account)
                self.assertEqual(recorded[0]["quota_account"], quota_account)

    def test_maybe_refresh_quota_ignores_an_unmatched_cache(self):
        for cached_account in (None, "other"):
            for lock_age, fetches in ((2, 0), (11, 1)):
                with self.subTest(cached_account=cached_account, lock_age=lock_age), \
                     tempfile.TemporaryDirectory() as tmp:
                    tmp_path = Path(tmp)
                    cache_file = tmp_path / "quota_cache.json"
                    lock_file = tmp_path / "quota_fetch.lock"
                    base_time = 1_800_000_000.0
                    cached = {
                        "ts": base_time,
                        "quota": {"gemini-5h": {"remaining_fraction": 0.5, "reset_ts": base_time + 3600.0}},
                    }
                    if cached_account is not None:
                        cached["account"] = cached_account
                    cache_file.write_text(json.dumps(cached))
                    lock_file.touch()
                    os.utime(lock_file, (base_time - lock_age, base_time - lock_age))
                    payload = {}
                    with mock.patch.dict(os.environ, {"AI_ACCOUNT": "work"}, clear=True), \
                         mock.patch.object(statusline, "CACHE_DIR", tmp_path), \
                         mock.patch.object(statusline, "QUOTA_CACHE", cache_file), \
                         mock.patch.object(statusline, "QUOTA_LOCK", lock_file), \
                         mock.patch("time.time", return_value=base_time), \
                         mock.patch("subprocess.Popen") as popen:
                        statusline.maybe_refresh_quota(payload)

                    self.assertNotIn("quota", payload)
                    self.assertNotIn("quota_account", payload)
                    self.assertEqual(popen.call_count, fetches)


class FakeTime:
    """Stands in for terminal_title's time module, so ticks do not sleep."""

    def __init__(self, start=0.0):
        self.now = start

    def monotonic(self):
        self.now += 0.1
        return self.now

    def sleep(self, seconds):
        pass

    def time(self):
        return self.now


class TestTerminalTitle(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.state_dir = self.dir / "state"
        tty = self.dir / "tty"
        tty.touch()
        self.tty = str(tty)
        self.patch("STATE_DIR", self.state_dir)
        self.patch("RELAY_ROOT", self.state_dir / "relay")
        self.patch("SUMMARIES", self.dir / "no-summaries.db")
        # the ticker reads the tool call the hook recorded from the same runtime dir
        tools = mock.patch("tool_state.STATE_DIR", self.state_dir)
        self.addCleanup(tools.stop)
        tools.start()

    def patch(self, name, value):
        patcher = mock.patch(f"terminal_title.{name}", value)
        self.addCleanup(patcher.stop)
        return patcher.start()

    def tick(self, state, alive=3):
        """Run one ticker to its end; return the titles it drew."""
        terminal_title.save(self.tty, state)
        titles = mock.Mock()
        self.patch("time", FakeTime())
        self.patch("emit", titles)
        self.patch("proc_stat", mock.Mock(side_effect=[("agy", 1)] * alive + [None] * 5))
        terminal_title.tick(self.tty)
        return [call.args[1] for call in titles.call_args_list]

    def test_title_text_prefers_the_name_the_user_gave(self):
        generated = self.patch("conversation_title", mock.Mock(return_value="Generated"))
        self.assertEqual(terminal_title.title_text({"name": "My task", "conversation": "c1"}), "My task")
        generated.assert_not_called()

    def test_title_text_falls_back_to_the_generated_title(self):
        self.patch("conversation_title", mock.Mock(return_value="Generated title"))
        self.assertEqual(terminal_title.title_text({"conversation": "c1"}), "Generated title")

    def test_title_text_falls_back_to_the_agent_name(self):
        self.patch("conversation_title", mock.Mock(return_value=""))
        self.assertEqual(terminal_title.title_text({}), "Antigravity")

    def test_title_text_prefers_name_then_topic_then_agy_title_then_the_db(self):
        self.patch("conversation_title", mock.Mock(return_value="Generated"))
        topic = {"conversation": "c1", "topic": "Rolling topic", "topic_conversation": "c1", "agy_title": "Agy title"}
        # claude-code's display name is final.
        self.assertEqual(terminal_title.title_text({**topic, "name": "My task"}), "My task")
        self.assertEqual(terminal_title.title_text(topic), "Rolling topic")
        # A topic from the conversation before a /resume is stale.
        self.assertEqual(terminal_title.title_text({**topic, "conversation": "c2"}), "Agy title")
        self.assertEqual(terminal_title.title_text({"conversation": "c1"}), "Generated")

    def prompt_hook(self, payload):
        self.patch("find_agy", mock.Mock(return_value=7))
        self.patch("tty_path", mock.Mock(return_value=self.tty))
        popen = self.patch("subprocess.Popen", mock.Mock())
        terminal_title.note_prompt(payload)
        return popen

    def test_prompt_hook_spawns_one_detached_worker_per_new_prompt(self):
        payload = {"lastUserInput": "fix the title", "conversationId": "c1"}
        popen = self.prompt_hook(payload)
        self.assertEqual(popen.call_args.args[0][2:], ["topic", self.tty])
        self.assertTrue(popen.call_args.kwargs["start_new_session"])
        state = terminal_title.load(self.tty)
        self.assertEqual((state["prompt"], state["prompt_conversation"]), ("fix the title", "c1"))
        # PreInvocation repeats per model step with the same prompt: no second worker.
        self.assertEqual(self.prompt_hook(payload).call_count, 0)
        self.assertEqual(self.prompt_hook({**payload, "lastUserInput": "now docs"}).call_count, 1)
        self.assertEqual(self.prompt_hook({"conversationId": "c1"}).call_count, 0)

    def test_agy_title_does_not_stop_the_topic(self):
        terminal_title.save(self.tty, {"agy": 7, "conversation": "c1", "agy_title": "Agy title"})
        self.assertEqual(self.prompt_hook({"lastUserInput": "fix the title", "conversationId": "c1"}).call_count, 1)
        self.patch("conversation_title", mock.Mock(return_value=""))
        terminal_title.save(self.tty, {"topic": "Title Fix", "topic_conversation": "c1"})
        self.assertEqual(terminal_title.title_text(terminal_title.load(self.tty)), "Title Fix")

    def status(self, conversation, title):
        self.patch("find_agy", mock.Mock(return_value=7))
        self.patch("tty_path", mock.Mock(return_value=self.tty))
        terminal_title.update({"conversation_id": conversation, "conversation_title": title}, start_ticker=False)
        return terminal_title.load(self.tty)

    def test_a_rename_after_a_topic_wins_and_stops_new_topics(self):
        self.patch("conversation_title", mock.Mock(return_value=""))
        self.status("c1", "Auto Title")
        terminal_title.save(self.tty, {"topic": "Rolling Topic", "topic_conversation": "c1"})
        self.assertEqual(terminal_title.title_text(terminal_title.load(self.tty)), "Rolling Topic")
        state = self.status("c1", "My Rename")
        self.assertEqual(state["agy_renamed"], "c1")
        self.assertEqual(terminal_title.title_text(state), "My Rename")
        self.assertEqual(self.prompt_hook({"lastUserInput": "another long prompt", "conversationId": "c1"}).call_count, 0)

    def test_the_auto_titles_first_appearance_is_not_a_rename(self):
        self.status("c1", None)
        state = self.status("c1", "Auto Title")
        self.assertNotIn("agy_renamed", state)
        state = self.status("c1", "Auto Title")
        self.assertNotIn("agy_renamed", state)

    def test_a_new_conversation_resets_the_rename(self):
        self.patch("conversation_title", mock.Mock(return_value=""))
        self.status("c1", "Auto Title")
        self.status("c1", "My Rename")
        # A different conversation's title is not a rename of c1's.
        state = self.status("c2", "Other Auto Title")
        self.assertEqual(state["agy_renamed"], "c1")
        terminal_title.save(self.tty, {"topic": "C2 Topic", "topic_conversation": "c2"})
        self.assertEqual(terminal_title.title_text(terminal_title.load(self.tty)), "C2 Topic")
        self.assertEqual(self.prompt_hook({"lastUserInput": "another long prompt", "conversationId": "c2"}).call_count, 1)

    def fake_generator(self, generate):
        module = mock.Mock(generate=generate)
        patcher = mock.patch.dict(sys.modules, {"agent_title": module})
        self.addCleanup(patcher.stop)
        patcher.start()
        return module

    def test_topic_worker_stores_the_topic_with_its_conversation(self):
        terminal_title.save(self.tty, {"agy": 7, "prompt": "fix it now", "prompt_conversation": "c1",
                                       "topic": "Old Topic", "topic_conversation": "c1"})
        module = self.fake_generator(mock.Mock(return_value="Title Fix"))
        terminal_title.refresh_topic(self.tty)
        module.generate.assert_called_once_with("fix it now", current="Old Topic")
        state = terminal_title.load(self.tty)
        self.assertEqual((state["topic"], state["topic_conversation"]), ("Title Fix", "c1"))

    def test_topic_worker_drops_a_stale_result(self):
        terminal_title.save(self.tty, {"agy": 7, "prompt": "first prompt here", "prompt_conversation": "c1"})

        def newer_prompt_lands(prompt, current=None):
            terminal_title.save(self.tty, {"prompt": "second prompt here"})
            return "First Topic"

        self.fake_generator(newer_prompt_lands)
        terminal_title.refresh_topic(self.tty)
        self.assertNotIn("topic", terminal_title.load(self.tty))

    def test_topic_worker_skips_without_the_generator(self):
        terminal_title.save(self.tty, {"agy": 7, "prompt": "fix it now", "topic": "Kept"})
        patcher = mock.patch.dict(sys.modules, {"agent_title": None})  # None makes import raise ImportError
        self.addCleanup(patcher.stop)
        patcher.start()
        terminal_title.refresh_topic(self.tty)
        self.assertEqual(terminal_title.load(self.tty)["topic"], "Kept")

    def test_topic_worker_keeps_the_title_when_generation_fails(self):
        terminal_title.save(self.tty, {"agy": 7, "prompt": "fix it now", "topic": "Kept"})
        self.fake_generator(mock.Mock(return_value=None))
        terminal_title.refresh_topic(self.tty)
        self.assertEqual(terminal_title.load(self.tty)["topic"], "Kept")

    def test_title_text_is_cut_to_the_title_width(self):
        text = terminal_title.title_text({"name": "x" * 200})
        self.assertEqual(len(text), terminal_title.TITLE_MAX)
        self.assertTrue(text.endswith("\u2026"))

    def summaries(self, rows):
        db = self.dir / "summaries.db"
        connection = sqlite3.connect(db)
        connection.execute("create table if not exists conversation_summaries (conversation_id primary key, title, preview)")
        connection.executemany("insert or replace into conversation_summaries values (?, ?, ?)", rows)
        connection.commit()
        connection.close()
        self.patch("SUMMARIES", db)

    def test_update_takes_agy_title_from_the_db_but_never_the_preview(self):
        self.summaries([("c1", "", "explain btrfs subvolumes")])
        self.assertIsNone(self.status("c1", None)["agy_title"])
        self.summaries([("c1", "Btrfs Subvolume Explanation", "explain btrfs subvolumes")])
        state = self.status("c1", None)
        self.assertEqual(state["agy_title"], "Btrfs Subvolume Explanation")
        self.assertNotIn("agy_renamed", state, "the generated title's first appearance is no rename")

    def test_a_rename_in_the_db_flips_agy_renamed(self):
        self.summaries([("c1", "Btrfs Subvolume Explanation", "p")])
        self.status("c1", None)
        self.summaries([("c1", "My Custom Title", "p")])
        state = self.status("c1", None)
        self.assertEqual(state["agy_renamed"], "c1")
        self.assertEqual(terminal_title.title_text({**state, "topic": "Topic", "topic_conversation": "c1"}), "My Custom Title")

    def test_conversation_title_reads_the_generated_title_then_the_first_prompt(self):
        db = self.dir / "summaries.db"
        connection = sqlite3.connect(db)
        connection.execute("create table conversation_summaries (conversation_id, title, preview)")
        connection.executemany(
            "insert into conversation_summaries values (?, ?, ?)",
            [("c1", "Generated title", "first prompt"), ("c2", "", "first prompt"), ("c3", "", "")],
        )
        connection.commit()
        connection.close()
        self.patch("SUMMARIES", db)
        self.assertEqual(terminal_title.conversation_title("c1"), "Generated title")
        self.assertEqual(terminal_title.conversation_title("c2"), "first prompt")
        self.assertEqual(terminal_title.conversation_title("c3"), "")
        self.assertEqual(terminal_title.conversation_title(None), "")

    def test_emit_writes_an_osc_zero_sequence(self):
        path = self.dir / "osc"
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_NOCTTY)
        terminal_title.emit(fd, "\u25b3 Antigravity")
        os.close(fd)
        self.assertEqual(path.read_bytes(), "\033]0;\u25b3 Antigravity\007".encode())

    def test_tick_cycles_the_working_glyphs(self):
        titles = self.tick({"agy": 7, "name": "Task", "working": True})
        self.assertEqual(titles, ["\u25b2 Task", "\u25b6 Task", "\u25bc Task", ""])

    def test_tick_shows_the_idle_glyph_once_and_clears_on_exit(self):
        titles = self.tick({"agy": 7, "name": "Task", "working": False})
        self.assertEqual(titles, ["\u25b3 Task", ""])

    def test_save_drops_state_left_by_a_previous_tty_owner(self):
        # pts numbers get reused; a dead owner's pid would make the ticker quit at once.
        terminal_title.save(self.tty, {"agent": 999, "agy": 999, "name": "Old"})
        terminal_title.save(self.tty, {"agy": 7, "working": False})
        self.assertEqual(terminal_title.load(self.tty), {"agy": 7, "working": False})
        terminal_title.save(self.tty, {"working": True})
        self.assertEqual(terminal_title.load(self.tty).get("agy"), 7)
        self.assertEqual(terminal_title.load(self.tty, owner=8), {})

    def test_tick_redraws_the_same_title_after_a_state_change(self):
        # Claude's SessionEnd on /resume clears the title, then SessionStart saves new state with the same text.
        terminal_title.save(self.tty, {"agy": 7, "name": "Task", "working": False})
        fake = FakeTime()
        fake.sleep = lambda _s: terminal_title.save(self.tty, {"conversation": "c2"})
        self.patch("time", fake)
        titles = mock.Mock()
        self.patch("emit", titles)
        self.patch("proc_stat", mock.Mock(side_effect=[("agy", 1)] * 3 + [None] * 5))
        terminal_title.tick(self.tty)
        self.assertEqual([c.args[1] for c in titles.call_args_list], ["\u25b3 Task", "\u25b3 Task", ""])

    def test_tick_keeps_the_timer_while_agy_reports_idle_mid_call(self):
        # agy redraws its status line only on state changes and reports "idle" while a long
        # tool still runs, so the record, not the agent state, decides the timer and glyph.
        # the record is fresh on tool_state's own clock and 7s old on the ticker's
        self.patch("tool_state.time", FakeTime(10.0))
        tool_state.save("c1", "run_command", "call-1", started=-7)
        titles = self.tick({"agy": 7, "name": "Task", "working": False, "conversation": "c1"})
        self.assertEqual(
            titles,
            [
                "\u25b2 Task \u00b7 \u23f1 run_command 7s",
                "\u25b6 Task \u00b7 \u23f1 run_command 7s",
                "\u25bc Task \u00b7 \u23f1 run_command 7s",
                "",
            ],
        )

    def test_tick_gives_up_when_another_ticker_holds_the_lock(self):
        terminal_title.save(self.tty, {"agy": 7, "name": "Task", "working": True})
        titles = self.patch("emit", mock.Mock())
        os.close(terminal_title.ticker_lock(self.tty))  # released: tick may run
        lock = terminal_title.ticker_lock(self.tty)
        self.addCleanup(os.close, lock)
        terminal_title.tick(self.tty)
        titles.assert_not_called()

    def test_update_saves_the_state_and_starts_one_ticker(self):
        self.patch("find_agy", mock.Mock(return_value=7))
        self.patch("tty_path", mock.Mock(return_value=self.tty))
        self.patch("time.time", mock.Mock(return_value=1000.0))
        popen = self.patch("subprocess.Popen", mock.Mock())
        terminal_title.update(
            {"agent_state": "working", "conversation_id": "c1", "conversation_title": "My task"}
        )
        self.assertEqual(
            terminal_title.load(self.tty),
            {"agy": 7, "conversation": "c1", "agy_title": "My task", "working": True, "turn_start": 1000.0, "banner": None},
        )
        self.assertEqual(popen.call_count, 1)
        self.assertEqual(popen.call_args.args[0][2:], ["tick", self.tty])
        self.assertTrue(popen.call_args.kwargs["start_new_session"])

        popen.reset_mock()
        lock = terminal_title.ticker_lock(self.tty)  # a ticker already runs
        self.addCleanup(os.close, lock)
        terminal_title.update({"agent_state": "idle"})
        popen.assert_not_called()

    def test_update_ignores_a_status_line_outside_agy(self):
        self.patch("find_agy", mock.Mock(return_value=None))
        popen = self.patch("subprocess.Popen", mock.Mock())
        terminal_title.update({"agent_state": "working"})
        popen.assert_not_called()
        self.assertFalse(self.state_dir.exists())


class TestProcStat(unittest.TestCase):
    def test_a_zombie_agy_counts_as_gone(self):
        def stat(text):
            with mock.patch.object(terminal_title.Path, "read_text", return_value=text):
                return terminal_title.proc_stat(1)

        self.assertEqual(stat("42 (agy) S 7 42 42 0"), ("agy", 7))
        self.assertIsNone(stat("42 (agy) Z 7 42 42 0"))


class TestTurnTimer(unittest.TestCase):
    def test_format_duration(self):
        cases = [
            (0, "0s"), (1, "1s"), (42, "42s"), (59, "59s"), (42.8, "42s"), (-5, "0s"),
            (60, "1m"), (77, "1m 17s"), (119, "1m 59s"), (120, "2m"), (3599, "59m 59s"),
            (3600, "1h"), (3720, "1h 2m"), (3725, "1h 2m"), (7200, "2h"), (7380, "2h 3m"),
        ]
        for val, expected in cases:
            with self.subTest(val=val):
                self.assertEqual(terminal_title.format_duration(val), expected)

    def test_format_time(self):
        from datetime import datetime

        cases = [
            (datetime(2026, 11, 18, 9, 49), "9:49 AM"),
            (datetime(2026, 11, 18, 21, 49), "9:49 PM"),
            (datetime(2026, 11, 18, 0, 0), "12:00 AM"),
            (datetime(2026, 11, 18, 12, 0), "12:00 PM"),
            (datetime(2026, 11, 18, 12, 5), "12:05 PM"),
            (datetime(2026, 11, 18, 23, 59), "11:59 PM"),
        ]
        for dt, expected in cases:
            with self.subTest(dt=dt):
                self.assertEqual(terminal_title.format_time(dt), expected)

    def test_compose_banner(self):
        from datetime import datetime

        at = datetime(2026, 11, 18, 21, 49)
        self.assertEqual(terminal_title.compose_banner(77, at), f"{terminal_title.IDLE_GLYPH} Worked for 1m 17s · done 9:49 PM")
        self.assertEqual(terminal_title.compose_banner(42, at), f"{terminal_title.IDLE_GLYPH} Worked for 42s · done 9:49 PM")
        self.assertEqual(terminal_title.compose_banner(3720, at), f"{terminal_title.IDLE_GLYPH} Worked for 1h 2m · done 9:49 PM")
        self.assertEqual(terminal_title.compose_banner(77, at, "★"), "★ Worked for 1m 17s · done 9:49 PM")


class TestTurnTransitions(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.state_dir = self.dir / "state"
        tty = self.dir / "tty"
        tty.touch()
        self.tty = str(tty)
        patcher = mock.patch("terminal_title.STATE_DIR", self.state_dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.patch("find_agy", 7)
        self.patch("tty_path", self.tty)
        self.patch("subprocess.Popen", mock.Mock())

    def patch(self, name, value):
        patcher = mock.patch(f"terminal_title.{name}", value if callable(value) else mock.Mock(return_value=value))
        self.addCleanup(patcher.stop)
        return patcher.start()

    def test_turn_lifecycle(self):
        from datetime import datetime

        fixed_dt = datetime(2026, 11, 18, 21, 49)
        self.patch("format_time", "9:49 PM")

        # 1. Idle -> Working
        time_mock = self.patch("time.time", 1000.0)
        banner = terminal_title.update({"agent_state": "working", "conversation_id": "c1"})
        self.assertIsNone(banner)
        state = terminal_title.load(self.tty)
        self.assertTrue(state["working"])
        self.assertEqual(state["turn_start"], 1000.0)
        self.assertIsNone(state["banner"])

        # 2. Mid-turn Working -> Working preserves turn_start
        time_mock.return_value = 1030.0
        banner = terminal_title.update({"agent_state": "working"})
        self.assertIsNone(banner)
        state = terminal_title.load(self.tty)
        self.assertEqual(state["turn_start"], 1000.0)

        # 3. Working -> Idle computes banner and clears turn_start
        time_mock.return_value = 1077.0  # 77s elapsed
        banner = terminal_title.update({"agent_state": "idle"})
        expected = f"{terminal_title.IDLE_GLYPH} Worked for 1m 17s · done 9:49 PM"
        self.assertEqual(banner, expected)
        state = terminal_title.load(self.tty)
        self.assertFalse(state["working"])
        self.assertIsNone(state["turn_start"])
        self.assertEqual(state["banner"], expected)

        # 4. Subsequent Idle -> Idle redraw retains banner
        time_mock.return_value = 1100.0
        banner = terminal_title.update({"agent_state": "idle"})
        self.assertEqual(banner, expected)
        state = terminal_title.load(self.tty)
        self.assertEqual(state["banner"], expected)

        # 5. Next turn start drops old banner
        time_mock.return_value = 1200.0
        banner = terminal_title.update({"agent_state": "working"})
        self.assertIsNone(banner)
        state = terminal_title.load(self.tty)
        self.assertTrue(state["working"])
        self.assertEqual(state["turn_start"], 1200.0)
        self.assertIsNone(state["banner"])

    def test_save_merges_extra_keys(self):
        terminal_title.save(self.tty, {"agy": 7, "custom_field": "preserved"})
        terminal_title.save(self.tty, {"working": True})
        loaded = terminal_title.load(self.tty)
        self.assertEqual(loaded["custom_field"], "preserved")
        self.assertTrue(loaded["working"])


def _tick_once(state, alive=3):
    """Run one ticker over a fake terminal to its end; return the titles it drew."""
    tmp = tempfile.TemporaryDirectory()
    tty = Path(tmp.name) / "tty"
    tty.touch()
    with mock.patch.object(terminal_title, "STATE_DIR", Path(tmp.name) / "state"), \
         mock.patch.object(terminal_title, "RELAY_ROOT", Path(tmp.name) / "relay"), \
         mock.patch.object(terminal_title, "time", FakeTime(BASE)), \
         mock.patch.object(terminal_title, "emit", mock.Mock()) as emit, \
         mock.patch.object(terminal_title, "proc_stat", mock.Mock(side_effect=[("agy", 1)] * alive + [None] * 5)):
        terminal_title.save(str(tty), state)
        terminal_title.tick(str(tty))
    tmp.cleanup()
    return [call.args[1] for call in emit.call_args_list]


BASE = 1_800_000_000.0


class TestToolTimer(unittest.TestCase):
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

    def test_format_duration_keeps_the_seconds_when_asked(self):
        cases = [
            (0, "0s"), (42, "42s"), (42.8, "42s"), (-5, "0s"),
            (60, "1m 0s"), (77, "1m 17s"), (240, "4m 0s"),
            (3600, "1h 0m 0s"), (3725, "1h 2m 5s"),
        ]
        for val, expected in cases:
            with self.subTest(val=val):
                self.assertEqual(terminal_title.format_duration(val, always_seconds=True), expected)

    def test_short_tool_drops_the_mcp_namespace(self):
        self.assertEqual(terminal_title.short_tool("run_command"), "run_command")
        self.assertEqual(terminal_title.short_tool("mcp__basic-memory__search"), "search")
        self.assertEqual(terminal_title.short_tool("mcp__kernel__ipython"), "ipython")
        self.assertEqual(terminal_title.short_tool(""), "")

    def test_tool_state_round_trip(self):
        tool_state.save("c1", "run_command", "toolu_01", 19, started=BASE - 5.0)
        record = tool_state.load("c1")
        self.assertEqual(
            record, {"tool": "run_command", "start_ts": BASE - 5.0, "id": "toolu_01", "step": 19}
        )

    def test_tool_state_clears(self):
        tool_state.save("c1", "run_command", started=BASE - 1.0)
        self.assertIsNotNone(tool_state.load("c1"))
        tool_state.clear("c1")
        self.assertIsNone(tool_state.load("c1"))

    def test_clear_keeps_a_newer_call(self):
        tool_state.save("c1", "run_command", "toolu_02", started=BASE - 1.0)
        tool_state.clear("c1", "toolu_01")
        self.assertIsNotNone(tool_state.load("c1"))
        tool_state.clear("c1", "toolu_02")
        self.assertIsNone(tool_state.load("c1"))

    def test_tool_state_ignores_a_call_without_a_conversation(self):
        tool_state.save(None, "run_command")
        tool_state.save("c1", "")
        self.assertFalse(self.state_dir.joinpath("tools").exists())

    def test_tool_timer_counts_up(self):
        tool_state.save("c1", "mcp__basic-memory__search", started=BASE)
        self.assertEqual(terminal_title.tool_timer("c1", now=BASE), "\u23f1 search 0s")
        self.assertEqual(terminal_title.tool_timer("c1", now=BASE + 46), "\u23f1 search 46s")
        self.assertEqual(terminal_title.tool_timer("c1", now=BASE + 240), "\u23f1 search 4m 0s")
        self.assertEqual(terminal_title.tool_timer("c2", now=BASE + 240), "")

    def test_compose_title_keeps_the_timer_visible(self):
        self.assertEqual(terminal_title.compose_title("\u25b3", "Task"), "\u25b3 Task")
        self.assertEqual(
            terminal_title.compose_title("\u25b2", "Task", "\u23f1 run_command 46s"),
            "\u25b2 Task \u00b7 \u23f1 run_command 46s",
        )
        long = terminal_title.compose_title("\u25b2", "x" * 200, "\u23f1 run_command 4m 0s")
        self.assertEqual(len(long), terminal_title.TITLE_MAX)
        self.assertTrue(long.endswith("\u00b7 \u23f1 run_command 4m 0s"))
        self.assertIn("\u2026", long)

    def test_tick_draws_the_running_tool_time(self):
        tool_state.save("c1", "run_command", started=BASE - 8.0)
        titles = _tick_once({"agy": 7, "name": "Task", "conversation": "c1", "working": True})
        self.assertEqual(
            titles,
            [
                "\u25b2 Task \u00b7 \u23f1 run_command 8s",
                "\u25b6 Task \u00b7 \u23f1 run_command 8s",
                "\u25bc Task \u00b7 \u23f1 run_command 8s",
                "",
            ],
        )

    def test_tick_hides_the_timer_once_the_call_ended(self):
        tool_state.save("c1", "run_command", started=BASE - 8.0)
        tool_state.clear("c1")
        titles = _tick_once(
            {"agy": 7, "name": "Task", "conversation": "c1", "working": True}, alive=2
        )
        self.assertEqual(titles, ["\u25b2 Task", "\u25b6 Task", ""])


class TestStatuslineOutput(unittest.TestCase):
    def test_output_combinations(self):
        import io

        def run_main(argv, banner, bar_text="BAR_OUTPUT"):
            out = io.StringIO()
            with mock.patch("statusline.read_payload", return_value={}), \
                 mock.patch("statusline.maybe_refresh_quota"), \
                 mock.patch("statusline.render", return_value=bar_text), \
                 mock.patch("terminal_title.update", return_value=banner), \
                 mock.patch("sys.stdout", out):
                statusline.main(argv)
            return out.getvalue()

        # Normal: banner above bar
        self.assertEqual(run_main([], "✻ Banner"), "✻ Banner\nBAR_OUTPUT\n")
        # No bar: banner only
        self.assertEqual(run_main(["--no-bar"], "✻ Banner"), "✻ Banner\n")
        # Normal without banner: bar only
        self.assertEqual(run_main([], None), "BAR_OUTPUT\n")
        # No bar without banner: nothing
        self.assertEqual(run_main(["--no-bar"], None), "")


if __name__ == "__main__":
    unittest.main()
