import { test } from "node:test";
import assert from "node:assert/strict";
const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const os = process.getBuiltinModule("node:os") as typeof import("node:os");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");
import { HUMAN_ID, Relay, RelayError } from "../core.ts";

import { tmpRelay, tmpRoot } from "./helpers.ts";

function four() {
  const t = tmpRelay();
  const a = t.relay.register({ kind: "pi", pid: 100, cwd: "/a", id: "aaaa1", name: "planner" });
  const b = t.relay.register({ kind: "claude", pid: 200, cwd: "/b", id: "bbbb2" });
  const c = t.relay.register({ kind: "claude", pid: 300, cwd: "/c", id: "cccc3" });
  const d = t.relay.register({ kind: "agy", pid: 400, cwd: "/d", id: "dddd4" });
  return { ...t, a, b, c, d };
}

test("link creates a group visible from both sides", () => {
  const { relay, a, b } = four();
  const g = relay.link(a.id, "bbb");
  assert.deepEqual(g.members.sort(), [a.id, b.id].sort());
  assert.deepEqual(relay.get(a.id)?.groups, [g.id]);
  assert.deepEqual(relay.get(b.id)?.groups, [g.id]);
  assert.deepEqual(relay.members(b.id).map((s) => s.id).sort(), [a.id, b.id].sort());
});

test("link by name works and a third session joins the group", () => {
  const { relay, a, b, c } = four();
  const g = relay.link(b.id, "planner");
  relay.link(c.id, a.id);
  assert.deepEqual(relay.group(g.id)?.members.sort(), [a.id, b.id, c.id].sort());
});

test("linking members of two groups never merges them", () => {
  const { relay, a, b, c, d } = four();
  const g1 = relay.link(a.id, b.id);
  const g2 = relay.link(c.id, d.id);
  // b and c are each in one group, so b joins c's: the two groups stay apart.
  const g = relay.link(b.id, c.id);
  assert.equal(g.id, g2.id);
  assert.deepEqual(relay.group(g1.id)?.members.sort(), [a.id, b.id].sort());
  assert.deepEqual(relay.group(g2.id)?.members.sort(), [b.id, c.id, d.id].sort());
  assert.deepEqual(relay.get(b.id)?.groups?.slice().sort(), [g1.id, g2.id].sort());
  assert.deepEqual(relay.get(a.id)?.groups, [g1.id]);
  assert.equal(relay.groups().length, 2);
});

test("unknown, empty and self targets are errors", () => {
  const { relay, a } = four();
  assert.throws(() => relay.link(a.id, "zzzzz"), RelayError);
  assert.throws(() => relay.link(a.id, ""), RelayError);
  assert.throws(() => relay.link(a.id, a.id), /no session matches/);
});

test("unlink leaves the group and a one-member group disappears", () => {
  const { relay, a, b } = four();
  const g = relay.link(a.id, b.id);
  relay.unlink(a.id);
  assert.deepEqual(relay.get(a.id)?.groups, []);
  assert.deepEqual(relay.get(b.id)?.groups, []);
  assert.equal(relay.group(g.id), undefined);
});

test("a dead member is removed from its group", () => {
  const { relay, alive, a, b, c } = four();
  const g = relay.link(a.id, b.id);
  relay.link(c.id, a.id);
  alive.delete(300);
  relay.sessions();
  assert.deepEqual(relay.group(g.id)?.members.sort(), [a.id, b.id].sort());
});

test("rejoin group after restart", () => {
  const { relay, alive } = tmpRelay();
  const a = relay.register({ kind: "claude", pid: 100, cwd: "/a", session: "c-sess-1" });
  const b = relay.register({ kind: "pi", pid: 200, cwd: "/b", session: "p-sess-2" });
  const g = relay.link(a.id, b.id);
  assert.deepEqual(relay.get(a.id)?.groups, [g.id]);
  assert.deepEqual(relay.get(b.id)?.groups, [g.id]);

  alive.delete(100);
  relay.sessions();
  assert.deepEqual(relay.members(b.id).map((s) => s.id), [b.id]);
  assert.equal(relay.group(g.id)?.id, g.id);

  alive.add(300);
  const a2 = relay.register({ kind: "claude", pid: 300, cwd: "/a", session: "c-sess-1" });
  assert.equal(a2.id, a.id);
  assert.deepEqual(a2.groups, [g.id]);
  assert.deepEqual(relay.members(a2.id).map((s) => s.id).sort(), [a.id, b.id].sort());
  assert.deepEqual(relay.members(b.id).map((s) => s.id).sort(), [a.id, b.id].sort());
});

