"""agent-relay ID, groups and peer count for the agent status line."""

import json
import math
import os
import re
import time
from pathlib import Path


def _root() -> Path:
    if p := os.environ.get("AGENT_RELAY_ROOT"):
        return Path(p)
    return Path(os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}") / "agent-relay"


def _state_dir(state_dir=None) -> Path:
    """agent-relay's state dir (group files), beside but not inside the runtime root."""
    if state_dir:
        return Path(state_dir)
    if p := os.environ.get("AGENT_RELAY_STATE"):
        return Path(p)
    base = os.environ.get("XDG_STATE_HOME") or Path.home() / ".local" / "state"
    return Path(base) / "icedos" / "agent-relay"


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def _ancestors(pid: int) -> list[int]:
    out = []
    while pid > 1 and len(out) < 32:
        out.append(pid)
        try:
            stat = Path(f"/proc/{pid}/stat").read_text()
            pid = int(stat[stat.rindex(")") + 2:].split()[1])
        except (OSError, ValueError):
            break
    return out


def groups_of(rec: dict) -> list[str]:
    """Groups a session record belongs to; older records carry a single `group`."""
    many = rec.get("groups")
    if isinstance(many, list):
        found = [g for g in many if isinstance(g, str) and g]
        if found:
            return found
    one = rec.get("group")
    return [one] if isinstance(one, str) and one else []


def member_groups(state_dir, sid: str) -> list[str]:
    """Groups whose file lists this session, so membership outlives a stale session record."""
    found = []
    for f in sorted((state_dir / "groups").glob("*.json")):
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", f.stem):
            continue
        try:
            members = json.loads(f.read_text()).get("members")
        except (OSError, ValueError, AttributeError):
            continue
        if isinstance(members, list) and sid in members:
            found.append(f.stem)
    return found


def group_names(state_dir, groups) -> dict[str, str]:
    names = {}
    for gid in groups:
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", gid):
            continue
        try:
            name = json.loads((state_dir / "groups" / f"{gid}.json").read_text()).get("name")
        except (OSError, ValueError, AttributeError):
            continue
        if isinstance(name, str) and name:
            names[gid] = name
    return names


def group_label(groups, names=None) -> str | None:
    """`name1,gid2` for up to two groups; past two, the first name and how many more."""
    labels = [(names or {}).get(g, g) for g in groups]
    if not labels:
        return None
    if len(labels) <= 2:
        return ",".join(labels)
    return f"{labels[0]}+{len(labels) - 1}"


def segment(pids=None, root=None, alive=None, state_dir=None):
    if os.environ.get("ALIMIT_RELAY_SEGMENT") == "0":
        return None
    root = Path(root) if root else _root()
    alive = alive or _alive
    recs = []
    for f in (root / "sessions").glob("*.json"):
        try:
            recs.append(json.loads(f.read_text()))
        except (OSError, ValueError):
            continue
    recs = [r for r in recs if alive(r.get("pid", 0))]
    by_pid = {r["pid"]: r for r in recs}
    me = next((by_pid[p] for p in (pids or _ancestors(os.getppid())) if p in by_pid), None)
    if not me:
        return None
    groups = groups_of(me)
    for gid in member_groups(_state_dir(state_dir), me["id"]):
        if gid not in groups:
            groups.append(gid)
    mine = set(groups)
    peers = sum(1 for r in recs if r["id"] != me["id"] and mine & set(groups_of(r)))
    parts = [f"relay {me['id']}"]
    label = group_label(groups, group_names(_state_dir(state_dir), groups) if groups else {})
    if label:
        parts.append(f"g {label}")
    if peers:
        parts.append(f"{peers} peer{'s' if peers != 1 else ''}")
    return " · ".join(parts)


def _round_pct(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    # JavaScript Math.round rounds halves toward +infinity.
    return int(math.floor(value + 0.5))


def write_live(payload, pids=None, root=None):
    """Write the agent's plain model/context/thinking level for the relay card; no session means no file."""
    from . import cli

    payload = payload if isinstance(payload, dict) else {}
    root = Path(root) if root else _root()
    recs = []
    for f in (root / "sessions").glob("*.json"):
        try:
            rec = json.loads(f.read_text())
        except (OSError, ValueError):
            continue
        if isinstance(rec, dict):
            recs.append(rec)
    recs = [r for r in recs if _alive(r.get("pid", 0))]
    by_pid = {r["pid"]: r for r in recs if "pid" in r}
    me = next((by_pid[p] for p in (pids or _ancestors(os.getppid())) if p in by_pid), None)
    if not me:
        return
    rid = me.get("id")
    if not isinstance(rid, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", rid):
        return

    provider = payload.get("provider")
    if not isinstance(provider, str) or not provider:
        provider = None
    model = cli.model_name(payload)
    compact = cli._auto_compact_window() if provider == "claude" else None
    pct = _round_pct(cli.context_pct(payload, compact))
    model_obj = payload.get("model")
    effort = cli._model_level(payload, model_obj) if isinstance(model_obj, dict) else None
    if not isinstance(effort, str) or not effort:
        effort = None

    live_dir = Path(f"{root}-live")
    target = live_dir / f"{rid}.json"
    try:
        current = json.loads(target.read_text())
    except (OSError, ValueError):
        current = None
    if isinstance(current, dict) and current.get("model") == model and current.get("provider") == provider \
            and _round_pct(current.get("contextPct")) == pct and current.get("effort") == effort:
        return

    record = {}
    if model is not None:
        record["model"] = model
    if provider is not None:
        record["provider"] = provider
    if pct is not None:
        record["contextPct"] = pct
    if effort is not None:
        record["effort"] = effort
    record["ts"] = int(time.time() * 1000)

    live_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        os.chmod(live_dir, 0o700)
    except OSError:
        pass
    tmp = live_dir / f".{rid}.{os.getpid()}.tmp"
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as handle:
            json.dump(record, handle)
        os.chmod(tmp, 0o600)
        os.replace(tmp, target)
    except Exception:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise
