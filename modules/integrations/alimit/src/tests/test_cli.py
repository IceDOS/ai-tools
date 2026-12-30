import io
import json
import os
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from alimit import cli, config, rates, store

RESET = "2026-08-11T21:00:00+00:00"
SCOPED_OPUS = config.WEEKLY_SCOPED_PREFIX + "claude_opus_4.5"
SCOPED_FABLE = config.WEEKLY_SCOPED_PREFIX + "fable"
SCOPED_SONNET = config.WEEKLY_SCOPED_PREFIX + "claude_sonnet_4.5"


def _window(w):
    return {w: {"util": 5.0, "resets_at": RESET}}


class TestCollect(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.con = store.connect(Path(self.tmp.name) / "u.db")
        self._retire = config.WEEKLY_SCOPED_RETIRE_DAYS

    def tearDown(self):
        config.WEEKLY_SCOPED_RETIRE_DAYS = self._retire
        self.con.close()
        self.tmp.cleanup()

    def test_orders_main_then_scoped_by_name(self):
        store.record(self.con, 1000, _window("seven_day"), "poll")
        store.record(self.con, 1000, _window("five_hour"), "poll")
        store.record(self.con, 1000, _window(SCOPED_FABLE), "poll")
        store.record(self.con, 1000, _window(SCOPED_OPUS), "poll")
        got = [r.window for r in cli.collect(self.con, 5000)]
        self.assertEqual(
            got, ["five_hour", "seven_day", SCOPED_OPUS, SCOPED_FABLE],
        )

    def test_drops_unrelated_present_windows(self):
        store.record(self.con, 1000, _window("nimbus_quill"), "poll")
        store.record(self.con, 1000, _window("five_hour"), "poll")
        got = [r.window for r in cli.collect(self.con, 5000)]
        self.assertEqual(got, ["five_hour"])

    def test_prunes_retired_scoped_windows(self):
        config.WEEKLY_SCOPED_RETIRE_DAYS = 30
        now = 1_000_000
        retired = now - 40 * 86_400_000
        active = now - 5 * 86_400_000
        store.record(self.con, retired, _window(SCOPED_FABLE), "poll")
        store.record(self.con, active, _window(SCOPED_SONNET), "poll")
        got = [r.window for r in cli.collect(self.con, now)]
        self.assertEqual(got, [SCOPED_SONNET])

    def test_weekly_carries_exchange(self):
        h = 3_600_000
        weekly_reset = "2999-01-01T00:00:00+00:00"
        for ts, fh, wk in ((0, 0.0, 10.0), (h, 20.0, 12.0), (2 * h, 40.0, 14.0)):
            store.record(self.con, ts, {"five_hour": {"util": fh, "resets_at": weekly_reset},
                                        "seven_day": {"util": wk, "resets_at": weekly_reset}}, "poll")
        got = {r.window: r for r in cli.collect(self.con, 2 * h)}
        self.assertAlmostEqual(got["seven_day"].exchange, 10.0)
        self.assertIsNone(got["five_hour"].exchange)
        self.assertAlmostEqual(cli.cross_metric(list(got.values()))["session_pct_per_weekly_pct"], 10.0)

    def test_no_exchange_once_short_window_stops_reporting(self):
        h = 3_600_000
        short_reset = "1970-01-01T05:00:00+00:00"
        weekly_reset = "2999-01-01T00:00:00+00:00"
        for ts, fh, wk in ((0, 0.0, 10.0), (h, 20.0, 12.0), (2 * h, 40.0, 14.0)):
            store.record(self.con, ts, {"five_hour": {"util": fh, "resets_at": short_reset},
                                        "seven_day": {"util": wk, "resets_at": weekly_reset}}, "poll")
        store.record(self.con, 24 * h, {"seven_day": {"util": 20.0, "resets_at": weekly_reset}}, "poll")
        got = {r.window: r for r in cli.collect(self.con, 24 * h)}
        self.assertIsNone(got["seven_day"].exchange)
        self.assertIsNone(cli.cross_metric(list(got.values())))

    def test_provider_weekly_is_paced(self):
        h = 3_600_000
        reset = "1970-01-08T00:00:00+00:00"  # opened at t=0
        store.record(self.con, 23 * h, {"antigravity/gemini-weekly": {"util": 20.0, "resets_at": reset}}, "statusline")
        store.record(self.con, 24 * h, {"antigravity/gemini-weekly": {"util": 24.0, "resets_at": reset}}, "statusline")
        (r,) = cli.collect(self.con, 24 * h)
        self.assertAlmostEqual(r.per_day, 24.0)

    def test_prune_disabled_at_zero(self):
        config.WEEKLY_SCOPED_RETIRE_DAYS = 0
        now = 1_000_000
        retired = now - 40 * 86_400_000
        store.record(self.con, retired, _window(SCOPED_FABLE), "poll")
        got = [r.window for r in cli.collect(self.con, now)]
        self.assertEqual(got, [SCOPED_FABLE])


class TestRenderJson(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.con = store.connect(Path(self.tmp.name) / "u.db")

    def tearDown(self):
        self.con.close()
        self.tmp.cleanup()

    def test_emits_label_and_short_label(self):
        store.record(self.con, 1000, _window("five_hour"), "poll")
        store.record(self.con, 1000, _window(SCOPED_FABLE), "poll")
        rlist = cli.collect(self.con, 5000)
        payload = json.loads(cli.render_json(rlist, 5000))
        by = {w["window"]: w for w in payload["windows"]}
        self.assertEqual(by["five_hour"]["label"], "5-hour")
        self.assertEqual(by["five_hour"]["short_label"], "5h")
        self.assertEqual(by[SCOPED_FABLE]["label"], "week · Fable")
        self.assertEqual(by[SCOPED_FABLE]["short_label"], "Fab")


class TestCmdStatusline(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.con = store.connect(Path(self.tmp.name) / "u.db")
        self.relay_root = Path(self.tmp.name) / "relay"
        # In a Nix build the parent is PID 1, which _ancestors skips.
        ancestors = mock.patch("alimit.relay._ancestors", lambda pid: [pid])
        ancestors.start()
        self.addCleanup(ancestors.stop)
        self.env = mock.patch.dict(os.environ, {"AGENT_RELAY_ROOT": str(self.relay_root)})
        self.env.start()
        self.addCleanup(self.env.stop)

    def tearDown(self):
        self.con.close()
        self.tmp.cleanup()

    def write_session(self, rid="3f2a9"):
        d = self.relay_root / "sessions"
        d.mkdir(parents=True, exist_ok=True)
        (d / f"{rid}.json").write_text(json.dumps({"id": rid, "kind": "claude", "pid": os.getppid()}))

    def run_statusline(self, payload, agent="claude", live_time=1_700_000_000.0):
        out = io.StringIO()
        with mock.patch.object(cli.store, "connect", return_value=self.con), \
             mock.patch.object(cli, "_now_ms", return_value=1_800_000_000_000), \
             mock.patch.object(cli, "_git", return_value=None), \
             mock.patch.object(cli, "_auto_compact_window", return_value=None), \
             mock.patch.object(cli.relay.time, "time", return_value=live_time), \
             mock.patch.object(cli.sys, "stdin", io.StringIO(json.dumps(payload))), \
             mock.patch.object(cli.sys, "stdout", out):
            code = cli.main(["statusline", "--agent", agent])
        return code, out.getvalue()

    def test_records_live_windows_and_skips_reset_ones(self):
        now_s = 2_000_000_000
        payload = {
            "workspace": {"current_dir": "/tmp"},
            "rate_limits": {
                "five_hour": {"used_percentage": 31, "resets_at": now_s + 3600},
                "seven_day": {"used_percentage": 74, "resets_at": now_s - 60},
            },
        }
        out = io.StringIO()
        with mock.patch.object(cli.store, "connect", return_value=self.con), \
             mock.patch.object(cli, "_now_ms", return_value=now_s * 1000), \
             mock.patch.object(cli, "_git", return_value=None), \
             mock.patch.object(cli.sys, "stdin", io.StringIO(json.dumps(payload))), \
             mock.patch.object(cli.sys, "stdout", out):
            cli.main(["statusline"])
        self.assertEqual(store.windows_present(self.con), ["five_hour"])
        self.assertIn("5h", out.getvalue())
        self.assertIn("31%", out.getvalue())

    def test_statusline_writes_claude_live_json(self):
        self.write_session()
        payload = {
            "workspace": {"current_dir": "/tmp"},
            "model": {"id": "claude-opus-5-5", "display_name": "Opus 5.5"},
            "effort": {"level": "high"},
            "context_window": {"used_percentage": 42.6},
        }
        code, out = self.run_statusline(payload)
        self.assertEqual(code, 0)
        self.assertIn("Opus 5.5", out)
        raw = (Path(f"{self.relay_root}-live") / "3f2a9.json").read_text()
        self.assertNotIn("\x1b", raw)
        self.assertEqual(json.loads(raw), {
            "model": "Opus 5.5", "provider": "claude", "contextPct": 43, "effort": "high", "ts": 1_700_000_000_000,
        })

    def test_statusline_writes_antigravity_live_json(self):
        self.write_session()
        payload = {
            "workspace": {"current_dir": "/tmp"},
            "model": {"id": "gemini-3.8-flash",
                      "display_name": "Gemini 3.8 Flash (High)", "effort": "High"},
            "context_window": {"used_percentage": 57.4},
        }
        code, out = self.run_statusline(payload, agent="antigravity")
        self.assertEqual(code, 0)
        self.assertIn("Gemini 3.8 Flash", out)
        self.assertEqual(json.loads((Path(f"{self.relay_root}-live") / "3f2a9.json").read_text()), {
            "model": "Gemini 3.8 Flash", "provider": "antigravity", "contextPct": 57, "effort": "high",
            "ts": 1_700_000_000_000,
        })

    def test_unwritable_live_dir_still_prints_the_status_line(self):
        self.write_session()
        Path(f"{self.relay_root}-live").write_text("not a directory")
        payload = {
            "workspace": {"current_dir": "/tmp"},
            "model": {"display_name": "Opus 5.5"},
            "context_window": {"used_percentage": 42},
        }
        code, out = self.run_statusline(payload)
        self.assertEqual(code, 0)
        self.assertIn("Opus 5.5", out)
        self.assertIn("alimit: no usage", out)

    def test_model_name_is_plain_and_strips_agy_effort_suffix(self):
        self.assertEqual(
            cli.model_name({"model": {"display_name": "\x1b[31mOpus 5.5\x1b[0m\n"}}), "Opus 5.5")
        self.assertEqual(
            cli.model_name({"model": {"display_name": "Gemini 3.8 Flash (High)",
                                      "effort": "High"}}), "Gemini 3.8 Flash")
        self.assertIsNone(cli.model_name({}))

    def test_model_label(self):
        strip = lambda s: re.sub(r"\x1b\[[0-9;]*m", "", s)
        model = {"model": {"id": "claude-opus-5-5", "display_name": "Opus 5.5"}}
        self.assertEqual(strip(cli.model_label({**model, "effort": {"level": "xhigh"},
                                                "thinking": {"enabled": True}})), "󰣺 Opus 5.5")
        self.assertEqual(strip(cli.model_label({**model, "effort": {"level": "high"},
                                                "thinking": {"enabled": False}})), "󰣼 Opus 5.5")
        self.assertEqual(strip(cli.model_label({**model, "effort": {"level": "max"}})),
                         "󰠠 Opus 5.5")
        self.assertEqual(strip(cli.model_label(model)), "Opus 5.5")
        self.assertEqual(strip(cli.model_label({**model, "effort": {"level": "medium"}})),
                         "󰣶 Opus 5.5")
        self.assertIsNone(cli.model_label({}))

    def test_context_pct(self):
        self.assertEqual(cli.context_pct({"context_window": {"used_percentage": 42}}), 42.0)
        self.assertEqual(cli.context_pct({"context_window": {
            "context_window_size": 200_000,
            "current_usage": {"input_tokens": 10_000, "output_tokens": 5_000,
                              "cache_creation_input_tokens": 20_000, "cache_read_input_tokens": 20_000},
        }}), 25.0)
        big = {"context_window": {"context_window_size": 1_000_000, "used_percentage": 10,
                                  "current_usage": {"input_tokens": 100_000}}}
        self.assertEqual(cli.context_pct(big, 400_000), 25.0)
        self.assertEqual(cli.context_pct(big, 2_000_000), 10.0)
        self.assertEqual(cli.context_pct(
            {"context_window": {"context_window_size": 1_000_000, "used_percentage": 20}}, 400_000), 50.0)
        self.assertIsNone(cli.context_pct({"context_window": {"used_percentage": None}}))
        self.assertIsNone(cli.context_pct({}))


class TestRenderStatusline(unittest.TestCase):
    def _rate(self, **kw):
        base = {"window": "five_hour", "util": 40.0, "resets_at": RESET, "per_min": 0.5,
                "per_hour": 30.0, "per_8h": 240.0, "per_day": 720.0, "runway_min": 120.0,
                "exhaust_ts": None, "reset_ts": 3 * 3_600_000,
                "will_exhaust_before_reset": True, "stale": False, "last_ts": 0}
        return rates.Rate(**{**base, **kw})

    def test_shows_ends_and_resets(self):
        line = cli.render_statusline([self._rate()], 0, color=False)
        self.assertEqual(line, "5h 40% 30/h 󰗎 2h 󰦛 3h")

    def test_weekly_shows_exchange(self):
        r = self._rate(window="seven_day", will_exhaust_before_reset=False, exchange=8.25)
        self.assertEqual(cli.render_statusline([r], 0, color=False), "wk 40% 30/h 1%=8.2% 5h 󰦛 3h")

    def test_idle_window_omits_rate_and_ends(self):
        r = self._rate(per_min=0.0, per_hour=0.0, runway_min=None, will_exhaust_before_reset=False)
        self.assertEqual(cli.render_statusline([r], 0, color=False), "5h 40% 󰦛 3h")

    def test_ends_hidden_when_reset_comes_first(self):
        r = self._rate(runway_min=600.0, will_exhaust_before_reset=False)
        self.assertEqual(cli.render_statusline([r], 0, color=False), "5h 40% 30/h 󰦛 3h")

    def test_shared_reset_printed_once(self):
        a = self._rate(window="seven_day", will_exhaust_before_reset=False, per_hour=0.0)
        b = self._rate(window=SCOPED_FABLE, util=11.0, will_exhaust_before_reset=False,
                       per_hour=0.0, reset_ts=3 * 3_600_000 + 20_000)
        c = self._rate(window="five_hour", reset_ts=3_600_000, will_exhaust_before_reset=False,
                       per_hour=0.0)
        groups = cli.group_by_reset([c, a, b])
        self.assertEqual([[r.window for r in rs] for _, rs in groups],
                         [["five_hour"], ["seven_day", SCOPED_FABLE]])
        line = cli.render_statusline([c, a, b], 0, color=False)
        self.assertTrue(line.startswith("5h 40% 󰦛 1h │ "))
        self.assertTrue(line.endswith("󰦛 3h"))

    def test_at_cap_window_omits_zero_ends(self):
        # 100% used leaves no runway; "󰗎 0s" is noise on every surface.
        at_cap = self._rate(util=100.0, runway_min=0.0)
        self.assertEqual(cli.render_statusline([at_cap], 0, color=False),
                         "5h 100% 30/h 󰦛 3h")
        self.assertIn("—", cli.render_table([at_cap], 0))
        self.assertNotIn("0s", cli.render_table([at_cap], 0))

    def test_sub_second_runway_treated_as_zero(self):
        r = self._rate(runway_min=0.001)  # 60ms, would format as "0s"
        self.assertEqual(cli.render_statusline([r], 0, color=False),
                         "5h 40% 30/h 󰦛 3h")

    def test_table_borders_spans_and_rules(self):
        rows = [[("head", 3)], ["ab", cli._c("31", "c", True), "d"], [("e", 2), "f"]]
        self.assertEqual(cli._table(rows, color=False).split("\n"), [
            "┌────────────┐",
            "│ head       │",
            "├────┬───┬───┤",
            "│ ab │ \x1b[31mc\x1b[0m │ d │",
            "├────┴───┼───┤",
            "│ e      │ f │",
            "└────────┴───┘",
        ])

    def test_table_widens_columns_under_a_long_span(self):
        self.assertEqual(cli._table([[("abcdefghij", 2)], ["a", "b"]], color=False).split("\n"), [
            "┌────────────┐",
            "│ abcdefghij │",
            "├──────┬─────┤",
            "│ a    │ b   │",
            "└──────┴─────┘",
        ])

    def test_table_title_shorter_than_first_cell(self):
        self.assertEqual(cli._table([["abcdefghij", "foo"]], color=False, title="hi").split("\n"), [
            "┌─ hi ───────┬─────┐",
            "│ abcdefghij │ foo │",
            "└────────────┴─────┘",
        ])

    def test_table_title_crossing_a_joint(self):
        self.assertEqual(cli._table([["a", "bbbbbb", "cccc"]], color=False, title="short").split("\n"), [
            "┌─ short ────┬──────┐",
            "│ a │ bbbbbb │ cccc │",
            "└───┴────────┴──────┘",
        ])

    def test_table_title_wider_than_table(self):
        self.assertEqual(cli._table([["hi"]], color=False, title="mparmpamanos").split("\n"), [
            "┌─ mparmpamanos ─┐",
            "│ hi             │",
            "└────────────────┘",
        ])

    def test_render_bar_single_account_shows_title(self):
        r1 = self._rate(window="antigravity@mparmpamanos/gemini-5h", util=13.3)
        r2 = self._rate(window="antigravity@mparmpamanos/gemini-weekly", util=8.5)
        out = cli.render_bar([r1, r2], 0, color=False)
        self.assertEqual(out.count("mparmpamanos"), 1)
        first_line = out.split("\n")[0]
        self.assertIn("mparmpamanos", first_line)
        self.assertIn("gem 5h", out)
        self.assertIn("gem wk", out)

    def test_prompt_colours_the_label_of_the_bucket_limiting_the_model(self):
        rates = [self._rate(window="antigravity@work/gemini-5h"), self._rate(window="antigravity@work/gemini-weekly")]

        def bar(model):
            return cli.render_prompt({"model": model}, rates, 0, agent="antigravity").partition("\n")[2]

        plain = bar({"id": "x"})
        marked = bar({"id": "x", "quota_bucket": "gemini-weekly"})
        self.assertEqual(marked, plain.replace("gem wk", f"\033[{cli.ORANGE};1mgem wk\033[0m"))
        self.assertNotEqual(marked, plain)
        # custom models have no bucket, and a bucket can name a window alimit has not stored
        for bucket in (None, "", 5, "3p-weekly"):
            self.assertEqual(bar({"id": "x", "quota_bucket": bucket}), plain)
        self.assertEqual(bar("x"), plain)

    def test_render_bar_mixed_tags_keeps_labels_and_no_title(self):
        r1 = self._rate(window="antigravity@mparmpamanos/gemini-5h", util=13.3)
        r2 = self._rate(window="antigravity@jim3692/gemini-weekly", util=8.5)
        out = cli.render_bar([r1, r2], 0, color=False)
        first_line = out.split("\n")[0]
        self.assertNotIn("mparmpamanos", first_line)
        self.assertNotIn("jim3692", first_line)
        self.assertIn("mparmpamanos", out)
        self.assertIn("jim3692", out)

    def test_render_bar_default_tag_has_no_title(self):
        r1 = self._rate(window="antigravity/gemini-5h", util=10.0)
        r2 = self._rate(window="antigravity/gemini-weekly", util=20.0)
        out = cli.render_bar([r1, r2], 0, color=False)
        self.assertNotIn("default", out)
        first_line = out.split("\n")[0]
        self.assertNotIn("antigravity", first_line)
        self.assertTrue(first_line.startswith("┌─"))
        self.assertIn("┬", first_line)

    def test_label_width_pads_short_labels(self):
        r = self._rate(per_hour=0.0, runway_min=None, will_exhaust_before_reset=False)
        self.assertEqual(cli._statusline_segment(r, False, 3), " 5h 40%")

    def test_runway_code_grades_by_lost_window(self):
        # 10h window: 9h runway -> 10% lost (<50) -> green
        green = self._rate(runway_min=540.0, reset_ts=10 * 3_600_000)
        self.assertEqual(cli._runway_code(green, 0), "32")
        # 10h window: 4h runway -> 60% lost (50..80) -> yellow
        yellow = self._rate(runway_min=240.0, reset_ts=10 * 3_600_000)
        self.assertEqual(cli._runway_code(yellow, 0), "33")
        # 10h window: 1h runway -> 90% lost (>=80) -> red
        red = self._rate(runway_min=60.0, reset_ts=10 * 3_600_000)
        self.assertEqual(cli._runway_code(red, 0), "31")
        # missing or elapsed reset falls back to red
        no_reset = self._rate(reset_ts=None)
        self.assertEqual(cli._runway_code(no_reset, 0), "31")
        past_reset = self._rate(reset_ts=1000)
        self.assertEqual(cli._runway_code(past_reset, 2000), "31")

    def test_statusline_runway_colour(self):
        green = self._rate(runway_min=540.0, reset_ts=10 * 3_600_000)
        self.assertIn(f"\x1b[32m{cli.ENDS_GLYPH}9h\x1b[0m", cli._statusline_segment(green, True, now_ms=0))
        yellow = self._rate(runway_min=240.0, reset_ts=10 * 3_600_000)
        self.assertIn(f"\x1b[33m{cli.ENDS_GLYPH}4h\x1b[0m", cli._statusline_segment(yellow, True, now_ms=0))
        red = self._rate(runway_min=60.0, reset_ts=10 * 3_600_000)
        self.assertIn(f"\x1b[31m{cli.ENDS_GLYPH}1h\x1b[0m", cli._statusline_segment(red, True, now_ms=0))
        no_reset = self._rate(runway_min=540.0, reset_ts=None)
        self.assertIn(f"\x1b[31m{cli.ENDS_GLYPH}9h\x1b[0m", cli._statusline_segment(no_reset, True, now_ms=0))

    def test_zero_util_window_hidden(self):
        zero = self._rate(window="seven_day", util=0.0, per_min=0.0, per_hour=0.0,
                          runway_min=None, will_exhaust_before_reset=False)
        busy = self._rate(will_exhaust_before_reset=False, per_hour=0.0)
        self.assertEqual(cli.render_statusline([busy, zero], 0, color=False), "5h 40% 󰦛 3h")
        self.assertEqual(cli.render_statusline([zero], 0, color=False), "alimit: no usage")
        self.assertNotIn("weekly", cli.render_table([busy, zero], 0))
        windows = json.loads(cli.render_json([busy, zero], 0))["windows"]
        self.assertEqual([w["window"] for w in windows], ["five_hour"])


if __name__ == "__main__":
    unittest.main()


class TestShortPath(unittest.TestCase):
    def test_relative_to_project(self):
        self.assertEqual(cli._short_path("/a/proj", "/a/proj"), "proj")
        self.assertEqual(cli._short_path("/a/proj/x/y", "/a/proj/"), "proj/x/y")

    def test_deep_path_keeps_ends(self):
        self.assertEqual(cli._short_path("/a/proj/b/c/d/e", "/a/proj"), "proj/…/d/e")
        self.assertEqual(cli._short_path(str(cli.config.HOME) + "/w/x/y", None), "~/…/x/y")

    def test_outside_project_falls_back(self):
        self.assertEqual(cli._short_path("/a/projx", "/a/proj"), "/a/projx")
        self.assertEqual(cli._short_path("/a/b", None), "/a/b")


class TestCollectAccounts(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.con = store.connect(Path(self.tmp.name) / "u.db")
        w = {"util": 40.0, "resets_at": "2099-01-01T00:00:00+00:00"}
        store.record(self.con, 1000, {"five_hour": w, "claude@work/five_hour": w,
                                      "ollama/weekly": w, "ollama@home/weekly": w}, "poll")

    def tearDown(self):
        self.con.close()
        self.tmp.cleanup()

    def test_order_default_then_accounts(self):
        names = [r.window for r in cli.collect(self.con, 2000)]
        self.assertEqual(names, ["five_hour", "claude@work/five_hour", "ollama/weekly", "ollama@home/weekly"])

    def test_tags_filter_per_provider(self):
        names = [r.window for r in cli.collect(self.con, 2000, tags={"claude": "work"})]
        self.assertEqual(names, ["claude@work/five_hour", "ollama/weekly"])

    def test_table_shows_account_and_mark(self):
        rl = cli.collect(self.con, 2000)
        out = cli.render_table(rl, 2000, marks={("claude", "work"): "★"})
        self.assertIn("· work ★", out)

    def test_json_has_account_and_mark(self):
        rl = cli.collect(self.con, 2000)
        data = json.loads(cli.render_json(rl, 2000, marks={("ollama", "home"): "→"}))
        by = {w["window"]: w for w in data["windows"]}
        self.assertEqual(by["ollama@home/weekly"]["account"], "home")
        self.assertEqual(by["ollama@home/weekly"]["mark"], "→")
        self.assertEqual(by["five_hour"]["account"], "default")
        self.assertEqual(by["five_hour"]["mark"], "")


class TestContribAccount(unittest.TestCase):
    def test_account_sets_root(self):
        with tempfile.TemporaryDirectory() as tmp, \
             mock.patch.dict(os.environ, {"AI_ACCOUNTS_STATE": tmp}), \
             mock.patch("alimit.contrib.analyze", return_value={}) as analyze, \
             mock.patch("alimit.contrib.render", return_value=""):
            cli.main(["contrib", "--account", "solo"])
        self.assertEqual(analyze.call_args.kwargs["root"], Path(tmp) / "claude" / "solo" / "projects")


class TestRecordPayload(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.con = store.connect(Path(self.tmp.name) / "u.db")
        self.now = 1_800_000_000_000
        self.payload = {"quota": {"gemini-5h": {
            "remaining_fraction": 0.5, "reset_time": "2027-01-15T10:00:00Z",
        }}}

    def tearDown(self):
        self.con.close()
        self.tmp.cleanup()

    def test_mismatched_quota_account_stores_nothing(self):
        payload = {**self.payload, "quota_account": "other"}
        err = io.StringIO()
        with mock.patch.dict(os.environ, {"AI_ACCOUNT_TAGS": "antigravity=work"}), \
             mock.patch.object(cli.sys, "stderr", err):
            cli._record_payload(self.con, "antigravity", payload, self.now)
        self.assertEqual(store.windows_present(self.con), [])
        self.assertIn("other", err.getvalue())
        self.assertIn("work", err.getvalue())

    def test_matching_quota_account_stores_window(self):
        payload = {**self.payload, "quota_account": "work"}
        with mock.patch.dict(os.environ, {"AI_ACCOUNT_TAGS": "antigravity=work"}):
            cli._record_payload(self.con, "antigravity", payload, self.now)
        self.assertEqual(store.windows_present(self.con), ["antigravity@work/gemini-5h"])

    def test_payload_without_quota_account_keeps_today_behaviour(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("AI_ACCOUNT_TAGS", None)
            cli._record_payload(self.con, "antigravity", self.payload, self.now)
        self.assertEqual(store.windows_present(self.con), ["antigravity/gemini-5h"])

    def test_record_accepts_weekly_credit_with_same_reset(self):
        def payload(remaining):
            return {"quota": {"gemini-weekly": {
                "remaining_fraction": remaining, "reset_time": "2027-01-20T10:00:00Z",
            }}}

        minute = 60_000
        with mock.patch.dict(os.environ, {"AI_ACCOUNT_TAGS": "antigravity=default"}), \
             mock.patch.object(cli.store, "connect", return_value=self.con):
            cli._record_payload(self.con, "antigravity", payload(0.30), self.now)
            with mock.patch.object(cli, "_read_payload", return_value=payload(0.86)), \
                 mock.patch.object(cli, "_now_ms", return_value=self.now + minute):
                cli.main(["record", "antigravity"])
            # an idle session redraws the numbers from before the credit
            cli._record_payload(self.con, "antigravity", payload(0.30), self.now + 2 * minute)
            cli._record_payload(self.con, "antigravity", payload(0.31), self.now + 3 * minute)
        [r] = cli.collect(self.con, self.now + 3 * minute)
        self.assertAlmostEqual(r.util, 14.0)
