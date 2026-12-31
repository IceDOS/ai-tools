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
# Freebuff redraws 7-10 times a second while it works, and answers input within about 5 ms.
ECHO_S = 0.05
BUSY_GAP_S = 0.25
BUSY_S = 1.0
TICK = 0.25
# An unterminated OSC longer than this is not a title: pass it on instead of holding output.
MAX_OSC = 4096
# Inside tmux and screen Freebuff wraps its title in a DCS passthrough.
WRAPPERS = (b"\x1bPtmux;\x1b", b"\x1bP")
OPENERS = tuple(w + b"\x1b]" for w in WRAPPERS) + (b"\x1b]",)


def partial_opener(data):
    """The longest end of data that may be the first bytes of the next OSC."""
    sizes = range(max(map(len, OPENERS)) - 1, 0, -1)
    return next((data[-n:] for n in sizes if any(o.startswith(data[-n:]) for o in OPENERS)), b"")


class OscFilter:
    """Drops OSC 0/1/2 title sequences from a byte stream and collects their text."""

    def __init__(self):
        self.pending = b""

    def feed(self, data):
        data, self.pending = self.pending + data, b""
        out, titles, i = bytearray(), [], 0
        while True:
            osc = data.find(b"\x1b]", i)
            if osc < 0:
                self.pending = partial_opener(data[i:])
                out += data[i:len(data) - len(self.pending)]
                return bytes(out), titles
            wrapper = next((w for w in WRAPPERS if data.endswith(w, i, osc)), b"")
            start = osc - len(wrapper)
            out += data[i:start]
            # A wrapped title ends with the wrapper's own ST, after its BEL.
            bel, st = -1 if wrapper else data.find(b"\x07", osc), data.find(b"\x1b\\", osc)
            ends = [(e, n) for e, n in ((bel, 1), (st, 2)) if e >= 0]
            if not ends:
                if len(data) - start > MAX_OSC:
                    out += data[start:]
                else:
                    self.pending = data[start:]
                return bytes(out), titles
            end, size = min(ends)
            body = data[osc + 2:end].rstrip(b"\x07")
            if body[:2] in (b"0;", b"1;", b"2;"):
                titles.append(body[2:].decode(errors="replace"))
            else:
                out += data[start:end + size]
            i = end + size

    def flush(self):
        # Called when output goes quiet, so a held lone ESC is not stuck.
        if b"\x1b]" in self.pending:
            return b""
        held, self.pending = self.pending, b""
        return held


class Activity:
    """Whether Freebuff works: it has no turn-end signal, so its redraws that no input explains tell."""

    def __init__(self):
        self.prompted = self.working = False
        self.last_input = self.last_draw = self.run_start = self.last_busy = float("-inf")

    def prompt(self, now):
        self.prompted = self.working = True
        self.last_busy = now

    def input(self, now):
        self.last_input = now

    def output(self, now):
        if now - self.last_input < ECHO_S:
            return
        # Lone redraws happen when idle too, such as one about 250 ms after a key.
        if now - self.last_draw > BUSY_GAP_S:
            self.run_start = now
        else:
            self.last_busy = now
            # Work also starts without a new title: after a question is answered or a queue wait.
            if self.prompted and now - self.run_start >= BUSY_S:
                self.working = True
        self.last_draw = now

    def check(self, now):
        self.working = self.working and now - self.last_busy < QUIET_S
        return self.working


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
    activity, shown, rid, rid_at = Activity(), None, "", 0.0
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
                activity.output(now)
                for prompt in filter(None, map(prompt_from, titles)):
                    topic.submit(prompt)
                    activity.prompt(now)
            elif not ready:
                write_all(1, osc.flush())
            if 0 in ready:
                data = os.read(0, 65536)
                if not data:
                    break
                write_all(master, data)
                activity.input(now)
            if now >= rid_at:
                rid, rid_at = terminal_title.relay_id(pid), now + terminal_title.TITLE_REFRESH
            glyph = frames[int(now / TICK) % len(frames)] if activity.check(now) else args.idle_glyph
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