test("group survives a wiped runtime root with pins kept", () => {
  const { relay, root, stateDir, alive } = tmpRelay();
  const a = relay.register({ kind: "claude", pid: 100, cwd: "/a", session: "c-sess-wiped" });
  const b = relay.register({ kind: "pi", pid: 200, cwd: "/b", session: "p-sess-wiped" });
  const g = relay.link(a.id, b.id);
  assert.deepEqual(relay.get(a.id)?.groups, [g.id]);

  for (const f of fs.readdirSync(root)) {
    if (f !== "state") fs.rmSync(path.join(root, f), { recursive: true, force: true });
  }

  const rebootRelay = new Relay({ root, stateDir, isAlive: (p) => alive.has(p), ancestorsOf: (p) => [p] });
  assert.equal(rebootRelay.sessions().length, 0);

  alive.add(300);
  alive.add(400);
  const a2 = rebootRelay.register({ kind: "claude", pid: 300, cwd: "/a", session: "c-sess-wiped" });
  const b2 = rebootRelay.register({ kind: "pi", pid: 400, cwd: "/b", session: "p-sess-wiped" });
  assert.equal(a2.id, a.id);
  assert.equal(b2.id, b.id);
  assert.deepEqual(a2.groups, [g.id]);
  assert.deepEqual(b2.groups, [g.id]);
  assert.deepEqual(rebootRelay.members(a2.id).map((s) => s.id).sort(), [a.id, b.id].sort());
});

test("stale group pruned", () => {
  const { relay, alive } = tmpRelay();
  const a = relay.register({ kind: "claude", pid: 100, cwd: "/a", session: "c-sess-stale" });
  const b = relay.register({ kind: "pi", pid: 200, cwd: "/b", session: "p-sess-stale" });
  const g = relay.link(a.id, b.id);
  alive.delete(100);
  alive.delete(200);
  relay.sessions();

  const thirtyOneDaysAgo = new Date(Date.now() - 31 * 86_400_000);
  fs.utimesSync(relay.pinPath("claude", "c-sess-stale"), thirtyOneDaysAgo, thirtyOneDaysAgo);
  fs.utimesSync(relay.pinPath("pi", "p-sess-stale"), thirtyOneDaysAgo, thirtyOneDaysAgo);

  relay.pruneGroups(30 * 86_400_000);
  assert.equal(relay.group(g.id), undefined);
});

test("migration of old groups dir", () => {
  const root = tmpRoot("relay-legacy-");
  const stateDir = path.join(root, "state");
  const legacyDir = path.join(root, "groups");
  fs.mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(legacyDir, "g1f9.json"), JSON.stringify({ id: "g1f9", members: ["90387", "de97c"] }));

  const relay = new Relay({ root, stateDir });
  assert.ok(fs.existsSync(relay.groupPath("g1f9")));
  assert.deepEqual(relay.group("g1f9")?.members, ["90387", "de97c"]);
});

test("prune/unlink a migrated group stays gone across new Relay constructors", () => {
  const root = tmpRoot("relay-migrated-");
  const stateDir = path.join(root, "state");
  const legacyDir = path.join(root, "groups");
  fs.mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(legacyDir, "g1f9.json"), JSON.stringify({ id: "g1f9", members: ["90387", "de97c"] }));

  const r1 = new Relay({ root, stateDir });
  assert.ok(fs.existsSync(r1.groupPath("g1f9")));
  assert.equal(fs.existsSync(path.join(legacyDir, "g1f9.json")), false);

  // Prune the migrated group (members are dead and have no pins)
  r1.pruneGroups(0);
  assert.equal(r1.group("g1f9"), undefined);

  // Construct a new Relay - group must not resurrect from legacyDir
  const r2 = new Relay({ root, stateDir });
  assert.equal(r2.group("g1f9"), undefined);
  assert.equal(fs.existsSync(r2.groupPath("g1f9")), false);
});

