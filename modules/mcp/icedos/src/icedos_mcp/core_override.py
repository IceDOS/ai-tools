"""Point the config flake's `icedos` input (core) at a local checkout, and put it back."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
from pathlib import Path
from typing import Any

from .config_files import base_url

CORE_URL = "github:icedos/core"

# A core checkout has both; module repos only have flake.nix/modules.
CORE_MARKERS = ("lib/repl-context.nix", "lib/icedos.nix")

# The two files a switch rewrites, restored together as one unit.
FILES = ("flake.nix", "flake.lock")

# Line-anchored, then filtered against comments and strings, so only a live pin is rewritten.
_URL_RE = re.compile(r'(?m)^(?P<lead>[ \t]*)(?:inputs\.)?icedos\.url[ \t]*=[ \t]*"(?P<url>[^"]*)"')

# The shapes this tool rewrites; a set form like `inputs.icedos = { url = ...; };` is not one.
NO_URL = (
    'flake.nix has no `icedos.url = "<url>";` line to point at a checkout: only '
    '`icedos.url = "<url>";` or `inputs.icedos.url = "<url>";` can be rewritten, not '
    "`inputs.icedos = { url = ...; };`"
)

# Spliced into a Nix string unescaped, any of these injects into or breaks flake.nix.
UNSAFE = ('"', "\\", "${")


def is_core(repo: str) -> bool:
    """True for the `core` name or any flake url of the icedos/core repo."""
    name = repo.strip()
    return name.lower() == "core" or base_url(name) == CORE_URL


def looks_like_core(path: Path) -> bool:
    """True when `path` holds the files only an icedos/core checkout has."""
    return all((path / marker).is_file() for marker in CORE_MARKERS)


def _string(text: str, i: int, spans: list[tuple[int, int]]) -> int:
    """Skip a `"..."` string from `i`, following `${ }` interpolations, and record its span."""
    start, n, i = i, len(text), i + 1
    while i < n:
        if text[i] == "\\":
            i += 2
        elif text.startswith("${", i):
            i = _code(text, i + 2, spans, True)
        elif text[i] == '"':
            i += 1
            break
        else:
            i += 1
    spans.append((start, min(i, n)))
    return min(i, n)


def _indented(text: str, i: int, spans: list[tuple[int, int]]) -> int:
    """Skip an indented string from `i`; `''$` and `''\\` escape, `${` interpolates."""
    start, n, i = i, len(text), i + 2
    while i < n:
        if text.startswith(("''$", "''\\"), i) or text[i : i + 3] == "'''":
            i += 3
        elif text.startswith("${", i):
            i = _code(text, i + 2, spans, True)
        elif text.startswith("''", i):
            i += 2
            break
        else:
            i += 1
    spans.append((start, min(i, n)))
    return min(i, n)


def _code(text: str, i: int, spans: list[tuple[int, int]], close: bool = False) -> int:
    """Skip code, recording comments and strings; `close` stops at the `}` of an interpolation."""
    n, depth = len(text), 0
    while i < n:
        if text[i] == '"':
            i = _string(text, i, spans)
        elif text.startswith("''", i):
            i = _indented(text, i, spans)
        elif text[i] == "#":
            end = text.find("\n", i)
            end = n if end == -1 else end
            spans.append((i, end))
            i = end
        elif text.startswith("/*", i):
            end = text.find("*/", i + 2)
            end = n if end == -1 else end + 2
            spans.append((i, end))
            i = end
        elif close and text[i] == "}":
            if depth == 0:
                return i + 1
            depth -= 1
            i += 1
        elif close and text[i] == "{":
            depth += 1
            i += 1
        else:
            i += 1
    return n


def _masked(text: str) -> list[tuple[int, int]]:
    """Spans of comments and strings, so a pin inside either never counts."""
    spans: list[tuple[int, int]] = []
    _code(text, 0, spans)
    return spans


def _live(text: str) -> list[re.Match[str]]:
    """The `icedos.url` assignments outside comments and strings."""
    spans = _masked(text)
    return [m for m in _URL_RE.finditer(text) if not any(x <= m.start() < y for x, y in spans)]


def _one(text: str) -> re.Match[str] | None:
    """The single live `icedos.url` line; two of them is an error, never a guess."""
    found = _live(text)
    if len(found) > 1:
        raise ValueError("flake.nix has more than one live `icedos.url` line, so which one to use is unclear")
    return found[0] if found else None


def read_url(text: str) -> str | None:
    """The `inputs.icedos.url` value in a flake.nix text, or None."""
    m = _one(text)
    return m["url"] if m else None


def write_url(text: str, url: str) -> str:
    """`text` with the `inputs.icedos.url` value replaced by `url`."""
    m = _one(text)
    if m is None:
        raise ValueError(NO_URL)
    start, end = m.span("url")
    return text[:start] + url + text[end:]


def checkout_url(path: str) -> str:
    """`path:<resolved>` for a core checkout, or an error saying why it is not one."""
    local = Path(path.removeprefix("path:")).expanduser().resolve()
    for bad in UNSAFE:
        if bad in str(local):
            raise ValueError(f"'{local}' cannot be pinned: a `{bad}` in the path would break the flake.nix url")
    if not (local / "flake.nix").is_file():
        raise FileNotFoundError(f"'{local}' has no flake.nix, so it is not an icedos repo checkout")
    if not looks_like_core(local):
        raise ValueError(f"'{local}' is not a core checkout: no {' or '.join(CORE_MARKERS)}")
    return f"path:{local}"


def checkout(root: Path | None) -> str | None:
    """The core checkout the config at `root` builds from, when its input is a `path:`."""
    if root is None:
        return None
    url = read_url(_text(root / "flake.nix") or "") or ""
    local = url.removeprefix("path:")
    return local if url.startswith("path:") and Path(local).is_dir() else None


def live_store(root: Path) -> Path:
    """Where the live config's core originals live: outside the config repo and its `.state`."""
    home = os.environ.get("XDG_STATE_HOME") or Path.home() / ".local" / "state"
    key = hashlib.sha256(str(root.resolve()).encode()).hexdigest()[:16]
    return Path(home) / "icedos-mcp" / "core-override" / key


