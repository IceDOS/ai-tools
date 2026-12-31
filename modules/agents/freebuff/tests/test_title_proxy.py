import os
import pty
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import title_proxy
import terminal_title  # on sys.path once title_proxy is imported


class OscFilterTest(unittest.TestCase):
    def feed_all(self, *chunks):
        osc, out, titles = title_proxy.OscFilter(), b"", []
        for chunk in chunks:
            o, t = osc.feed(chunk)
            out, titles = out + o, titles + t
        return out, titles

    def test_a_bel_title_is_dropped_and_read(self):
        self.assertEqual(self.feed_all(b"a\x1b]0;Freebuff: hi\x07b"), (b"ab", ["Freebuff: hi"]))

    def test_an_st_title_is_dropped_and_read(self):
        self.assertEqual(self.feed_all(b"a\x1b]2;x\x1b\\b"), (b"ab", ["x"]))

    def test_a_title_split_across_reads(self):
        for cut in range(1, len(b"\x1b]0;Freebuff: hi\x07")):
            data = b"a\x1b]0;Freebuff: hi\x07b"
            self.assertEqual(self.feed_all(data[:cut + 1], data[cut + 1:]), (b"ab", ["Freebuff: hi"]), cut)

    def test_an_st_split_between_its_two_bytes(self):
        self.assertEqual(self.feed_all(b"\x1b]1;x\x1b", b"\\z"), (b"z", ["x"]))

    def test_other_oscs_and_csi_pass_through_untouched(self):
        data = b"\x1b]11;?\x07\x1b]10;?\x1b\\\x1b[2J\x1b]1337;x\x07\x1b]8;;http://a\x07t"
        self.assertEqual(self.feed_all(data), (data, []))
        self.assertEqual(self.feed_all(data[:5], data[5:17], data[17:]), (data, []))

    def test_an_endless_osc_is_not_held_forever(self):
        data = b"\x1b]0;" + b"x" * (title_proxy.MAX_OSC + 10)
        self.assertEqual(self.feed_all(data), (data, []))

    def test_a_held_lone_esc_is_flushed_when_quiet(self):
        osc = title_proxy.OscFilter()
        self.assertEqual(osc.feed(b"a\x1b"), (b"a", []))
        self.assertEqual(osc.flush(), b"\x1b")
        self.assertEqual(osc.flush(), b"")

    def test_a_wrapped_title_is_dropped_whole(self):
        for data in (b"a\x1bPtmux;\x1b\x1b]0;Freebuff: hi\x07\x1b\\b", b"a\x1bP\x1b]0;Freebuff: hi\x07\x1b\\b"):
            for cut in range(len(data) + 1):
                self.assertEqual(self.feed_all(data[:cut], data[cut:]), (b"ab", ["Freebuff: hi"]), cut)

    def test_other_wrapped_sequences_pass_through_untouched(self):
        data = b"\x1bPtmux;\x1b\x1b]52;c;eA==\x07\x1b\\\x1bPtmux;\x1b\x1b]52;c;eA==\x1b\x1b\\\x1b\\\x1bP+q5463\x1b\\z"
        for cut in range(len(data) + 1):
            self.assertEqual(self.feed_all(data[:cut], data[cut:]), (data, []), cut)

    def test_a_held_wrapper_start_is_flushed_when_quiet(self):
        osc = title_proxy.OscFilter()
        self.assertEqual(osc.feed(b"a\x1bPtm"), (b"a", []))
        self.assertEqual(osc.flush(), b"\x1bPtm")

    def test_prompt_from_title(self):
        self.assertEqual(title_proxy.prompt_from("Freebuff: say hi "), "say hi")
        self.assertEqual(title_proxy.prompt_from("Other"), "")
        self.assertEqual(title_proxy.prompt_from(""), "")


