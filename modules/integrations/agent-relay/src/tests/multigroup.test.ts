import { test } from "node:test";
import assert from "node:assert/strict";
const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");
import { HUMAN_ID, Relay, RelayError, type Group } from "../core.ts";
import { peersText, runTool } from "../tools.ts";

import { tmpRelay, tmpRoot } from "./helpers.ts";

// Four live sessions: a, b in one group; c, d ungrouped until a test links them.
function four() {
  const t = tmpRelay();
  const a = t.relay.register({ kind: "pi", pid: 100, cwd: "/a", id: "aaaa1", name: "planner" });
  const b = t.relay.register({ kind: "claude", pid: 200, cwd: "/b", id: "bbbb2" });
  const c = t.relay.register({ kind: "claude", pid: 300, cwd: "/c", id: "cccc3" });
  const d = t.relay.register({ kind: "agy", pid: 400, cwd: "/d", id: "dddd4" });
  return { ...t, a, b, c, d };
}

const lines = (file: string): any[] =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];

test("createGroup makes an explicit group and its creator joins", () => {
  const { relay, a } = four();
  const g = relay.createGroup(a.id, "team");
  assert.equal(g.name, "team");
  assert.equal(g.explicit, true);
  assert.equal(g.createdBy, a.id);
  assert.deepEqual(g.members, [a.id]);
  assert.deepEqual(relay.groupsOf(a.id), [g.id]);
  assert.equal(relay.resolveGroup("team"), g.id);
  // A group someone created survives having no members: the user spawns into it.
  const h = relay.createGroup(HUMAN_ID, "spawn here");
  assert.deepEqual(h.members, []);
  assert.equal(h.explicit, true);
  assert.equal(relay.group("spawn here")?.id, h.id);
});

test("group names are unique case-insensitively and never shadow a gid", () => {
  const { relay, a } = four();
  relay.createGroup(a.id, "Team");
  assert.throws(() => relay.createGroup(a.id, "team"), /already taken/);
  const g = relay.createGroup(a.id, "other");
  assert.throws(() => relay.renameGroup(g.id, "TEAM"), /already taken/);
  for (const bad of ["g1f9", "gabc", "a@b", "a,b", "#chan", "a".repeat(33), " lead"]) {
    assert.throws(() => relay.createGroup(a.id, bad), /invalid group name/, bad);
  }
  assert.equal(relay.createGroup(a.id).name, undefined);
});

test("renameGroup renames in place and keeps members", () => {
  const { relay, a, b } = four();
  const g = relay.link(a.id, b.id);
  const renamed = relay.renameGroup(g.id, "bridge");
  assert.equal(renamed.id, g.id);
  assert.equal(renamed.name, "bridge");
  assert.deepEqual(renamed.members.sort(), [a.id, b.id].sort());
  assert.equal(relay.group("bridge")?.id, g.id);
  assert.throws(() => relay.renameGroup("nope", "x"), /no group matches/);
});

test("an explicit group survives being empty and prunes after 30 days", () => {
  const { relay, alive } = four();
  const g = relay.createGroup(HUMAN_ID, "later");
  relay.pruneGroups();
  assert.equal(relay.group(g.id)?.id, g.id, "an explicit group is not pruned while it is fresh");
  const later = new Relay({
    root: relay.root,
    stateDir: relay.stateDir,
    isAlive: (p) => alive.has(p),
    now: () => new Date(Date.now() + 31 * 86_400_000),
    ancestorsOf: (p) => [p],
  });
  later.pruneGroups(30 * 86_400_000);
  assert.equal(later.group(g.id), undefined, "31 days empty is long enough");
});

test("a link-made group still disappears when its last peer leaves", () => {
  const { relay, a, b } = four();
  const g = relay.link(a.id, b.id);
  relay.leaveGroup(a.id);
  assert.equal(relay.group(g.id), undefined);
  assert.deepEqual(relay.get(a.id)?.groups, []);
  assert.deepEqual(relay.get(b.id)?.groups, []);
});

