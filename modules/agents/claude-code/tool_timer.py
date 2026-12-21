import argparse
import fcntl
import json
import os
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

# Fallback path when running from the repo tree instead of nix store.
_LIB = Path(__file__).resolve().parent.parent / "lib" / "terminal-title"
if _LIB.is_dir() and str(_LIB) not in sys.path:
    sys.path.insert(0, str(_LIB))

import terminal_title
import tool_state


# Claude's own title writer reads these records from the transcript.
TITLE_RECORDS = {"custom-title": ("customTitle", "custom"), "ai-title": ("aiTitle", "ai")}

# Only these tools get a detail line; everything else, including MCP, has none.
DESCRIBED = {"Bash": "description", "Agent": "description", "Task": "description"}
FILES = {
    "Read": "file_path",
    "Edit": "file_path",
    "Write": "file_path",
    "NotebookEdit": "notebook_path",
}


def read_payload():
    try:
        data = json.load(sys.stdin)
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def mcp_tool_name(call_args):
    if not isinstance(call_args, dict):
        return ""
    server = call_args.get("ServerName") or ""
    tool = call_args.get("ToolName") or ""
    if isinstance(server, str) and server.startswith('"') and server.endswith('"'):
        server = server[1:-1]
    if isinstance(tool, str) and tool.startswith('"') and tool.endswith('"'):
        tool = tool[1:-1]
    return f"{server}/{tool}" if server and tool else ""


def transcript_title(path, state):
    # Hooks fire per tool call, so only the bytes appended since the last scan are read.
    if not path:
        return state.get("title_custom") or state.get("title_ai") or ""
    file = Path(path)
    try:
        size = file.stat().st_size
    except OSError:
        return state.get("title_custom") or state.get("title_ai") or ""
    pos = state.get("transcript_pos") or 0
    if size < pos:
        pos = 0
    try:
        with open(file, "rb") as handle:
            handle.seek(pos)
            data = handle.read()
    except OSError:
        return state.get("title_custom") or state.get("title_ai") or ""
    end = data.rfind(b"\n") + 1
    for line in data[:end].splitlines():
        try:
            record = json.loads(line)
        except ValueError:
            continue
        fields = TITLE_RECORDS.get(record.get("type"))
        if fields and record.get(fields[0]):
            state[f"title_{fields[1]}"] = record.get(fields[0])
    state["transcript_pos"] = pos + end
    # A /rename wins over Claude's ai-title, whichever came last.
    return state.get("title_custom") or state.get("title_ai") or ""


def display_name(state, session_title=""):
    # A user /rename wins, then the generated topic, then Claude's one-shot ai-title.
    return (
        session_title
        or state.get("title_custom")
        or state.get("topic")
        or state.get("title_ai")
        or ""
    )


def spawn_topic(tty, agent_pid, gen, prompt):
    # The prompt goes through an unlinked temp file: a pipe could block the hook on a long prompt.
    with tempfile.TemporaryFile() as stdin:
        stdin.write(prompt.encode())
        stdin.seek(0)
        subprocess.Popen(
            [sys.executable, os.path.abspath(__file__), "topic", tty, str(agent_pid), str(gen)],
            stdin=stdin, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            close_fds=True, start_new_session=True,
        )


def update_topic(tty, agent_pid, gen, prompt):
    try:
        import agent_title
    except ImportError:
        return

    topic = agent_title.generate(prompt, current=terminal_title.load(tty, owner=agent_pid).get("topic"))
    if not topic:
        return
    with state_lock(tty):
        cur = terminal_title.load(tty, owner=agent_pid)
        # A newer prompt bumped topic_gen: this result is stale.
        if cur.get("topic_gen") != gen:
            return
        cur["topic"] = topic
        terminal_title.save(tty, {"agent": agent_pid, "topic": topic, "name": display_name(cur)})


@contextmanager


