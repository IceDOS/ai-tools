import json
import os
import stat
from pathlib import Path

import pytest

from alimit import cli, relay


def _rec(root, rid, pid, group=None):
    d = root / "sessions"
    d.mkdir(parents=True, exist_ok=True)
    (d / f"{rid}.json").write_text(json.dumps({"id": rid, "kind": "claude", "pid": pid, "group": group}))


def test_no_record(tmp_path):
    assert relay.segment([10], root=tmp_path, alive=lambda p: True) is None


def test_single(tmp_path):
    _rec(tmp_path, "3f2a9", 20)
    assert relay.segment([10, 20], root=tmp_path, alive=lambda p: True) == "relay 3f2a9"


def test_group_without_peers(tmp_path):
    _rec(tmp_path, "3f2a9", 20, "g1")
    _rec(tmp_path, "cccc3", 50, "g2")
    assert relay.segment([20], root=tmp_path, alive=lambda p: True) == "relay 3f2a9 · g g1"


def test_group_and_peers(tmp_path):
    _rec(tmp_path, "3f2a9", 20, "g1")
    _rec(tmp_path, "aaaa1", 30, "g1")
    _rec(tmp_path, "bbbb2", 40, "g1")
    alive = lambda p: p != 40
    assert relay.segment([20], root=tmp_path, alive=alive) == "relay 3f2a9 · g g1 · 1 peer"
    assert relay.segment([20], root=tmp_path, alive=lambda p: True) == "relay 3f2a9 · g g1 · 2 peers"


def _rec_groups(root, rid, pid, groups):
    d = root / "sessions"
    d.mkdir(parents=True, exist_ok=True)
    (d / f"{rid}.json").write_text(json.dumps({"id": rid, "kind": "claude", "pid": pid, "groups": groups}))


def _group_file(state_dir, gid, name=None):
    d = state_dir / "groups"
    d.mkdir(parents=True, exist_ok=True)
    payload = {"id": gid, "members": []} | ({"name": name} if name else {})
    (d / f"{gid}.json").write_text(json.dumps(payload))


def test_two_groups_are_listed(tmp_path):
    _rec_groups(tmp_path, "3f2a9", 20, ["g1", "g2"])
    assert relay.segment([20], root=tmp_path, alive=lambda p: True, state_dir=tmp_path / "state") == "relay 3f2a9 · g g1,g2"


def test_group_names_replace_ids(tmp_path):
    state = tmp_path / "state"
    _group_file(state, "g1", "planner")
    _group_file(state, "g2")
    _rec_groups(tmp_path, "3f2a9", 20, ["g1", "g2"])
    assert relay.segment([20], root=tmp_path, alive=lambda p: True, state_dir=state) == "relay 3f2a9 · g planner,g2"


def test_three_groups_truncate_to_first_plus_count(tmp_path):
    state = tmp_path / "state"
    _group_file(state, "g1", "planner")
    _rec_groups(tmp_path, "3f2a9", 20, ["g1", "g2", "g3"])
    assert relay.segment([20], root=tmp_path, alive=lambda p: True, state_dir=state) == "relay 3f2a9 · g planner+2"


def test_old_single_group_record_still_renders(tmp_path):
    _rec(tmp_path, "3f2a9", 20, "g1")
    assert relay.segment([20], root=tmp_path, alive=lambda p: True) == "relay 3f2a9 · g g1"


def test_peers_are_the_union_over_all_groups(tmp_path):
    _rec_groups(tmp_path, "3f2a9", 20, ["g1", "g2"])
    _rec_groups(tmp_path, "aaaa1", 30, ["g1"])
    _rec_groups(tmp_path, "bbbb2", 40, ["g2"])
    _rec_groups(tmp_path, "cccc3", 50, ["g3"])
    _rec(tmp_path, "dddd4", 60, "g1")
    out = relay.segment([20], root=tmp_path, alive=lambda p: True)
    assert out == "relay 3f2a9 · g g1,g2 · 3 peers"


def test_membership_only_in_the_group_file(tmp_path):
    state = tmp_path / "state"
    (state / "groups").mkdir(parents=True)
    (state / "groups" / "g1.json").write_text(json.dumps({"id": "g1", "members": ["3f2a9"]}))
    _rec(tmp_path, "3f2a9", 20)  # a stale record that never learned its group
    out = relay.segment([20], root=tmp_path, alive=lambda p: True, state_dir=state)
    assert out == "relay 3f2a9 · g g1"


def test_group_file_membership_still_counts_peers(tmp_path):
    state = tmp_path / "state"
    (state / "groups").mkdir(parents=True)
    (state / "groups" / "g1.json").write_text(json.dumps({"id": "g1", "members": ["3f2a9"]}))
    _rec(tmp_path, "3f2a9", 20)
    _rec(tmp_path, "aaaa1", 30, "g1")
    out = relay.segment([20], root=tmp_path, alive=lambda p: True, state_dir=state)
    assert out == "relay 3f2a9 · g g1 · 1 peer"


def test_a_bad_group_id_is_not_a_path(tmp_path):
    state = tmp_path / "state"
    _rec_groups(tmp_path, "3f2a9", 20, ["../../etc/passwd"])
    out = relay.segment([20], root=tmp_path, alive=lambda p: True, state_dir=state)
    assert out == "relay 3f2a9 · g ../../etc/passwd"


def test_disabled(tmp_path, monkeypatch):
    _rec(tmp_path, "3f2a9", 20)
    monkeypatch.setenv("ALIMIT_RELAY_SEGMENT", "0")
    assert relay.segment([20], root=tmp_path, alive=lambda p: True) is None


