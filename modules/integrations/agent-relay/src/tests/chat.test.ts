
import { test } from "node:test";
import assert from "node:assert/strict";
const cp = process.getBuiltinModule("node:child_process") as typeof import("node:child_process");
const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const os = process.getBuiltinModule("node:os") as typeof import("node:os");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");
import { ALL, HUMAN_ID, Relay, RelayError, formatMessage, type Message } from "../core.ts";
import { INSTRUCTIONS, TOOLS, runTool } from "../tools.ts";
import "./helpers.ts"; // sets AGENT_RELAY_NO_WEB so no test starts the user's web service

function chat(t: { after: (fn: () => void) => void }, o: { historyDays?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-chat-"));
  const stateDir = path.join(root, "state");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = Date.parse("2026-11-11T10:00:00Z");
  const alive = new Set([100, 200, 300]);
  const kills: { pid: number; signal: string }[] = [];
  const web: string[] = [];
  const clock = {
    tick: (ms = 1000) => (now += ms),
    at: (iso: string) => (now = Date.parse(iso)),
  };
  const relay = new Relay({
    root,
    stateDir,
    isAlive: (p) => alive.has(p),
    now: () => new Date(now),
    ancestorsOf: (p) => [p],
    kill: (pid, signal) => kills.push({ pid, signal }),
    webStart: (gid) => web.push(gid),
    ...(o.historyDays ? { historyDays: o.historyDays } : {}),
  });
  const a = relay.register({ kind: "pi", pid: 100, cwd: "/a", id: "aaaa1", name: "planner" });
  const b = relay.register({ kind: "claude", pid: 200, cwd: "/b", id: "bbbb2" });
  const c = relay.register({ kind: "agy", pid: 300, cwd: "/c", id: "cccc3" });
  const g = relay.link(a.id, b.id);
  relay.link(c.id, a.id);
  return { root, stateDir, relay, clock, alive, kills, web, a, b, c, gid: g.id };
}

const lines = (file: string): any[] =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];

test("#all is implicit, holds every member and cannot be left, deleted or recreated", (t) => {
  const { relay, gid, a, b, c } = chat(t);
  assert.equal(relay.channels(gid)[0].name, ALL);
  assert.deepEqual(relay.channels(gid)[0].members.sort(), [a.id, b.id, c.id].sort());
  assert.throws(() => relay.createChannel(a.id, "all"), /#all always exists/);
  assert.throws(() => relay.leaveChannel(a.id, "#all"), /cannot leave/);
  assert.throws(() => relay.deleteChannel(gid, "all"), /cannot be deleted/);
  assert.throws(() => relay.createChannel(a.id, "Bad Name"), /invalid channel name/);
});

test("a channel post fans out one copy per member except the sender", (t) => {
  const { relay, gid, a, b, c } = chat(t);
  relay.createChannel(a.id, "dev");
  relay.joinChannel(b.id, "dev");
  const r = relay.send(a.id, "#dev", "hello dev");
  assert.deepEqual(r.targets, [b.id]);
  assert.deepEqual(relay.pending(b.id).map((m) => [m.channel, m.text]), [["dev", "hello dev"]]);
  assert.deepEqual(relay.pending(c.id), []);
  assert.equal(
    formatMessage(relay.pending(b.id)[0]),
    '[relay from pi aaaa1 "planner" in #dev, hop 1, msg ' +
      relay.pending(b.id)[0].short +
      ' 10:00:00]\nhello dev\n(reply with relay_send to="#dev" in_reply_to="' +
      relay.pending(b.id)[0].short +
      '")',
  );
  assert.deepEqual(relay.channels(gid).map((ch) => ch.name), ["all", "dev"]);
});

test("a non-member cannot post to a channel, and #all needs a group", (t) => {
  const { relay, a, c } = chat(t);
  relay.createChannel(a.id, "dev");
  assert.throws(() => relay.send(c.id, "#dev", "hi"), /not a member of #dev/);
  assert.throws(() => relay.send(a.id, "#nope", "hi"), /no channel #nope/);
  relay.unlink(c.id);
  assert.throws(() => relay.send(c.id, "all", "hi"), /not linked to any session/);
});

test("kicked and banned members cannot send to the group", (t) => {
  const { relay, gid, a, b } = chat(t);
  relay.kick(gid, b.id);
  assert.throws(() => relay.send(b.id, a.id, "hi"), /not linked to any session/);
  relay.link(b.id, a.id);
  relay.ban(gid, b.id);
  assert.throws(() => relay.link(b.id, a.id), /banned from group/);
  // A ban binds inside its group: out of it, the send fails as unlinked, not as banned elsewhere.
  assert.throws(() => relay.send(b.id, a.id, "hi"), /not linked to any session/);
});

test("to=all and to=#all post to the same channel and write one history line", (t) => {
  const { relay, gid, stateDir, a, b } = chat(t);
  relay.send(a.id, "all", "one");
  relay.send(b.id, "#all", "two");
  const file = path.join(stateDir, "history", gid, "ch-all.jsonl");
  const sent = lines(file).filter((l) => !l.event);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map((l) => l.channel), ["all", "all"]);
  assert.deepEqual(sent[0].targets.sort(), [b.id, "cccc3"].sort());
  assert.equal(formatMessage(relay.pending(b.id)[0]).split("\n")[0].includes("in #all"), true);
  assert.match(formatMessage(relay.pending(b.id)[0]), /to="#all"/);
});

test("history holds one line per logical message, not one per copy", (t) => {
  const { relay, gid, stateDir, a, b } = chat(t);
  relay.createChannel(a.id, "dev");
  relay.joinChannel(b.id, "dev");
  const r = relay.send(a.id, "#dev", "fan out");
  const chFile = path.join(stateDir, "history", gid, "ch-dev.jsonl");
  const sent = lines(chFile).filter((l) => !l.event);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].targets, [b.id]);
  assert.equal(sent[0].id, r.msgs[0].id);
  // A DM lands in the pair's own file, once, whichever order the pair is asked for.
  relay.send(a.id, b.id, "dm");
  const dm = lines(path.join(stateDir, "history", "dm", `dm-${[a.id, b.id].sort().join("-")}.jsonl`));
  assert.equal(dm.length, 1);
  assert.deepEqual(dm[0].targets, [b.id]);
  assert.deepEqual(relay.history(gid, { dm: [b.id, a.id] }).map((l: any) => l.text), ["dm"]);
});

