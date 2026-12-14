import base64
import json
import os
import queue
import subprocess
import sys
import threading
import time
from pathlib import Path

from rlm_mcp.output import REPLY_MAX_BYTES, cap_text, fit_reply, reply_bytes


def image(size: int, mime: str = "image/png") -> dict:
    return {"data": base64.b64encode(bytes(size)).decode(), "mime": mime, "bytes": size}


def test_reply_under_budget_is_untouched():
    imgs = [image(1000), image(2000)]
    text, kept = fit_reply("hello", imgs, max_bytes=100_000)
    assert (text, kept) == ("hello", imgs)


def test_reply_drops_images_over_budget_and_names_them():
    cap = 2 * 1024 * 1024
    imgs = [image(700_000) for _ in range(4)]
    text, kept = fit_reply("hello", imgs, max_bytes=cap)
    assert reply_bytes(text, kept) <= cap
    assert len(kept) == 2 and kept == imgs[:2]
    assert "dropped #3 (image/png," in text and "#4 (image/png," in text
    assert "over the 2.0 MB reply budget" in text


def test_cap_text_truncates_over_budget():
    out = cap_text("x" * 20_000, max_bytes=10_000)
    assert reply_bytes(out, []) <= 10_000
    assert out.endswith("[reply text truncated to fit the reply budget]")


def _spawn_server(settings):
    import rlm_mcp

    package_root = Path(rlm_mcp.__file__).resolve().parent.parent
    pythonpath = os.pathsep.join(p for p in (str(package_root), os.environ.get("PYTHONPATH", "")) if p)
    env = {
        **os.environ,
        "RLM_AGY": str(settings.agy),
        "RLM_KERNEL": str(settings.kernel),
        "RLM_PYTHON": sys.executable,
        "PLUGIN_DATA": str(settings.data_dir),
        "RLM_MAX_DEPTH": "2",
        "RLM_CHILD_TIMEOUT": "1m",
        "RLM_CHILD_LOG": "1",
        "RLM_SNAPSHOTS": "1",
        "RLM_RUNNER": "agy",
        "RLM_AGY_PID": "4242",
        "PYTHONPATH": pythonpath,
    }
    return subprocess.Popen(
        [sys.executable, "-m", "rlm_mcp", "serve"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
    )


def _pump(proc):
    lines, errors = queue.Queue(), []

    def read_lines():
        for line in proc.stdout:
            lines.put(line)

    def read_errors():
        errors.append(proc.stderr.read().decode(errors="replace"))

    threading.Thread(target=read_lines, daemon=True).start()
    threading.Thread(target=read_errors, daemon=True).start()
    return lines, errors


def _send(proc, msg):
    proc.stdin.write((json.dumps(msg) + "\n").encode())
    proc.stdin.flush()


def _recv(lines, errors, want_id=None, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            raw = lines.get(timeout=0.2)
        except queue.Empty:
            continue
        msg = json.loads(raw)
        if want_id is None or msg.get("id") == want_id:
            return raw, msg
    raise TimeoutError(f"no reply for id {want_id}; stderr: {''.join(errors)[-1000:]}")


def test_ipython_reply_with_four_large_pngs_stays_under_budget(settings, tmp_path):
    proc = _spawn_server(settings)
    try:
        lines, errors = _pump(proc)
        _send(proc, {
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                       "clientInfo": {"name": "pytest", "version": "1"}},
        })
        _recv(lines, errors, 1)
        _send(proc, {"jsonrpc": "2.0", "method": "notifications/initialized"})
        paths = []
        for i in range(4):
            path = tmp_path / f"big{i}.png"
            path.write_bytes(b"\x89PNG\r\n\x1a\n" + os.urandom(4_000_000))
            paths.append(str(path))
        code = "for path in %r:\n    show_image(path)\n" % paths
        _send(proc, {
            "jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": {"name": "ipython", "arguments": {"code": code}},
        })
        raw, msg = _recv(lines, errors, 2)
        content = msg["result"]["content"]
        text = content[0]["text"]
        assert len(raw) <= REPLY_MAX_BYTES, f"reply line is {len(raw)} bytes"
        assert len(content) == 3, f"expected 1 text + 2 images, got {len(content)} items"
        assert "dropped #3 (image/png," in text and "#4 (image/png," in text
        assert "over the 12.0 MB reply budget" in text
        print(f"\nmax serialized reply: {len(raw)} bytes (budget {REPLY_MAX_BYTES})")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=3)
