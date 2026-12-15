import argparse
import fcntl
import os
import pty
import select
import signal
import subprocess
import sys
import termios
import threading
import time
import tty
from pathlib import Path

# Fallback path when running from the repo tree instead of nix store.
_LIB = Path(__file__).resolve().parent.parent / "lib" / "terminal-title"
if _LIB.is_dir() and str(_LIB) not in sys.path:
    sys.path.insert(0, str(_LIB))

import terminal_title

PREFIX = "Freebuff: "
FALLBACK = "Freebuff"
QUIET_S = 2.0
TICK = 0.25
# An unterminated OSC longer than this is not a title: pass it on instead of holding output.
MAX_OSC = 4096


class OscFilter:
    """Drops OSC 0/1/2 title sequences from a byte stream and collects their text."""

    def __init__(self):
        self.pending = b""

    def feed(self, data):
        data, self.pending = self.pending + data, b""
        out, titles, i = bytearray(), [], 0
        while True:
            start = data.find(b"\x1b]", i)
            if start < 0:
                # A lone ESC at the end may be the first half of the next OSC.
                if data.endswith(b"\x1b"):
                    out += data[i:-1]
                    self.pending = b"\x1b"
                else:
                    out += data[i:]
                return bytes(out), titles
            out += data[i:start]
            bel, st = data.find(b"\x07", start), data.find(b"\x1b\\", start)
            ends = [(e, n) for e, n in ((bel, 1), (st, 2)) if e >= 0]
            if not ends:
                if len(data) - start > MAX_OSC:
                    out += data[start:]
                else:
                    self.pending = data[start:]
                return bytes(out), titles
            end, size = min(ends)
            body = data[start + 2:end]
            if body[:2] in (b"0;", b"1;", b"2;"):
                titles.append(body[2:].decode(errors="replace"))
            else:
                out += data[start:end + size]
            i = end + size

    def flush(self):
        # Called when output goes quiet, so a held lone ESC is not stuck.
        if self.pending == b"\x1b":
            self.pending = b""
            return b"\x1b"
        return b""


class Topic:
    """The session title: the raw prompt until agent-title answers for the newest prompt."""

    def __init__(self, generator=None):
        self.generator = generator
        self.lock = threading.Lock()
        self.gen = 0
        self.prompt = ""
        self.topic = ""

    def submit(self, prompt):
        with self.lock:
            self.gen += 1
            gen, current = self.gen, self.topic
            self.prompt = prompt
        if self.generator:
            threading.Thread(target=self._generate, args=(gen, prompt, current), daemon=True).start()

    def _generate(self, gen, prompt, current):
        self.accept(gen, self.generator(prompt, current))

    def accept(self, gen, topic):
        with self.lock:
            # A newer prompt was submitted meanwhile: this result is stale.
            if topic and gen == self.gen:
                self.topic = topic

    def text(self):
        with self.lock:
            if not self.generator:
                return FALLBACK
            return self.topic or self.prompt or FALLBACK


def run_agent_title(binary):
    def generate(prompt, current):
        cmd = [binary] + (["--current", current] if current else [])
        try:
            done = subprocess.run(cmd, input=prompt, capture_output=True, text=True, timeout=120)
        except (OSError, subprocess.SubprocessError):
            return None
        return done.stdout.strip() if done.returncode == 0 else None

    return generate


def prompt_from(title):
    return title[len(PREFIX):].strip() if title.startswith(PREFIX) else ""


def write_all(fd, data):
    while data:
        data = data[os.write(fd, data):]


def copy_winsize(src, dst):
    try:
        fcntl.ioctl(dst, termios.TIOCSWINSZ, fcntl.ioctl(src, termios.TIOCGWINSZ, b"\0" * 8))
    except OSError:
        pass


def parse_args(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("--real", required=True)
    parser.add_argument("--agent-title", default="")
    parser.add_argument("--idle-glyph", default="◇")
    parser.add_argument("--working-glyphs", default="◐ ◓ ◑ ◒")
    parser.add_argument("args", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    if args.args[:1] == ["--"]:
        args.args = args.args[1:]
    return args


def main(argv):
    args = parse_args(argv)
    # Without a terminal there is no title to own.
    if not (os.isatty(0) and os.isatty(1)):
        os.execv(args.real, [args.real] + args.args)

    frames = args.working_glyphs.split() or ["◐"]
    topic = Topic(run_agent_title(args.agent_title) if args.agent_title else None)
    pid, master = pty.fork()
    if pid == 0:
        os.execv(args.real, [args.real] + args.args)

    copy_winsize(0, master)
    signal.signal(signal.SIGWINCH, lambda *_: copy_winsize(0, master))
    saved = termios.tcgetattr(0)
    tty.setraw(0)
    osc = OscFilter()
    working, last_out, shown, rid, rid_at = False, 0.0, None, "", 0.0
    try:
        while True:
            ready, _, _ = select.select([master, 0], [], [], TICK)
            now = time.monotonic()
            if master in ready:
                try:
                    data = os.read(master, 65536)
                except OSError:
                    data = b""
                if not data:
                    break
                out, titles = osc.feed(data)
                write_all(1, out)
                last_out = now
                for prompt in filter(None, map(prompt_from, titles)):
                    topic.submit(prompt)
                    working = True
            elif not ready:
                write_all(1, osc.flush())
            if 0 in ready:
                data = os.read(0, 65536)
                if not data:
                    break
                write_all(master, data)
            # Freebuff has no turn-end signal: its output going quiet is the best one there is.
            working = working and now - last_out < QUIET_S
            if now >= rid_at:
                rid, rid_at = terminal_title.relay_id(pid), now + terminal_title.TITLE_REFRESH
            glyph = frames[int(now / TICK) % len(frames)] if working else args.idle_glyph
            title = terminal_title.compose_title(glyph, terminal_title.with_relay(topic.text(), rid))
            # Only between bursts: a title written mid-frame could split an escape sequence.
            if title != shown and not select.select([master], [], [], 0)[0]:
                shown = title
                terminal_title.emit(1, title)
    finally:
        termios.tcsetattr(0, termios.TCSADRAIN, saved)
        terminal_title.emit(1, "")
        os.close(master)
    _, status = os.waitpid(pid, 0)
    return os.waitstatus_to_exitcode(status)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
