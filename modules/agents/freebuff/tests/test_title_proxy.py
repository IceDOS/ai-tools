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

    def test_prompt_from_title(self):
        self.assertEqual(title_proxy.prompt_from("Freebuff: say hi "), "say hi")
        self.assertEqual(title_proxy.prompt_from("Other"), "")
        self.assertEqual(title_proxy.prompt_from(""), "")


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
        child = "import sys; sys.stdout.write('\\x1b]0;Freebuff: hello\\x07out\\x1b]11;?\\x07'); sys.exit(3)"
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
