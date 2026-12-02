import json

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