test("history returns the newest window and pages backwards with before", (t) => {
  const { relay, gid, clock, a, b } = chat(t);
  const stamps: string[] = [];
  for (const text of ["m1", "m2", "m3", "m4"]) {
    clock.tick();
    relay.send(a.id, b.id, text);
    stamps.push(relay.history(gid, { dm: [a.id, b.id], limit: 1 })[0].ts);
  }
  assert.deepEqual(relay.history(gid, { dm: [a.id, b.id] }).map((l: any) => l.text), ["m1", "m2", "m3", "m4"]);
  assert.deepEqual(relay.history(gid, { dm: [a.id, b.id], limit: 2 }).map((l: any) => l.text), ["m3", "m4"]);
  assert.deepEqual(relay.history(gid, { dm: [a.id, b.id], before: stamps[2] }).map((l: any) => l.text), ["m1", "m2"]);
});

test("history pruning drops lines past historyDays, on append and on demand", (t) => {
  const { relay, gid, stateDir, clock, a, b } = chat(t, { historyDays: 1 });
  relay.send(a.id, b.id, "old");
  const file = path.join(stateDir, "history", "dm", `dm-${[a.id, b.id].sort().join("-")}.jsonl`);
  assert.equal(lines(file).length, 1);
  clock.tick(40 * 3600_000);
  relay.send(a.id, b.id, "new");
  // The append itself prunes: a day-old line does not survive the next write.
  assert.deepEqual(lines(file).map((l) => l.text), ["new"]);
  clock.tick(3600_000);
  relay.send(a.id, b.id, "newer");
  assert.equal(relay.pruneHistory(30 * 60_000), 1);
  assert.deepEqual(lines(file).map((l) => l.text), ["newer"]);
});

test("a paused agent keeps its mail queued and cannot send until resumed", async (t) => {
  const { relay, a, b } = chat(t);
  relay.send(a.id, b.id, "while paused");
  relay.pause(b.id);
  assert.equal(relay.paused(b.id), true);
  const seen: Message[] = [];
  const w = relay.watch(b.id, (m) => {
    seen.push(m);
    return true;
  });
  await w.drain();
  assert.deepEqual(seen, []);
  assert.equal(relay.pending(b.id).length, 1);
  assert.throws(() => relay.send(b.id, a.id, "nope"), /paused/);
  relay.resume(b.id);
  await w.drain();
  w.close();
  assert.deepEqual(seen.map((m) => m.text), ["while paused"]);
  assert.deepEqual(relay.pending(b.id), []);
});