def test_render_prompt_relay(monkeypatch):
    monkeypatch.setattr(cli.relay, "segment", lambda: "relay 3f2a9 · g g1 · 1 peer")
    out = cli.render_prompt({}, [], 0)
    assert "relay 3f2a9 · g g1 · 1 peer" in out

@pytest.fixture(autouse=True)
def _parent_is_the_agent(monkeypatch):
    # In a Nix build the parent is PID 1, which _ancestors skips.
    monkeypatch.setattr(relay, "_ancestors", lambda pid: [pid])


def _live_path(root, rid):
    return Path(f"{root}-live") / f"{rid}.json"


def test_write_live_writes_plain_record_with_private_modes(tmp_path, monkeypatch):
    root = tmp_path / "relay"
    _rec(root, "3f2a9", os.getppid())
    monkeypatch.setattr(relay.time, "time", lambda: 1000.0)
    payload = {
        "provider": "claude",
        "model": {"display_name": "\x1b[31mOpus 5.5\x1b[0m", "id": "claude-opus-5-5"},
        "effort": {"level": "high"},
        "context_window": {"used_percentage": 42.6},
    }
    relay.write_live(payload, root=root)
    path = _live_path(root, "3f2a9")
    data = json.loads(path.read_text())
    assert data == {"model": "Opus 5.5", "provider": "claude", "contextPct": 43, "effort": "high", "ts": 1_000_000}
    assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
    assert stat.S_IMODE(path.stat().st_mode) == 0o600


def test_write_live_keeps_ts_for_unchanged_rounded_context(tmp_path, monkeypatch):
    root = tmp_path / "relay"
    _rec(root, "3f2a9", os.getppid())
    now = {"v": 1000.0}
    monkeypatch.setattr(relay.time, "time", lambda: now["v"])
    payload = {"provider": "claude", "model": {"display_name": "Opus 5.5"},
               "context_window": {"used_percentage": 61.6}}
    relay.write_live(payload, root=root)
    path = _live_path(root, "3f2a9")
    first = path.read_text()
    first_mtime = path.stat().st_mtime_ns
    now["v"] = 2000.0
    relay.write_live({**payload, "context_window": {"used_percentage": 62.4}}, root=root)
    assert path.read_text() == first
    assert path.stat().st_mtime_ns == first_mtime
    assert json.loads(first)["ts"] == 1_000_000
    relay.write_live({**payload, "context_window": {"used_percentage": 63.0}}, root=root)
    changed = json.loads(path.read_text())
    assert (changed["contextPct"], changed["ts"]) == (63, 2_000_000)
    now["v"] = 3000.0
    relay.write_live({**payload, "model": {"display_name": "Opus 6"},
                      "context_window": {"used_percentage": 63.0}}, root=root)
    changed = json.loads(path.read_text())
    assert (changed["model"], changed["ts"]) == ("Opus 6", 3_000_000)


def test_write_live_rounds_context_pct_like_js_math_round(tmp_path, monkeypatch):
    root = tmp_path / "relay"
    _rec(root, "3f2a9", os.getppid())
    monkeypatch.setattr(relay.time, "time", lambda: 1000.0)
    relay.write_live({"provider": "claude", "model": {"display_name": "M"},
                      "context_window": {"used_percentage": 62.5}}, root=root)
    assert json.loads(_live_path(root, "3f2a9").read_text())["contextPct"] == 63


def test_write_live_ignores_the_segment_hide_flag(tmp_path, monkeypatch):
    root = tmp_path / "relay"
    _rec(root, "3f2a9", os.getppid())
    monkeypatch.setenv("ALIMIT_RELAY_SEGMENT", "0")
    assert relay.segment([os.getppid()], root=root) is None
    relay.write_live({"provider": "claude", "model": {"display_name": "M"},
                      "context_window": {"used_percentage": 10}}, root=root)
    assert _live_path(root, "3f2a9").exists()


def test_write_live_does_nothing_without_a_session(tmp_path):
    root = tmp_path / "relay"
    relay.write_live({"provider": "claude", "model": {"display_name": "M"}}, root=root)
    assert not (tmp_path / "relay-live").exists()


def test_write_live_skips_a_session_without_an_id(tmp_path):
    root = tmp_path / "relay"
    d = root / "sessions"
    d.mkdir(parents=True)
    (d / "bad.json").write_text(json.dumps({"pid": os.getppid()}))
    relay.write_live({"provider": "claude", "model": {"display_name": "M"}}, root=root)
    assert not (tmp_path / "relay-live").exists()


def test_write_live_antigravity_sample(tmp_path, monkeypatch):
    root = tmp_path / "relay"
    _rec(root, "3f2a9", os.getppid())
    monkeypatch.setattr(relay.time, "time", lambda: 1000.0)
    payload = {"provider": "antigravity",
               "model": {"display_name": "Gemini 3.8 Flash (High)", "effort": "High"},
               "context_window": {"used_percentage": 57.4}}
    relay.write_live(payload, root=root)
    assert json.loads(_live_path(root, "3f2a9").read_text()) == {
        "model": "Gemini 3.8 Flash", "provider": "antigravity", "contextPct": 57, "effort": "high", "ts": 1_000_000,
    }


def test_write_live_rewrites_when_thinking_level_changes(tmp_path, monkeypatch):
    root = tmp_path / "relay"
    _rec(root, "3f2a9", os.getppid())
    now = {"v": 1000.0}
    monkeypatch.setattr(relay.time, "time", lambda: now["v"])
    payload = {"provider": "claude", "model": {"display_name": "M"}, "effort": {"level": "low"}}
    relay.write_live(payload, root=root)
    now["v"] = 2000.0
    relay.write_live({**payload, "thinking": {"enabled": False}}, root=root)
    data = json.loads(_live_path(root, "3f2a9").read_text())
    assert (data["effort"], data["ts"]) == ("off", 2_000_000)