test("deleteGroup tells the members and keeps channels and history", () => {
  const { relay, stateDir, a, b } = four();
  const g = relay.createGroup(a.id, "doomed");
  relay.addToGroup(g.id, b.id);
  relay.createChannel(g.id, "dev");
  relay.send(a.id, "#dev", "we were here");
  relay.deleteGroup("doomed");
  assert.equal(relay.group(g.id), undefined);
  assert.deepEqual(relay.get(a.id)?.groups, []);
  assert.deepEqual(relay.get(b.id)?.groups, []);
  assert.ok(fs.existsSync(path.join(stateDir, "history", g.id, "ch-dev.jsonl")), "history stays");
  assert.ok(fs.existsSync(relay.channelPath(g.id, "dev")), "channels stay too");
  const leaves = lines(path.join(stateDir, "history", g.id, "ch-all.jsonl")).filter((l) => l.event === "leave");
  assert.deepEqual(leaves.map((l) => l.reason), ["group deleted", "group deleted"]);
});

test("joinGroup, addToGroup and leaveGroup move one member at a time", () => {
  const { relay, a, b, c } = four();
  const g = relay.createGroup(a.id, "team");
  relay.joinGroup(b.id, "team");
  assert.deepEqual(relay.group(g.id)?.members.sort(), [a.id, b.id].sort());
  relay.addToGroup("team", c.id);
  assert.deepEqual(relay.group(g.id)?.members.sort(), [a.id, b.id, c.id].sort());
  assert.deepEqual(relay.groupsOf(c.id), [g.id]);
  relay.leaveGroup(c.id, "team");
  assert.deepEqual(relay.groupsOf(c.id), []);
  relay.leaveGroup(b.id);
  assert.deepEqual(relay.groupsOf(b.id), []);
  assert.deepEqual(relay.group(g.id)?.members, [a.id], "an explicit group keeps its creator and stays");
  assert.throws(() => relay.addToGroup(g.id, "zzzzz"), /no live session/);
});

test("a ban blocks addToGroup and joinGroup until it is lifted", () => {
  const { relay, a, b } = four();
  const g = relay.createGroup(a.id, "team");
  relay.joinGroup(b.id, "team");
  relay.ban(g.id, b.id);
  assert.equal(relay.group("team")?.id, g.id, "a kick keeps the group and its name");
  assert.throws(() => relay.joinGroup(b.id, "team"), /banned from group/);
  assert.throws(() => relay.addToGroup(g.id, b.id), /banned from group/);
  relay.unban(g.id, b.id);
  relay.joinGroup(b.id, "team");
  assert.deepEqual(relay.group(g.id)?.members.sort(), [a.id, b.id].sort());
});

test("link never merges: shared group is a no-op and one-sided joins stay apart", () => {
  const { relay, a, b, c, d } = four();
  const g1 = relay.link(a.id, b.id);
  assert.equal(relay.link(a.id, b.id).id, g1.id, "a shared group is a no-op");
  // c is ungrouped and a is in one group: c joins a's, a stays put.
  assert.equal(relay.link(c.id, a.id).id, g1.id);
  assert.deepEqual(relay.groupsOf(c.id), [g1.id]);
  assert.deepEqual(relay.groupsOf(a.id), [g1.id]);
  // d is ungrouped and b is in one group: d joins it too.
  assert.equal(relay.link(b.id, d.id).id, g1.id);
  assert.equal(relay.groups().length, 1);
});

test("link refuses to guess when both sides are in several groups", () => {
  const { relay, a, b, c, d } = four();
  const g1 = relay.link(a.id, b.id);
  const g2 = relay.link(c.id, d.id);
  const a2 = relay.createGroup(a.id, "a2");
  const c2 = relay.createGroup(c.id, "c2");
  assert.throws(() => relay.link(a.id, c.id), /is in 2 groups: .*pass group to pick one/);
  assert.throws(() => relay.link(c.id, a.id), /is in 2 groups/);
  // Naming one of the peer's groups picks it, and neither group is merged away.
  assert.equal(relay.link(a.id, c.id, "c2").id, c2.id);
  assert.deepEqual(relay.groupsOf(a.id).slice().sort(), [g1.id, a2.id, c2.id].sort());
  assert.deepEqual(relay.groupsOf(c.id).slice().sort(), [g2.id, c2.id].sort());
  assert.equal(relay.groups().length, 4);
});

test("link with a group ref refuses one that belongs to neither side", () => {
  const { relay, a, b, c } = four();
  const g = relay.createGroup(c.id, "elsewhere");
  assert.throws(() => relay.link(a.id, b.id, g.id), /is not a group of yours or of/);
});

