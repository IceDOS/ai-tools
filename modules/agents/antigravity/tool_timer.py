"""agy hook: note the tool agy is running, for the terminal title.

agy runs hook commands synchronously, so this stays a single JSON read and one file write.
"""
import json
import os
import sys

from pathlib import Path
# Fallback path when running from the repo tree instead of nix store.
_LIB = Path(__file__).resolve().parent.parent / "lib" / "terminal-title"
if _LIB.is_dir() and str(_LIB) not in sys.path:
    sys.path.insert(0, str(_LIB))
import tool_state

# agy blocks a tool call unless PreToolUse answers with a decision; "ask" is its own permission
# flow (prompt the user, honouring the always-allow cache). An empty answer denies the call.
DECISION = {"decision": "ask"}

# Live agy tool names/keys (verified against 1.5.29). Older names stay as fallbacks.
DESCRIBED = {"run_command": "toolSummary"}
FILES = {"read_file": "Path", "write_file": "Path", "edit_file": "Path"}
LEGACY_DESCRIBED = {"run_command": "explanation"}
LEGACY_FILES = {"view_file": "AbsolutePath", "write_to_file": "TargetFile"}


def read_payload():
    try:
        payload = json.load(sys.stdin)
    except ValueError:
        return {}
    return payload if isinstance(payload, dict) else {}


def arg(args, key):
    """One call_mcp_tool argument; agy JSON-encodes each value, so a server name arrives quoted."""
    value = args.get(key) if isinstance(args, dict) else None
    if isinstance(value, str):
        try:
            decoded = json.loads(value)
        except ValueError:
            return value
        return decoded if isinstance(decoded, str) else value
    return ""


def tool_name(call):
    """The tool agy runs; an MCP call is named `server/tool`, the way agy's own tool row shows it."""
    name = call.get("name") or ""
    if name == "call_mcp_tool":
        server, tool = arg(call.get("args"), "ServerName"), arg(call.get("args"), "ToolName")
        if server and tool:
            return f"{server}/{tool}"
    return name


def _decoded_args(call):
    args = call.get("args") if isinstance(call, dict) else None
    if not isinstance(args, dict):
        return {}
    return {key: arg(args, key) for key in args}


def call_detail(call):
    tool = tool_name(call)
    args = _decoded_args(call)
    found = tool_state.detail_for(tool, args, DESCRIBED, FILES)
    if found is None:
        found = tool_state.detail_for(tool, args, LEGACY_DESCRIBED, LEGACY_FILES)
    return found


def main(argv):
    event = (argv[0] if argv else "").strip()
    payload = read_payload()
    event = event or str(payload.get("hookEventName") or "").strip()
    conversation = payload.get("conversationId")
    call = payload.get("toolCall") or {}
    if event == "PreToolUse":
        tool = tool_name(call)
        try:
            detail = call_detail(call)
        except Exception:
            detail = None
        try:
            tool_state.save(
                conversation,
                tool,
                call.get("id"),
                payload.get("stepIdx"),
                pid=os.getppid(),
                detail=detail,
            )
        except Exception:
            pass
        print(json.dumps(DECISION))
        return 0
    if event == "PostToolUse":
        # PostToolUse clears by id; Stop clears unless a NO_TOOL_CALL turn still runs background tools.
        tool_state.clear(conversation, call.get("id"))
    if event == "Stop" and (payload.get("fullyIdle") is True or payload.get("terminationReason") != "NO_TOOL_CALL"):
        tool_state.clear(conversation)
    print("{}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