def _text(path: Path) -> str | None:
    """Raw text with no newline translation, so a rewrite round-trips the bytes."""
    try:
        return path.read_bytes().decode()
    except (OSError, UnicodeDecodeError):
        return None


def _state(store: Path) -> dict[str, str] | None:
    """`{url, path}` saved with the override: the original core url and the checkout."""
    try:
        state = json.loads(_text(store / "state.json") or "")
    except ValueError:
        return None
    if not isinstance(state, dict) or not state.get("url") or not state.get("path"):
        return None
    return state


def _save(root: Path, store: Path, state: dict[str, str]) -> None:
    """Snapshot the originals in `store`, before the first write to the config."""
    store.mkdir(mode=0o700, parents=True, exist_ok=True)
    for rel in FILES:
        src = root / rel
        if src.is_file():
            _ = (store / rel).write_bytes(src.read_bytes())
        else:
            (store / rel).unlink(missing_ok=True)
    _ = (store / "state.json").write_text(json.dumps(state, indent=2))


def _stale(state: dict[str, str], current: str | None) -> bool:
    """True when flake.nix holds some other url than the one this store's override wrote."""
    return current is not None and current != f"path:{state['path']}"


def status(root: Path, store: Path) -> dict[str, Any] | None:
    """The override a store holds for `root`: its original url and the checkout in use."""
    state = _state(store)
    if state is None:
        return None
    override = f"path:{state['path']}"
    current = read_url(_text(root / "flake.nix") or "")
    return {"url": state["url"], "override": override, "active": current == override}


def overrides(root: Path, store: Path) -> dict[str, str]:
    """`{core url: overrideUrl}` while the override is in effect, for the listings."""
    info = status(root, store)
    return {info["url"]: info["override"]} if info and info["active"] else {}