class ActivityTest(unittest.TestCase):
    """Timings are the ones measured on Freebuff 0.2.39."""

    def setUp(self):
        self.activity, self.now = title_proxy.Activity(), 0.0

    def draw(self, seconds, every=0.12):
        end = self.now + seconds
        while self.now < end:
            self.now += every
            self.activity.output(self.now)
        return self.activity.check(self.now)

    def wait(self, seconds):
        self.now += seconds
        return self.activity.check(self.now)

    def type(self, seconds, every):
        end, seen = self.now + seconds, []
        while self.now < end:
            self.activity.input(self.now)
            self.activity.output(self.now + 0.005)
            if every > 0.256:
                self.activity.output(self.now + 0.256)
            seen.append(self.wait(every))
        return seen

    def test_redraws_before_the_first_prompt_are_not_work(self):
        self.assertFalse(self.draw(5))

    def test_a_turn_works_until_the_redraws_stop(self):
        self.activity.prompt(self.now)
        self.assertTrue(self.draw(12))
        self.assertTrue(self.wait(1.9))
        self.assertFalse(self.wait(0.2))

    def test_work_that_resumes_without_a_title_is_seen(self):
        self.activity.prompt(self.now)
        self.draw(3)
        self.assertFalse(self.wait(6))
        self.assertFalse(self.draw(0.5))
        self.assertTrue(self.draw(1))

    def test_typing_does_not_hold_or_start_work(self):
        for every in (0.1, 0.3, 0.6):
            self.activity.prompt(self.now)
            self.draw(3)
            self.type(3, every)
            self.assertNotIn(True, self.type(5, every), every)

    def test_typing_during_a_turn_keeps_it_working(self):
        self.activity.prompt(self.now)
        for _ in range(40):
            self.activity.input(self.now)
            self.activity.output(self.now + 0.005)
            self.activity.output(self.now + 0.08)
            self.assertTrue(self.wait(0.12))

    def test_a_lone_idle_redraw_is_not_work(self):
        self.activity.prompt(self.now)
        self.draw(3)
        self.wait(15)
        self.assertFalse(self.draw(0.1))


class TopicTest(unittest.TestCase):
    def test_raw_prompt_until_the_topic_lands(self):
        topic = title_proxy.Topic(generator=lambda p, c: None)
        self.assertEqual(topic.text(), "Freebuff")
        topic.submit("say hi")
        self.assertEqual(topic.text(), "say hi")
        topic.accept(1, "Greeting")
        self.assertEqual(topic.text(), "Greeting")

    def test_a_late_result_for_an_older_prompt_is_dropped(self):
        topic = title_proxy.Topic(generator=lambda p, c: None)
        topic.submit("old")
        topic.submit("new")
        topic.accept(2, "New topic")
        topic.accept(1, "Old topic")
        self.assertEqual(topic.text(), "New topic")

    def test_a_failed_generation_keeps_the_last_topic(self):
        topic = title_proxy.Topic(generator=lambda p, c: None)
        topic.submit("a")
        topic.accept(1, "Topic A")
        topic.submit("b")
        topic.accept(2, None)
        self.assertEqual(topic.text(), "Topic A")

    def test_the_generator_gets_the_current_topic(self):
        seen = []
        topic = title_proxy.Topic(generator=lambda p, c: seen.append((p, c)) or "T")
        topic.submit("a")
        topic.accept(1, "Topic A")
        topic._generate(2, "b", "Topic A")
        self.assertEqual(seen[-1], ("b", "Topic A"))

    def test_without_agent_title_it_shows_freebuff(self):
        topic = title_proxy.Topic()
        topic.submit("say hi")
        self.assertEqual(topic.text(), "Freebuff")

    def test_title_composition(self):
        self.assertEqual(
            terminal_title.compose_title("✶", terminal_title.with_relay("Btrfs snapshots", "49bcd")),
            "✶ 49bcd · Btrfs snapshots",
        )


class ProxyTest(unittest.TestCase):
    def test_bytes_pass_through_and_the_exit_code_survives(self):
        # The proxy needs a tty on stdin/stdout, so it runs under its own pty here.
        # It stays up for a moment, because no title is shown once the child is gone.
        child = (
            "import sys, time; sys.stdout.write('\\x1b]0;Freebuff: hello\\x07out\\x1b]11;?\\x07');"
            "sys.stdout.flush(); time.sleep(0.5); sys.exit(3)"
        )
        pid, fd = pty.fork()
        if pid == 0:
            os.execv(sys.executable, [
                sys.executable, title_proxy.__file__, "--real", sys.executable, "--", "-c", child,
            ])
        output = b""
        while True:
            try:
                data = os.read(fd, 4096)
            except OSError:
                break
            if not data:
                break
            output += data
        _, status = os.waitpid(pid, 0)
        self.assertEqual(os.waitstatus_to_exitcode(status), 3)
        self.assertIn(b"out\x1b]11;?\x07", output)
        self.assertNotIn(b"Freebuff: hello", output)
        # The prompt marks the session working, so a spinner glyph leads the title.
        self.assertRegex(output.decode(), "\x1b]0;[◐◓◑◒] Freebuff\x07")
        self.assertTrue(output.endswith(b"\x1b]0;\x07"), output[-40:])


if __name__ == "__main__":
    unittest.main()