test("pause survives a new Relay over the same state dir", (t) => {
  const { relay, stateDir, root, b, gid } = chat(t);
  relay.pause(b.id);
  const fresh = new Relay({ root, stateDir, isAlive: () => true, ancestorsOf: (p) => [p] });
  assert.equal(fresh.paused(b.id), true);
  assert.deepEqual(fresh.moderation(), { paused: [b.id], banned: {} });
  assert.equal(fresh.channels(gid)[0].name, ALL);
});

test("kick from a channel keeps the group, kick from the group drops every channel", (t) => {
  const { relay, gid, a, b } = chat(t);
  relay.createChannel(a.id, "dev");
  relay.joinChannel(b.id, "dev");
  relay.kick(gid, b.id, "dev");
  assert.deepEqual(relay.channel(gid, "dev")!.members, [a.id]);
  assert.deepEqual(relay.members(b.id).map((s) => s.id).sort(), [a.id, b.id, "cccc3"].sort());
  relay.kick(gid, b.id);
  assert.deepEqual(relay.get(b.id)?.groups, []);
  assert.deepEqual(relay.members(a.id).map((s) => s.id).sort(), [a.id, "cccc3"].sort());
});

test("ban blocks rejoin and relink until unbanned", (t) => {
  const { relay, gid, a, b } = chat(t);
  relay.createChannel(a.id, "dev");
  relay.ban(gid, b.id);
  assert.equal(relay.isBanned(gid, b.id), true);
  assert.deepEqual(relay.get(b.id)?.groups, []);
  assert.throws(() => relay.joinChannel(b.id, "dev"), /not linked to any session/);
  assert.throws(() => relay.link(b.id, a.id), /banned from group/);
  relay.unban(gid, b.id);
  const g = relay.link(b.id, a.id);
  assert.equal(g.id, gid);
  relay.joinChannel(b.id, "dev");
  // A channel ban only closes that channel.
  relay.ban(gid, b.id, "dev");
  assert.throws(() => relay.joinChannel(b.id, "dev"), /banned from #dev/);
  assert.deepEqual(relay.get(b.id)?.groups, [gid]);
  relay.unban(gid, b.id, "dev");
  relay.joinChannel(b.id, "dev");
  assert.deepEqual(relay.channel(gid, "dev")!.members.sort(), [a.id, b.id].sort());
});

test("deleteAgent kills a verified pid, drops the pin and announces the leave", async (t) => {
  const { root, relay, gid, kills, alive, a } = chat(t);
  // A real process, so the record carries a /proc start time the kill guard can verify.
  const child = cp.spawn(process.execPath, ["-e", "setTimeout(() => {}, 300000)"], { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  await new Promise((r) => setTimeout(r, 200));
  alive.add(child.pid!);
  const d = relay.register({ kind: "claude", pid: child.pid!, cwd: "/c", session: "sess-1" });
  assert.ok(JSON.parse(fs.readFileSync(path.join(root, "sessions", `${d.id}.json`), "utf8")).start);
  relay.link(d.id, a.id);
  assert.ok(fs.existsSync(relay.pinPath("claude", "sess-1")));
  assert.deepEqual(relay.deleteAgent(d.id, { kill: true }), { killed: true });
  assert.deepEqual(kills, [{ pid: child.pid, signal: "SIGTERM" }]);
  assert.equal(fs.existsSync(relay.pinPath("claude", "sess-1")), false);
  assert.equal(relay.get(d.id), undefined);
  assert.equal(relay.members(a.id).some((s) => s.id === d.id), false);
  assert.ok(relay.goneList(gid).some((e) => e.id === d.id && e.reason === "deleted"));
});

test("a dead pid leaves one notice for the group and a gone entry", (t) => {
  const { relay, gid, stateDir, alive, a, c } = chat(t);
  alive.delete(c.pid);
  relay.sessions();
  assert.equal(relay.get(c.id), undefined);
  const notices = relay.pending(a.id);
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0].event, { event: "leave", id: c.id, kind: "agy", reason: "exited" });
  assert.equal(notices[0].hop, 0);
  const text = formatMessage(notices[0]);
  assert.equal(text, `[relay from relay agy ${c.id} left the group (exited) 10:00:00]`);
  assert.equal(text.includes("reply with"), false);
  const events = lines(path.join(stateDir, "history", gid, "ch-all.jsonl")).filter((l) => l.event);
  assert.deepEqual(events.filter((e) => e.event === "leave").map((e) => [e.id, e.reason]), [[c.id, "exited"]]);
  assert.deepEqual(relay.gone(c.id), { id: c.id, kind: "agy", group: gid, reason: "exited", at: relay.gone(c.id)!.at });
  assert.throws(() => relay.send(a.id, c.id, "yo"), new RegExp(`${c.id} is gone \\(exited 10:00\\)`));
  // A notice is not a hop and not a duplicate of a real send.
  assert.deepEqual(relay.status(a.id), []);
});

test("gone entries expire after a day", (t) => {
  const { relay, clock, alive, c } = chat(t);
  alive.delete(c.pid);
  relay.sessions();
  assert.equal(relay.goneList().length, 1);
  clock.tick(25 * 3600_000);
  assert.deepEqual(relay.goneList(), []);
});

test("relay_peers lists channels, paused peers and gone sessions; relay_channel drives channels", (t) => {
  const { relay, a, b, c, alive } = chat(t);
  relay.createChannel(b.id, "dev");
  relay.joinChannel(a.id, "dev");
  relay.pause(b.id);
  alive.delete(c.pid);
  relay.sessions();
  const peers = runTool(relay, a.id, 10, "relay_peers", {});
  assert.match(peers, /- claude bbbb2 .*\(paused\)/);
  assert.match(peers, /channels in .*: #all #dev/);
  assert.match(peers, new RegExp(`gone recently:\\n- agy ${c.id} exited 10:00`));
  assert.equal(runTool(relay, a.id, 10, "relay_channel", { action: "list" }).split("\n")[1], "#dev 2 members (you are in)");
  assert.match(runTool(relay, a.id, 10, "relay_channel", { action: "create", name: "ops" }), /created #ops/);
  assert.match(runTool(relay, a.id, 10, "relay_channel", { action: "leave", name: "ops" }), /left #ops/);
  assert.throws(() => runTool(relay, a.id, 10, "relay_channel", { action: "rename", name: "x" }), /unknown channel action/);
  assert.deepEqual(TOOLS.find((d) => d.name === "relay_channel")!.inputSchema.required, ["action"]);
});

test("a human send posts as kind human and resets the hop counters", (t) => {
  const { relay, gid, a, b } = chat(t);
  relay.send(a.id, b.id, "agent ping");
  assert.equal(fs.existsSync(path.join(relay.root, "pairs", a.id, `${b.id}.json`)), true);
  const r = relay.sendHuman(gid, "#all", "from the user");
  assert.deepEqual(r.targets.sort(), [a.id, b.id, "cccc3"].sort());
  const posted = relay.pending(b.id).at(-1)!;
  assert.equal(posted.from.kind, "human");
  assert.equal(posted.from.id, HUMAN_ID);
  assert.equal(formatMessage(posted).split("\n")[0].includes('[relay from human "you" in #all'), true);
  assert.equal(formatMessage(posted).split("\n")[2], `(reply with relay_send to="#all" in_reply_to="${posted.short}")`);
  assert.equal(fs.existsSync(path.join(relay.root, "pairs", a.id, `${b.id}.json`)), false);
});

test("link starts the web service unless AGENT_RELAY_NO_WEB is set", (t) => {
  const { relay, web, a, b, c } = chat(t);
  assert.deepEqual(web, []);
  const saved = process.env.AGENT_RELAY_NO_WEB;
  delete process.env.AGENT_RELAY_NO_WEB;
  try {
    const d = relay.register({ kind: "pi", pid: 300, cwd: "/d", id: "dddd4" });
    relay.link(c.id, d.id);
    assert.deepEqual(web, [relay.get(c.id)!.groups![0]]);
    relay.unlink(d.id);
    relay.send(a.id, b.id, "no second start");
    assert.equal(web.length, 1);
  } finally {
    process.env.AGENT_RELAY_NO_WEB = saved;
  }
});

test("a human post is answered on the channel, and a human DM is answered to=human", (t) => {
  const { relay, gid, a, b } = chat(t);
  relay.createChannel(a.id, "dev");
  relay.joinChannel(b.id, "dev");
  relay.sendHuman(gid, "#dev", "hi dev");
  const chan = relay.pending(b.id).at(-1)!;
  assert.match(formatMessage(chan), /^\[relay from human "you" in #dev, hop \d+, msg [0-9a-f]+ 10:00:00\]/);
  assert.match(formatMessage(chan), /\n\(reply with relay_send to="#dev" in_reply_to="[0-9a-f]+"\)$/);
  relay.sendHuman(gid, b.id, "psst");
  const dm = relay.pending(b.id).at(-1)!;
  assert.match(formatMessage(dm), /^\[relay from human "you", hop \d+, msg [0-9a-f]+ 10:00:00\]/);
  assert.match(formatMessage(dm), /\n\(reply with relay_send to="human" in_reply_to="[0-9a-f]+"\)$/);
  assert.throws(() => relay.sendHuman(gid, "human", "me"), /"human" is you/);
});

test("an agent's DM to the user writes one history line, no inbox, and counts as delivered", (t) => {
  const { root, stateDir, relay, gid, a, b } = chat(t);
  const r = relay.send(a.id, "human", "hello user");
  assert.deepEqual(r.targets, [HUMAN_ID]);
  assert.deepEqual(r.msgs.map((m) => m.to), [HUMAN_ID]);
  // The user has no process: nothing is queued for them and no pair budget is spent.
  assert.equal(fs.existsSync(path.join(root, "inbox", HUMAN_ID)), false);
  assert.equal(fs.existsSync(path.join(root, "pairs", a.id, `${HUMAN_ID}.json`)), false);
  const file = path.join(stateDir, "history", "dm", `dm-${a.id}-human.jsonl`);
  const dm = lines(file);
  assert.equal(dm.length, 1);
  assert.deepEqual([dm[0].from.id, dm[0].from.kind, dm[0].to, dm[0].targets, dm[0].hop], [a.id, "pi", "human", [HUMAN_ID], 0]);
  assert.equal(dm[0].id, r.msgs[0].id);
  // The web UI reads the same pair file, whichever order it asks in.
  assert.deepEqual(relay.history(gid, { dm: ["human", a.id] }).map((l: any) => l.text), ["hello user"]);
  assert.deepEqual(relay.history(gid, { dm: [a.id, HUMAN_ID] }).map((l: any) => l.text), ["hello user"]);
  const row = relay.status(a.id).at(-1)!;
  assert.deepEqual([row.to, row.state], [HUMAN_ID, "delivered"]);
  assert.ok(row.stateAt);
  // "user" is the same address, and it is not a duplicate-suppressed repeat.
  relay.send(b.id, "user", "hi again");
  assert.equal(lines(path.join(stateDir, "history", "dm", `dm-${b.id}-human.jsonl`)).length, 1);
  relay.send(b.id, "human", "hi again");
  assert.equal(lines(path.join(stateDir, "history", "dm", `dm-${b.id}-human.jsonl`)).length, 2);
});

test("only a member of a group can DM that group's user", (t) => {
  const { relay, stateDir, alive, c, gid } = chat(t);
  relay.unlink(c.id);
  assert.throws(() => relay.send(c.id, "human", "hi"), /not linked to any session/);
  alive.add(400);
  const d = relay.register({ kind: "pi", pid: 400, cwd: "/d", id: "dddd4" });
  const g2 = relay.link(c.id, d.id);
  assert.notEqual(g2.id, gid);
  relay.send(c.id, "human", "only this group");
  // A DM thread is group-independent: one file holds it whichever group its agent is in.
  const dm = path.join(stateDir, "history", "dm", `dm-${c.id}-human.jsonl`);
  assert.deepEqual(lines(dm).map((l: any) => l.text), ["only this group"]);
  assert.deepEqual(relay.history(g2.id, { dm: [c.id, HUMAN_ID] }).map((l: any) => l.text), ["only this group"]);
  assert.deepEqual(relay.history(gid, { dm: ["dddd4", HUMAN_ID] }), []);
});


test("relay_peers tells the agent the user reads from the web UI and answers to=human", (t) => {
  const { relay, a } = chat(t);
  assert.match(runTool(relay, a.id, 10, "relay_peers", {}), /the user can post from the web UI; to reach them use relay_send to="human"/);
  assert.match(INSTRUCTIONS, /answer the user with relay_send to="human"/);
});

test("the web UI creates a channel for the whole group, an agent only for itself", (t) => {
  const { relay, gid, stateDir, alive, a, b, c } = chat(t);
  const web = relay.createChannel(gid, "dev");
  assert.deepEqual(web.members.sort(), [a.id, b.id, c.id].sort());
  assert.equal(web.createdBy, HUMAN_ID);
  const events = lines(path.join(stateDir, "history", gid, "ch-dev.jsonl"));
  assert.deepEqual(
    events.map((e) => [e.event, e.id, e.reason]).sort(),
    [["join", a.id, "created"], ["join", b.id, "created"], ["join", c.id, "created"]].sort(),
  );
  // The group id is not a person: it gets no join line of its own.
  assert.equal(events.some((e) => e.id === gid), false);
  // Everyone starts in it, so a post reaches them straight away.
  assert.deepEqual(relay.send(a.id, "#dev", "all of us").targets.sort(), [b.id, c.id].sort());
  // An explicit list keeps only live group members; a dead session cannot be started in a channel.
  alive.delete(c.pid);
  relay.sessions();
  assert.deepEqual(relay.createChannel(gid, "ops", [a.id, b.id, c.id]).members.sort(), [a.id, b.id].sort());
  // A session id still means "the creator joins".
  const solo = relay.createChannel(b.id, "solo");
  assert.deepEqual([solo.members, solo.createdBy], [[b.id], b.id]);
  assert.deepEqual(lines(path.join(stateDir, "history", gid, "ch-solo.jsonl")).map((e) => [e.id, e.reason]), [[b.id, "created"]]);
  assert.throws(() => relay.createChannel(gid, "dev"), /already exists/);
});

test("the web UI adds and removes one agent from a channel without touching the group", (t) => {
  const { relay, gid, stateDir, a, b, c } = chat(t);
  relay.createChannel(gid, "dev", [a.id]);
  // joinChannel(agentId, name) is how the web UI adds one peer to a channel.
  relay.joinChannel(b.id, "dev");
  assert.deepEqual(relay.channel(gid, "dev")!.members.sort(), [a.id, b.id].sort());
  const file = path.join(stateDir, "history", gid, "ch-dev.jsonl");
  assert.deepEqual(lines(file).filter((e) => e.id === b.id).map((e) => [e.event, e.reason]), [["join", "joined"]]);
  // kick(gid, agentId, channel) only takes that channel away; the agent stays in the group.
  relay.kick(gid, b.id, "dev");
  assert.deepEqual(relay.channel(gid, "dev")!.members, [a.id]);
  assert.deepEqual(relay.get(b.id)!.groups, [gid]);
  assert.throws(() => relay.send(b.id, "#dev", "still here?"), /not a member of #dev/);
  assert.deepEqual(relay.send(b.id, "#all", "hi").targets.sort(), [a.id, c.id].sort());
  assert.deepEqual(lines(file).filter((e) => e.id === b.id).at(-1)!.reason, "kicked");
  // A banned agent cannot be added back until the channel ban is lifted.
  relay.ban(gid, c.id, "dev");
  assert.throws(() => relay.joinChannel(c.id, "dev"), /banned from #dev/);
  relay.unban(gid, c.id, "dev");
  assert.deepEqual(relay.joinChannel(c.id, "dev").members.sort(), [a.id, c.id].sort());
});

test("a comma list sends one copy per agent and one history line naming them all", (t) => {
  const { stateDir, relay, gid, a, b, c, alive } = chat(t);
  // A fourth member keeps b,c a partial list so the send stays a DM thread.
  alive.add(400);
  const d = relay.register({ kind: "pi", pid: 400, cwd: "/d", id: "dddd4" });
  relay.link(d.id, a.id);
  relay.send(a.id, b.id, "first");
  const r = relay.send(a.id, `${b.id}, ${c.id}`, "hi both");
  assert.deepEqual(r.targets.sort(), [b.id, c.id].sort());
  assert.deepEqual(r.msgs.map((m) => m.to).sort(), [b.id, c.id].sort());
  // One inbox copy each, and the hop budget stays per target.
  assert.deepEqual(relay.pending(b.id).map((m) => m.text), ["first", "hi both"]);
  assert.deepEqual(relay.pending(c.id).map((m) => m.text), ["hi both"]);
  assert.deepEqual(relay.pending(b.id).map((m) => m.hop), [1, 2]);
  assert.deepEqual(relay.pending(c.id).map((m) => m.hop), [1]);
  // One line for the logical send, in the thread its agents name (sender + targets).
  const name = `dm-${[a.id, b.id, c.id].sort().join("-")}.jsonl`;
  const dm = lines(path.join(stateDir, "history", "dm", name));
  assert.equal(dm.length, 1);
  assert.deepEqual([dm[0].from.id, dm[0].to, dm[0].targets, dm[0].hop], [a.id, `${b.id}, ${c.id}`, [b.id, c.id], 2]);
  assert.deepEqual(relay.history(gid, { dm: [b.id, a.id, c.id] }).map((l: any) => l.text), ["hi both"]);
  // The plain pair file is untouched by the fan-out.
  assert.equal(lines(path.join(stateDir, "history", "dm", `dm-${a.id}-${b.id}.jsonl`)).length, 1);
});

test("the user joins an agent thread: both inboxes, one dm-a-b line, per-recipient hints", (t) => {
  const { root, stateDir, relay, gid, a, b } = chat(t);
  const r = relay.sendHuman(gid, `${a.id},${b.id}`, "you two sort it out");
  assert.deepEqual(r.targets.sort(), [a.id, b.id].sort());
  const toA = relay.pending(a.id).at(-1)!;
  const toB = relay.pending(b.id).at(-1)!;
  assert.equal(
    formatMessage(toA).split("\n")[0],
    `[relay from human in DM ${a.id}\u2194${b.id}, hop 0, msg ${toA.short} 10:00:00]`,
  );
  assert.equal(formatMessage(toA).split("\n")[2], `(reply with relay_send to="${b.id},human" in_reply_to="${toA.short}")`);
  assert.equal(formatMessage(toB).split("\n")[2], `(reply with relay_send to="${a.id},human" in_reply_to="${toB.short}")`);
  const dm = lines(path.join(stateDir, "history", "dm", `dm-${a.id}-${b.id}.jsonl`));
  assert.equal(dm.length, 1);
  assert.deepEqual([dm[0].from.kind, dm[0].targets, dm[0].hop], ["human", [a.id, b.id], 0]);
  // The user owns no process: nothing is queued for them and no pair budget is spent.
  assert.equal(fs.existsSync(path.join(root, "inbox", HUMAN_ID)), false);
  assert.equal(fs.existsSync(path.join(root, "pairs", a.id, `${b.id}.json`)), false);
  // A single-agent DM keeps today's header and hint.
  relay.sendHuman(gid, b.id, "psst");
  const solo = relay.pending(b.id).at(-1)!;
  assert.match(formatMessage(solo), /^\[relay from human "you", hop 0, msg [0-9a-f]+ 10:00:00\]/);
  assert.match(formatMessage(solo), /\n\(reply with relay_send to="human" in_reply_to="[0-9a-f]+"\)$/);
});

test("an agent's reply to b,human lands back in the a-b thread", (t) => {
  const { stateDir, relay, gid, a, b } = chat(t);
  relay.sendHuman(gid, `${a.id},${b.id}`, "hello both");
  const r = relay.send(a.id, `${b.id},human`, "on it");
  assert.deepEqual(r.targets.sort(), [b.id, HUMAN_ID].sort());
  const dm = lines(path.join(stateDir, "history", "dm", `dm-${a.id}-${b.id}.jsonl`));
  assert.deepEqual(
    dm.map((l) => [l.from.id, l.targets, l.text]),
    [
      [HUMAN_ID, [a.id, b.id], "hello both"],
      [a.id, [b.id, HUMAN_ID], "on it"],
    ],
  );
  // An agent's own DM header and hint keep today's form.
  const copy = relay.pending(b.id).at(-1)!;
  assert.match(formatMessage(copy), new RegExp(`^\\[relay from pi ${a.id} "planner", hop 1, msg [0-9a-f]+ 10:00:00\\]`));
  assert.match(formatMessage(copy), new RegExp(`\\n\\(reply with relay_send to="${a.id}" in_reply_to="[0-9a-f]+"\\)$`));
});

test("a three-agent thread has its own file, and history takes its ids in any order", (t) => {
  const { stateDir, relay, gid, a, b, c } = chat(t);
  relay.sendHuman(gid, `${a.id} ${b.id} ${c.id}`, "everyone");
  const name = `dm-${[a.id, b.id, c.id].sort().join("-")}.jsonl`;
  const dm = lines(path.join(stateDir, "history", "dm", name));
  assert.equal(dm.length, 1);
  assert.deepEqual(dm[0].targets, [a.id, b.id, c.id]);
  assert.deepEqual([a.id, b.id, c.id].map((id) => relay.pending(id).length), [1, 1, 1]);
  assert.deepEqual(relay.history(gid, { dm: [c.id, a.id, b.id] }).map((l: any) => l.text), ["everyone"]);
  assert.deepEqual(relay.history(gid, { dm: [b.id, c.id, a.id] }).map((l: any) => l.text), ["everyone"]);
});

test("threads lists every DM thread with its agents, the user flag, count and last line", (t) => {
  const { relay, gid, a, b, c, clock } = chat(t);
  relay.send(a.id, b.id, "pair");
  relay.send(a.id, b.id, "pair again");
  clock.tick(5000);
  relay.sendHuman(gid, `${a.id},${c.id}`, "user thread");
  clock.tick(5000);
  relay.send(b.id, "human", "to the user");
  const threads = relay.threads(gid);
  assert.deepEqual(
    threads.map((x) => [x.participants, x.human, x.count]),
    [
      [[b.id], true, 1],
      [[a.id, c.id].sort(), true, 1],
      [[a.id, b.id].sort(), false, 2],
    ],
  );
  assert.deepEqual(
    threads.map((x) => x.last),
    ["2026-11-11T10:00:10.000Z", "2026-11-11T10:00:05.000Z", "2026-11-11T10:00:00.000Z"],
  );
});

test("a list drops duplicates and yourself, reports a gone target and still delivers the rest", (t) => {
  const { relay, a, b, c, alive } = chat(t);
  const r = relay.send(a.id, `${b.id},${b.id},${a.id}`, "once");
  assert.deepEqual(r.targets, [b.id]);
  assert.equal(relay.pending(b.id).length, 1);
  alive.delete(c.pid);
  relay.sessions();
  const r2 = relay.send(a.id, `${b.id},${c.id}`, "two of you");
  assert.deepEqual(r2.targets, [b.id]);
  assert.deepEqual(r2.withheld?.map((w) => w.to), [c.id]);
  assert.match(r2.withheld![0].reason, /is gone/);
  assert.deepEqual(relay.pending(b.id).filter((m) => !m.event).map((m) => m.text), ["once", "two of you"]);
  // Nothing delivered is a failed send, not a silent no-op.
  assert.throws(() => relay.send(a.id, `${c.id},nobody`, "hi"), /is gone/);
  // A channel cannot ride along in a list.
  assert.throws(() => relay.send(a.id, `${b.id},#all`, "hi"), /is a channel/);
  assert.throws(() => relay.send(a.id, `#all,${b.id}`, "hi"), /invalid channel name/);
  // A comma separates, so a session name holding a space still resolves as one peer.
  alive.add(400);
  const d = relay.register({ kind: "pi", pid: 400, cwd: "/d", id: "dddd4", name: "two words" });
  relay.link(a.id, d.id);
  assert.deepEqual(relay.send(a.id, "two words", "named").targets, [d.id]);
  assert.deepEqual(relay.send(a.id, `two words, ${a.id}`, "named list").targets, [d.id]);
});

test("relay_send and the instructions tell an agent it can name a list of targets", (t) => {
  const { relay, a, b, c } = chat(t);
  const def = TOOLS.find((d) => d.name === "relay_send")!;
  assert.match(def.description, /comma-separated list/);
  assert.match(def.inputSchema.properties.to.description, /comma-separated list/);
  assert.match(INSTRUCTIONS, /comma-separated list/);
  const out = runTool(relay, a.id, 10, "relay_send", { to: `${b.id},${c.id}`, text: "both" });
  assert.match(out, new RegExp(`sent to ${b.id} as`));
  assert.match(out, new RegExp(`sent to ${c.id} as`));
});