function historyLines(file: string): any[] {
  return fs.existsSync(file)
    ? fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
}

test("a peer list naming every member of my only group sends to #all", () => {
  const { relay, stateDir, a, b, c } = four();
  const g = relay.link(a.id, b.id);
  relay.link(c.id, a.id);
  const r = relay.send(a.id, `${b.id}, ${c.id}`, "everyone");
  assert.deepEqual(r.targets.sort(), [b.id, c.id].sort());
  const chFile = path.join(stateDir, "history", g.id, "ch-all.jsonl");
  const all = historyLines(chFile).filter((l) => !l.event);
  assert.equal(all.length, 1);
  assert.equal(all[0].channel, "all");
  assert.equal(all[0].to, "all");
  assert.deepEqual(all[0].targets.sort(), [b.id, c.id].sort());
  const dm = path.join(stateDir, "history", "dm", `dm-${[a.id, b.id, c.id].sort().join("-")}.jsonl`);
  assert.equal(fs.existsSync(dm), false);
  assert.equal(relay.pending(b.id)[0].channel, "all");
  assert.equal(relay.pending(c.id)[0].channel, "all");
  assert.equal(relay.threads(g.id).length, 0);

  // Duplicates and the sender itself still resolve to the same covering list.
  const r2 = relay.send(a.id, `${c.id},${b.id},${b.id},${a.id}`, "again");
  assert.deepEqual(r2.targets.sort(), [b.id, c.id].sort());
  assert.equal(historyLines(chFile).filter((l) => !l.event).length, 2);
  // A real to="all" send writes the same to field as the rewritten list.
  relay.send(b.id, "all", "real all");
  const linesNow = historyLines(chFile).filter((l) => !l.event);
  assert.equal(linesNow.length, 3);
  assert.equal(linesNow[1].to, "all");
  assert.equal(linesNow[2].to, all[0].to);
});

test("a list with one live peer in a two-member group stays a DM", () => {
  const { relay, stateDir, a, b } = four();
  const g = relay.link(a.id, b.id);
  const pair = path.join(stateDir, "history", "dm", `dm-${[a.id, b.id].sort().join("-")}.jsonl`);
  const comma = relay.send(a.id, `${b.id},`, "comma");
  assert.deepEqual(comma.targets, [b.id]);
  assert.equal(historyLines(pair).length, 1);
  assert.equal(historyLines(pair)[0].to, `${b.id},`);
  assert.equal(historyLines(pair)[0].channel, undefined);
  assert.equal(relay.pending(b.id)[0].channel, undefined);
  const twice = relay.send(a.id, `${b.id},${b.id}`, "twice");
  assert.deepEqual(twice.targets, [b.id]);
  assert.equal(historyLines(pair).length, 2);
  assert.equal(historyLines(pair)[1].to, `${b.id},${b.id}`);
  assert.equal(historyLines(path.join(stateDir, "history", g.id, "ch-all.jsonl")).filter((l) => !l.event).length, 0);
});

test("partial lists, lists naming human, and lists with a failed part stay DM threads", () => {
  const { relay, stateDir, a, b, c } = four();
  const g = relay.link(a.id, b.id);
  relay.link(c.id, a.id);

  const partial = relay.send(a.id, `${b.id},${b.id}`, "just you");
  assert.deepEqual(partial.targets, [b.id]);
  const pair = path.join(stateDir, "history", "dm", `dm-${[a.id, b.id].sort().join("-")}.jsonl`);
  assert.equal(historyLines(pair).length, 1);
  assert.equal(historyLines(pair)[0].channel, undefined);
  assert.equal(historyLines(pair)[0].to, `${b.id},${b.id}`);

  const withHuman = relay.send(a.id, `${b.id},${c.id},human`, "and you");
  assert.deepEqual(withHuman.targets.sort(), [b.id, c.id, HUMAN_ID].sort());
  const triple = path.join(stateDir, "history", "dm", `dm-${[a.id, b.id, c.id].sort().join("-")}.jsonl`);
  assert.equal(historyLines(triple).length, 1);
  assert.equal(historyLines(triple)[0].channel, undefined);
  assert.deepEqual(historyLines(triple)[0].targets.sort(), [b.id, c.id, HUMAN_ID].sort());

  const failed = relay.send(a.id, `${b.id},${c.id},nobody`, "mostly");
  assert.deepEqual(failed.targets.sort(), [b.id, c.id].sort());
  assert.match(failed.withheld![0].reason, /no session matches/);
  assert.equal(historyLines(triple).length, 2);
  assert.equal(historyLines(triple)[1].channel, undefined);

  assert.equal(historyLines(path.join(stateDir, "history", g.id, "ch-all.jsonl")).filter((l) => !l.event).length, 0);
});

