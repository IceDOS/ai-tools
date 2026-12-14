import json

from .kernel_host import ExecResult

STDOUT_MAX_BYTES = 50 * 1024
STDOUT_MAX_LINES = 2_000
REPR_MAX_BYTES = 16 * 1024
REPR_MAX_LINES = 200
STDERR_MAX_BYTES = 16 * 1024
# agy's go-sdk MCP client rejects frames over 16 MiB and never retries the server.
REPLY_MAX_BYTES = 12 * 1024 * 1024
# JSON-RPC envelope and result fields around the serialized content list.
REPLY_ENVELOPE_BYTES = 1024


def truncate_head(text: str, max_bytes: int, max_lines: int) -> tuple[str, bool, int, int]:
    lines = text.splitlines(keepends=True)
    kept, size = [], 0
    for line in lines[:max_lines]:
        size += len(line.encode())
        if size > max_bytes:
            break
        kept.append(line)
    return "".join(kept), len(kept) < len(lines), len(kept), len(lines)


def truncate_tail(text: str, max_bytes: int) -> tuple[str, bool]:
    data = text.encode()
    if len(data) <= max_bytes:
        return text, False
    return data[-max_bytes:].decode(errors="ignore"), True


def format_result(result: ExecResult, child_count: int, usage: dict) -> str:
    parts: list[str] = []
    if result.stdout:
        content, cut, kept, total = truncate_head(result.stdout, STDOUT_MAX_BYTES, STDOUT_MAX_LINES)
        if cut:
            content += (
                f"\n[stdout truncated: {kept} of {total} lines; the data is still in the kernel"
                " — print smaller slices]"
            )
        parts.append(content.rstrip("\n"))
    if result.result is not None:
        content, cut, _, _ = truncate_head(result.result, REPR_MAX_BYTES, REPR_MAX_LINES)
        parts.append(f"Out: {content}" + ("\n[result repr truncated]" if cut else ""))
    if result.stderr:
        content, cut = truncate_tail(result.stderr, STDERR_MAX_BYTES)
        label = "stderr" if result.ok else "Error"
        parts.append(f"{label}:\n{content.rstrip()}" + ("\n[stderr truncated]" if cut else ""))
    if child_count:
        parts.append(f"[rlm children: {child_count}, usage: {json.dumps(usage)}]")
    return "\n".join(parts) if parts else "(no output)"


def reply_bytes(text: str, images: list[dict]) -> int:
    """Serialized bytes of one tools/call reply, envelope included."""
    content = [{"type": "text", "text": text}]
    content.extend({"type": "image", "data": img["data"], "mimeType": img["mime"]} for img in images)
    return len(json.dumps(content, separators=(",", ":"), ensure_ascii=False).encode()) + REPLY_ENVELOPE_BYTES


def _image_bytes(img: dict) -> int:
    return int(img["bytes"]) if "bytes" in img else len(img["data"]) * 3 // 4


def _size(n: int) -> str:
    if n < 1024 * 1024:
        return f"{n / 1024:.0f} KB"
    return f"{n / (1024 * 1024):.1f} MB"


def _note(dropped: list[tuple[int, dict]], would_be: int, max_bytes: int) -> str:
    if not dropped:
        return ""
    items = ", ".join(f"#{i} ({img['mime']}, {_size(_image_bytes(img))})" for i, img in dropped)
    return (
        f"\n[dropped {items}: the full reply was {_size(would_be)},"
        f" over the {_size(max_bytes)} reply budget]"
    )


def cap_text(text: str, max_bytes: int = REPLY_MAX_BYTES) -> str:
    """Truncate plain text so a text-only reply fits max_bytes."""
    if reply_bytes(text, []) <= max_bytes:
        return text
    marker = "\n[reply text truncated to fit the reply budget]"
    data = text.encode()
    for _ in range(8):
        excess = reply_bytes(data.decode(errors="ignore") + marker, []) - max_bytes
        if excess <= 0:
            return data.decode(errors="ignore") + marker
        if excess >= len(data):
            return marker.strip()
        data = data[:-excess]
    return marker.strip()


def fit_reply(text: str, images: list[dict], max_bytes: int = REPLY_MAX_BYTES) -> tuple[str, list[dict]]:
    """Trim a reply under max_bytes: drop trailing images with a note, then truncate text if still over."""
    text = str(text)
    if reply_bytes(text, images) <= max_bytes:
        return text, images
    would_be = reply_bytes(text, images)
    kept = list(images)
    dropped: list[tuple[int, dict]] = []
    while kept:
        note = _note(dropped, would_be, max_bytes)
        candidate = text + note
        if reply_bytes(candidate, kept) <= max_bytes:
            return candidate, kept
        dropped.insert(0, (len(kept), kept.pop()))
    note = _note(dropped, would_be, max_bytes)
    if note:
        room = max(1, max_bytes - len(note.encode()) - REPLY_ENVELOPE_BYTES)
        return cap_text(text, room) + note, []
    return cap_text(text, max_bytes), []