test("#chan resolves in my only group, #chan@group picks one, two groups is an error", () => {
  const { relay, a, b, c } = four();
  const g1 = relay.link(a.id, b.id);
  relay.createChannel(a.id, "dev");
  relay.joinChannel(b.id, "dev");
  assert.deepEqual(relay.send(a.id, "#dev", "one group").targets, [b.id]);
  assert.deepEqual(relay.send(a.id, "#dev@" + g1.id, "picked").targets, [b.id]);
  // c makes a group of its own; a joins it, so a is in two.
  const g2 = relay.createGroup(c.id, "second");
  relay.link(a.id, c.id);
  assert.deepEqual(relay.groupsOf(a.id).slice().sort(), [g1.id, g2.id].sort());
  assert.throws(() => relay.send(a.id, "#dev", "which?"), /is in 2 groups: .*use #dev@<group>/);
  assert.throws(() => relay.send(a.id, "all", "which?"), /#all is in 2 groups/);
  relay.createChannel(a.id, "dev", { group: g2.id });
  relay.joinChannel(c.id, "dev", g2.id);
  assert.deepEqual(relay.send(a.id, "#dev@second", "other").targets, [c.id]);
  assert.deepEqual(relay.send(a.id, "#all@" + g1.id, "everyone here").targets, [b.id]);
});

test("a DM target is the union of every group I am in", () => {
  const { relay, a, b, c } = four();
  relay.link(a.id, b.id);
  const g2 = relay.createGroup(c.id, "second");
  relay.link(a.id, c.id);
  assert.deepEqual(relay.groupsOf(a.id).slice().sort(), [relay.groupsOf(b.id)[0], g2.id].sort());
  const r = relay.send(a.id, `${b.id}, ${c.id}`, "both of you");
  assert.deepEqual(r.targets.slice().sort(), [b.id, c.id].sort());
  assert.deepEqual(relay.members(a.id).map((s) => s.id).slice().sort(), [a.id, b.id, c.id].sort());
  assert.equal(relay.send(a.id, "human", "hi").targets[0], HUMAN_ID);
});

test("DM history is group-independent and old per-group files move in", () => {
  const root = tmpRoot("relay-dmmig-");
  const stateDir = path.join(root, "state");
  const oldDir = path.join(stateDir, "history", "g1f9");
  fs.mkdirSync(oldDir, { recursive: true, mode: 0o700 });
  const line = (text: string, ts: string) =>
    JSON.stringify({ v: 1, id: "abc12", short: "abcd", from: { id: "aaaa1", kind: "pi" }, to: "bbbb2", targets: ["bbbb2"], hop: 1, ts, text });
  fs.writeFileSync(path.join(oldDir, "dm-aaaa1-bbbb2.jsonl"), `${line("from the old group", "2026-11-11T10:00:00.000Z")}\n`);

  const relay = new Relay({ root, stateDir, isAlive: () => true, ancestorsOf: (p) => [p] });
  assert.equal(fs.existsSync(path.join(oldDir, "dm-aaaa1-bbbb2.jsonl")), false, "moved once");
  const moved = path.join(stateDir, "history", "dm", "dm-aaaa1-bbbb2.jsonl");
  assert.deepEqual(lines(moved).map((l) => l.text), ["from the old group"]);
  // Reading is group-independent: any gid returns the same thread.
  assert.deepEqual(relay.history("gzzzz", { dm: ["bbbb2", "aaaa1"] }).map((l: any) => l.text), ["from the old group"]);
  assert.deepEqual(relay.threads().map((x) => x.participants), [["aaaa1", "bbbb2"]]);
});

test("a preassigned id joins its pending groups the moment it registers", () => {
  const t = tmpRelay();
  const relay = t.relay;
  const a = relay.register({ kind: "pi", pid: 100, cwd: "/a", id: "aaaa1" });
  const g = relay.createGroup(a.id, "spawn");
  relay.addPending("eeee5", { groups: ["spawn"], name: "worker" });
  const e = relay.register({ kind: "claude", pid: 200, cwd: "/e", id: "eeee5" });
  assert.equal(e.id, "eeee5");
  assert.equal(e.name, "worker");
  assert.deepEqual(e.groups, [g.id]);
  assert.deepEqual(relay.group(g.id)?.members.sort(), [a.id, "eeee5"].sort());
  assert.equal(fs.existsSync(relay.pendingPath("eeee5")), false, "consumed once");
  assert.deepEqual(relay.pending(a.id), [], "the join notice reached the peer");
});

test("a pending entry expires after ten minutes", () => {
  let now = Date.parse("2026-11-11T10:00:00Z");
  const t = tmpRelay(new Set([100, 200]), () => new Date(now));
  const relay = t.relay;
  const a = relay.register({ kind: "pi", pid: 100, cwd: "/a", id: "aaaa1" });
  relay.createGroup(a.id, "spawn");
  relay.addPending("eeee5", { groups: ["spawn"] });
  now += 11 * 60_000;
  const e = relay.register({ kind: "claude", pid: 200, cwd: "/e", id: "eeee5" });
  assert.deepEqual(e.groups, []);
  assert.equal(fs.existsSync(relay.pendingPath("eeee5")), false);
});

test("relay_group drives the groups and relay_peers names every one", () => {
  const { relay, a, b } = four();
  assert.match(runTool(relay, a.id, 10, "relay_group", { action: "create", name: "team" }), /created g[0-9a-f]{3} "team"/);
  assert.match(runTool(relay, a.id, 10, "relay_group", { action: "add", group: "team", agent: "bbbb" }), /added claude bbbb2/);
  const list = runTool(relay, a.id, 10, "relay_group", { action: "list" });
  assert.match(list, /"team" created \(you are in\) 2 members/);
  const peers = peersText(relay, a.id);
  assert.match(peers, /g[0-9a-f]{3} "team" \(created\):/);
  assert.match(peers, /- claude bbbb2 cwd=\/b/);
  assert.match(runTool(relay, a.id, 10, "relay_group", { action: "rename", group: "team", name: "crew" }), /renamed g[0-9a-f]{3} "crew"/);
  assert.match(runTool(relay, b.id, 10, "relay_group", { action: "leave", group: "crew" }), /left crew/);
  assert.match(runTool(relay, a.id, 10, "relay_group", { action: "leave" }), /left every group/);
  assert.throws(() => runTool(relay, a.id, 10, "relay_group", { action: "nope" }), /unknown group action/);
});

test("a group name works everywhere a gid does", () => {
  const { relay, a, b } = four();
  const g = relay.createGroup(a.id, "named");
  relay.joinGroup(b.id, "named");
  assert.equal(relay.group("NAMED")?.id, g.id);
  assert.equal(relay.groupOf("named"), g.id);
  assert.equal(relay.channel(g.id, "all")?.group, g.id);
  relay.createChannel("named", "dev");
  assert.ok(fs.existsSync(relay.channelPath(g.id, "dev")));
  relay.kick("named", b.id);
  assert.deepEqual(relay.group(g.id)?.members, [a.id]);
});

test("an old session record's group field is read once and folded into groups", () => {
  const root = tmpRoot("relay-oldfield-");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(path.join(root, "sessions"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(stateDir, "groups"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, "groups", "g1f9.json"), JSON.stringify({ id: "g1f9", members: ["aaaa1", "bbbb2"] }));
  fs.writeFileSync(
    path.join(root, "sessions", "aaaa1.json"),
    JSON.stringify({ id: "aaaa1", kind: "pi", pid: 100, cwd: "/a", started: "2026-11-11T10:00:00.000Z", group: "g1f9" }),
  );
  const relay = new Relay({ root, stateDir, isAlive: () => true, ancestorsOf: (p) => [p] });
  const a = relay.get("aaaa1")!;
  assert.deepEqual(a.groups, ["g1f9"]);
  assert.equal(a.group, undefined, "the old field is folded in, not kept");
  assert.deepEqual(relay.groupsOf("aaaa1"), ["g1f9"]);
  // A write never puts the old field back.
  relay.update("aaaa1", { name: "old" });
  const raw = JSON.parse(fs.readFileSync(path.join(root, "sessions", "aaaa1.json"), "utf8"));
  assert.equal(raw.group, undefined);
  assert.deepEqual(raw.groups, ["g1f9"]);
  // A group file written before A7 has no name, created or createdBy; it still reads.
  const g = relay.group("g1f9")!;
  assert.equal(g.name, undefined);
  assert.equal(typeof g.created, "number");
  assert.equal(g.createdBy, "");
});

test("an explicit group remembers when it went empty and forgets it on a join", () => {
  const { relay, a, b } = four();
  const g = relay.createGroup(a.id, "team");
  relay.joinGroup(b.id, "team");
  relay.leaveGroup(a.id, "team");
  relay.leaveGroup(b.id, "team");
  const empty = relay.group(g.id)!;
  assert.equal(empty.members.length, 0);
  assert.equal(typeof empty.emptySince, "number");
  relay.joinGroup(a.id, "team");
  assert.equal(relay.group(g.id)!.emptySince, undefined);
});