test("a web UI list naming every member stays a user DM thread", () => {
  const { relay, stateDir, a, b, c } = four();
  const g = relay.link(a.id, b.id);
  relay.link(c.id, a.id);
  const r = relay.sendHuman(g.id, `${a.id},${b.id},${c.id}`, "hello all three");
  assert.deepEqual(r.targets.sort(), [a.id, b.id, c.id].sort());
  const triple = path.join(stateDir, "history", "dm", `dm-${[a.id, b.id, c.id].sort().join("-")}.jsonl`);
  const sent = historyLines(triple);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].from.kind, "human");
  assert.equal(sent[0].channel, undefined);
  assert.equal(historyLines(path.join(stateDir, "history", g.id, "ch-all.jsonl")).filter((l) => !l.event).length, 0);
});

test("a sender in two groups keeps its peer list as a DM thread", () => {
  const { relay, stateDir, a, b, c, d } = four();
  const g1 = relay.link(a.id, b.id);
  const g2 = relay.link(c.id, d.id);
  relay.link(a.id, c.id);
  assert.equal(relay.get(a.id)?.groups?.length, 2);
  const r = relay.send(a.id, `${c.id},${d.id}`, "both here");
  assert.deepEqual(r.targets.sort(), [c.id, d.id].sort());
  const triple = path.join(stateDir, "history", "dm", `dm-${[a.id, c.id, d.id].sort().join("-")}.jsonl`);
  const sent = historyLines(triple);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].channel, undefined);
  assert.equal(historyLines(path.join(stateDir, "history", g1.id, "ch-all.jsonl")).filter((l) => !l.event).length, 0);
  assert.equal(historyLines(path.join(stateDir, "history", g2.id, "ch-all.jsonl")).filter((l) => !l.event).length, 0);
});


test("a list of the live peers goes to #all when an exited pinned member still holds a seat", () => {
  const { relay, stateDir, alive } = tmpRelay();
  const a = relay.register({ kind: "pi", pid: 100, cwd: "/a", id: "aaaa1" });
  const b = relay.register({ kind: "claude", pid: 200, cwd: "/b", id: "bbbb2" });
  const c = relay.register({ kind: "claude", pid: 300, cwd: "/c", id: "cccc3" });
  const d = relay.register({ kind: "agy", pid: 400, cwd: "/d", id: "dddd4", session: "d-sess-pin" });
  const g = relay.link(a.id, b.id);
  relay.link(c.id, a.id);
  relay.link(d.id, a.id);
  alive.delete(400);
  relay.sessions();
  assert.deepEqual(relay.group(g.id)?.members.sort(), [a.id, b.id, c.id, d.id].sort());

  const r = relay.send(a.id, `${b.id}, ${c.id}`, "live peers");
  assert.deepEqual(r.targets.sort(), [b.id, c.id].sort());
  const all = historyLines(path.join(stateDir, "history", g.id, "ch-all.jsonl")).filter((l) => !l.event);
  assert.equal(all.length, 1);
  assert.equal(all[0].channel, "all");
  assert.deepEqual(all[0].targets.sort(), [b.id, c.id].sort());
  const dm = path.join(stateDir, "history", "dm", `dm-${[a.id, b.id, c.id].sort().join("-")}.jsonl`);
  assert.equal(fs.existsSync(dm), false);
});