def apply(root: Path, repo: str, path: str, store: Path) -> dict[str, Any]:
    """Point `root`'s core input at `path`, or put the originals back when `path` is empty."""
    if not is_core(repo):
        raise ValueError(f"'{repo}' is not core, and core is the config flake's input, not a repository")
    flake = root / "flake.nix"
    text = flake.read_bytes().decode()
    if not path:
        return clear(root, store)
    url = checkout_url(path)
    warnings: list[str] = []
    current = read_url(text)
    state = _state(store)
    if state is not None and _stale(state, current):
        # The url moved outside the tool, so the saved originals belong to another flake state.
        state = None
        warnings.append("the earlier override was changed outside the tool, so its originals were saved again")
    if state is None:
        if current is None:
            raise ValueError(NO_URL)
        state = {"url": current, "path": url.removeprefix("path:")}
        _save(root, store, state)
    elif state["path"] != url.removeprefix("path:"):
        # A second set only moves the target; the originals stay the ones saved first.
        state["path"] = url.removeprefix("path:")
        _ = (store / "state.json").write_text(json.dumps(state, indent=2))
    _ = flake.write_bytes(write_url(text, url).encode())
    return {"url": state["url"], "override": url, "restored": [], "warnings": warnings}


def _put_back(root: Path, store: Path, url: str | None) -> tuple[list[str], list[str]]:
    """Restore flake.nix (url line, else the saved copy) and flake.lock bytes."""
    restored: list[str] = []
    warnings: list[str] = []
    flake = root / "flake.nix"
    text = _text(flake)
    # Only the url line goes back, so an edit to another line survives the clear.
    if url is not None and text is not None and read_url(text) is not None:
        _ = flake.write_bytes(write_url(text, url).encode())
        restored.append("flake.nix")
    elif (store / "flake.nix").is_file():
        _ = flake.write_bytes((store / "flake.nix").read_bytes())
        restored.append("flake.nix")
        warnings.append("flake.nix lost its icedos url line, so the saved copy was written back")
    lock = root / "flake.lock"
    if (store / "flake.lock").is_file():
        _ = lock.write_bytes((store / "flake.lock").read_bytes())
        restored.append("flake.lock")
    elif lock.is_file():
        # No such file before the switch, so nothing may be left behind.
        lock.unlink()
    return restored, warnings


def _recover(root: Path, store: Path) -> dict[str, Any]:
    """Clear a store whose state.json is gone, from the flake snapshots it still holds."""
    saved = _text(store / "flake.nix")
    if saved is None:
        return {
            "url": read_url(_text(root / "flake.nix") or "") or CORE_URL,
            "override": "",
            "restored": [],
            "warnings": ["no core override was set"],
        }
    url = read_url(saved)
    restored, warnings = _put_back(root, store, url)
    shutil.rmtree(store, ignore_errors=True)
    warnings.insert(0, "the override's state.json was lost, so its flake snapshots were put back")
    return {"url": url or CORE_URL, "override": "", "restored": restored, "warnings": warnings}


def clear(root: Path, store: Path) -> dict[str, Any]:
    """Put the saved url back in flake.nix, restore flake.lock bytes, drop the store."""
    state = _state(store)
    if state is None:
        return _recover(root, store)
    current = read_url(_text(root / "flake.nix") or "")
    if _stale(state, current):
        return {
            "url": state["url"],
            "override": "",
            "restored": [],
            "warnings": [
                f"the core url was changed outside the tool, so nothing was restored; its saved original is {state['url']}"
            ],
        }
    restored, warnings = _put_back(root, store, state["url"])
    shutil.rmtree(store, ignore_errors=True)
    return {"url": state["url"], "override": "", "restored": restored, "warnings": warnings}


def masked(root: Path, store: Path) -> dict[str, str]:
    """The flake files as they read without this override: flake.nix loses only the url."""
    info = status(root, store)
    if info is None or not info["active"]:
        return {}
    out: dict[str, str] = {}
    flake_text = _text(root / "flake.nix")
    if flake_text is not None:
        out["flake.nix"] = write_url(flake_text, info["url"])
    lock_text = _text(store / "flake.lock")
    if lock_text is not None:
        out["flake.lock"] = lock_text
    return out