def state_lock(tty):
    # terminal_title.save() merges into the file, but two writers must not read it at once.
    path = terminal_title.state_file(tty, ".wl")
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def parse_args(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("event", nargs="?", default="")
    parser.add_argument("--idle-glyph", default="✳")
    parser.add_argument("--working-glyphs", nargs="*", default=["✶", "✷", "✸", "✹"])
    parser.add_argument("--fallback", default="Claude Code")
    parser.add_argument("--comm-names", nargs="*", default=["claude", ".claude-wrapped"])
    args = parser.parse_args(argv)

    working_glyphs = []
    for item in args.working_glyphs:
        working_glyphs.extend(item.split())
    if not working_glyphs:
        working_glyphs = ["✶", "✷", "✸", "✹"]

    comm_names = []
    for item in args.comm_names:
        comm_names.extend(item.split())
    if not comm_names:
        comm_names = ["claude", ".claude-wrapped"]

    return args.event, args.idle_glyph, working_glyphs, args.fallback, comm_names


def main(argv):
    if argv[:1] == ["topic"] and len(argv) == 4:
        update_topic(argv[1], int(argv[2]), int(argv[3]), sys.stdin.read())
        return 0
    event, idle_glyph, working_glyphs, fallback, comm_names = parse_args(argv)
    payload = read_payload()
    event = event.strip() or str(payload.get("hook_event_name") or "").strip()
    session_id = payload.get("session_id", "")
    if event in ("SessionStart", "UserPromptSubmit", "Stop", "Interrupt", "SessionEnd"):
        # An interrupted tool never posts its exit hook, so drop any stale timer here.
        tool_state.clear(session_id)

    # Hook stdout is captured, so the title goes to the tty Claude holds, not to stdout.
    agent_pid = terminal_title.find_agent(comm_names=comm_names)
    tty = terminal_title.tty_path(agent_pid) if agent_pid else None
    if not tty:
        print("{}")
        return 0

    cur = terminal_title.load(tty, owner=agent_pid)
    transcript_path = payload.get("transcript_path") or cur.get("transcript_path")
    state = dict(cur)
    transcript_title(transcript_path, state)
    name = display_name(state, payload.get("session_title") or "") or cur.get("name") or ""
    title_state = {
        "agent": agent_pid,
        "agy": agent_pid,
        "conversation": session_id,
        "name": name,
        "transcript_path": transcript_path,
        "transcript_pos": state.get("transcript_pos"),
        "title_custom": state.get("title_custom"),
        "title_ai": state.get("title_ai"),
        "idle_glyph": idle_glyph,
        "working_frames": working_glyphs,
        "fallback": fallback,
        "comm_names": comm_names,
    }

    if event == "SessionStart":
        with state_lock(tty):
            terminal_title.save(tty, {**title_state, "working": False})
        terminal_title.start_ticker(tty)

    elif event == "UserPromptSubmit":
        prompt = payload.get("prompt") or ""
        with state_lock(tty):
            gen = (terminal_title.load(tty, owner=agent_pid).get("topic_gen") or 0) + 1
            terminal_title.save(tty, {**title_state, "working": True, "topic_gen": gen})
        if prompt:
            spawn_topic(tty, agent_pid, gen, prompt)
        terminal_title.start_ticker(tty)

    elif event == "PreToolUse":
        raw_tool = payload.get("tool_name", "")
        tool = raw_tool
        if raw_tool == "call_mcp_tool":
            mcp_name = mcp_tool_name(payload.get("tool_input"))
            if mcp_name:
                tool = mcp_name
        tool_input = payload.get("tool_input")
        detail = tool_state.detail_for(tool, tool_input, DESCRIBED, FILES)
        tool_state.save(session_id, tool, call_id=payload.get("tool_use_id"), detail=detail)
        with state_lock(tty):
            terminal_title.save(tty, {**title_state, "working": True})

    elif event in ("PostToolUse", "PostToolUseFailure"):
        tool_state.clear(session_id, call_id=payload.get("tool_use_id"))

    elif event in ("Stop", "Interrupt"):
        with state_lock(tty):
            terminal_title.save(tty, {**title_state, "working": False})

    elif event == "SessionEnd":
        terminal_title.emit_to_tty(tty, "")
        with state_lock(tty):
            terminal_title.save(tty, {**title_state, "working": False})

    print("{}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
