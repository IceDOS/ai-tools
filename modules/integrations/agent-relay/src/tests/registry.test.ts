import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { Relay, ancestors, readConfig } from "../core.ts";
import { tmpRelay, tmpRoot } from "./helpers.ts";

const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const os = process.getBuiltinModule("node:os") as typeof import("node:os");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");

test("register assigns a 5-hex id and writes the record", () => {
  const { relay, root } = tmpRelay();
  const r = relay.register({ kind: "pi", pid: 100, cwd: "/x" });
  assert.match(r.id, /^[0-9a-f]{5}$/);
  assert.ok(fs.existsSync(path.join(root, "sessions", `${r.id}.json`)));
  assert.ok(fs.existsSync(path.join(root, "inbox", r.id)));
});

test("register uses a valid free preferred id", () => {
  const { relay } = tmpRelay();
  assert.equal(relay.register({ kind: "pi", pid: 100, cwd: "/x", id: "3f2a9" }).id, "3f2a9");
});

test("register ignores a taken or invalid preferred id", () => {
  const { relay } = tmpRelay();
  relay.register({ kind: "pi", pid: 100, cwd: "/x", id: "3f2a9" });
  assert.notEqual(relay.register({ kind: "claude", pid: 200, cwd: "/x", id: "3f2a9" }).id, "3f2a9");
  assert.match(relay.register({ kind: "agy", pid: 300, cwd: "/x", id: "NOPE" }).id, /^[0-9a-f]{5}$/);
});

test("register is idempotent per pid and kind and merges agent fields", () => {
  const { relay } = tmpRelay();
  const a = relay.register({ kind: "agy", pid: 100, cwd: "/x", agent: { lsAddress: "1" } });
  const b = relay.register({ kind: "agy", pid: 100, cwd: "/y", agent: { csrf: "2" } });
  assert.equal(a.id, b.id);
  assert.deepEqual(relay.get(a.id)?.agent, { lsAddress: "1", csrf: "2" });
  assert.equal(relay.sessions().length, 1);
});

test("dead sessions are pruned with their inbox", () => {
  const { relay, alive, root } = tmpRelay();
  const r = relay.register({ kind: "pi", pid: 100, cwd: "/x" });
  alive.delete(100);
  assert.equal(relay.sessions().length, 0);
  assert.ok(!fs.existsSync(path.join(root, "inbox", r.id)));
});

test("findByPid returns the first ancestor with a record", () => {
  const { relay } = tmpRelay();
  const r = relay.register({ kind: "claude", pid: 200, cwd: "/x" });
  assert.equal(relay.findByPid([999, 200, 1])?.id, r.id);
  assert.equal(relay.findByPid([999]), undefined);
});

test("ancestors starts at the given pid and includes the parent", () => {
  const child = spawn("sleep", ["5"]);
  try {
    const chain = ancestors(child.pid!);
    assert.equal(chain[0], child.pid);
    assert.equal(chain[1], process.pid);
  } finally {
    child.kill();
  }
});

test("readConfig defaults hopLimit to 10 and reads the config file", () => {
  const dir = tmpRoot("relay-cfg-");
  assert.equal(readConfig({ XDG_CONFIG_HOME: dir }).hopLimit, 10);
  fs.mkdirSync(path.join(dir, "agent-relay"));
  fs.writeFileSync(path.join(dir, "agent-relay", "config.json"), JSON.stringify({ hopLimit: 3 }));
  assert.equal(readConfig({ XDG_CONFIG_HOME: dir }).hopLimit, 3);
});

test("pin reuse beats AGENT_RELAY_ID", () => {
  const { relay, alive } = tmpRelay();
  const r1 = relay.register({ kind: "claude", pid: 100, cwd: "/x", session: "sess-1" });
  assert.match(r1.id, /^[0-9a-f]{5}$/);
  alive.delete(100);
  relay.sessions();
  const r2 = relay.register({ kind: "claude", pid: 200, cwd: "/x", session: "sess-1", id: "aaaaa" });
  assert.equal(r2.id, r1.id);
  assert.notEqual(r2.id, "aaaaa");
});

test("pin ignored when id taken by live session", () => {
  const { relay } = tmpRelay();
  const r1 = relay.register({ kind: "claude", pid: 100, cwd: "/x", session: "sess-1" });
  relay.writePin("claude", "sess-2", r1.id);
  const r2 = relay.register({ kind: "claude", pid: 200, cwd: "/x", session: "sess-2" });
  assert.notEqual(r2.id, r1.id);
  assert.match(r2.id, /^[0-9a-f]{5}$/);
  assert.equal(relay.readPin("claude", "sess-2"), r2.id);
});

test("prunePins removes pins older than maxAgeMs", () => {
  const { relay } = tmpRelay();
  relay.writePin("pi", "old-sess", "11111");
  relay.writePin("pi", "new-sess", "22222");
  const p = relay.pinPath("pi", "old-sess");
  const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);
  fs.utimesSync(p, tenDaysAgo, tenDaysAgo);
  relay.prunePins(5 * 86_400_000);
  assert.equal(relay.readPin("pi", "old-sess"), undefined);
  assert.equal(relay.readPin("pi", "new-sess"), "22222");
});

test("non-pinned register with input.id rejects id in pin files", () => {
  const { relay } = tmpRelay();
  relay.writePin("claude", "sess-pinned", "11111");
  const r = relay.register({ kind: "pi", pid: 100, cwd: "/x", id: "11111" });
  assert.notEqual(r.id, "11111");
  assert.match(r.id, /^[0-9a-f]{5}$/);
});

test("non-pinned register with input.id rejects dead member id in group", () => {
  const { relay } = tmpRelay();
  const groupFile = relay.groupPath("g100");
  fs.writeFileSync(groupFile, JSON.stringify({ id: "g100", members: ["22222", "33333"] }));
  const r = relay.register({ kind: "pi", pid: 100, cwd: "/x", id: "22222" });
  assert.notEqual(r.id, "22222");
  assert.match(r.id, /^[0-9a-f]{5}$/);
  assert.deepEqual(r.groups, []);
});

test("hex loop avoids ids in pin files and group members", () => {
  const { relay } = tmpRelay();
  relay.writePin("claude", "sess-pinned", "11111");
  const groupFile = relay.groupPath("g100");
  fs.writeFileSync(groupFile, JSON.stringify({ id: "g100", members: ["22222", "33333"] }));
  for (let i = 0; i < 10; i++) {
    const r = relay.register({ kind: "pi", pid: 100 + i, cwd: "/x" });
    assert.notEqual(r.id, "11111");
    assert.notEqual(r.id, "22222");
    assert.notEqual(r.id, "33333");
  }
});

test("pinned reuse of own id stays allowed even when in pin store and group", () => {
  const { relay, alive } = tmpRelay();
  const a = relay.register({ kind: "claude", pid: 100, cwd: "/a", session: "c-sess-own" });
  const b = relay.register({ kind: "pi", pid: 200, cwd: "/b", session: "p-sess-own" });
  const g = relay.link(a.id, b.id);
  alive.delete(100);
  relay.sessions();
  const a2 = relay.register({ kind: "claude", pid: 300, cwd: "/a", session: "c-sess-own" });
  assert.equal(a2.id, a.id);
  assert.deepEqual(a2.groups, [g.id]);
});

test("same-process session switch takes back the resumed session's pinned ID and group (pi /resume)", () => {
  const { relay } = tmpRelay();
  const old = relay.register({ kind: "pi", pid: 100, cwd: "/a", session: "s-old" });
  const peer = relay.register({ kind: "claude", pid: 200, cwd: "/b" });
  relay.link(old.id, peer.id);
  const gid = relay.get(old.id)!.groups![0];
  relay.unregister(old.id);
  const fresh = relay.register({ kind: "pi", pid: 100, cwd: "/a", session: "s-new" });
  const back = relay.register({ kind: "pi", pid: 100, cwd: "/a", session: "s-old" });
  assert.equal(back.id, old.id);
  assert.deepEqual(back.groups, [gid]);
  assert.equal(relay.get(fresh.id), undefined);
  assert.equal(relay.readPin("pi", "s-new"), fresh.id);
  assert.equal(relay.readPin("pi", "s-old"), old.id);
});

test("session switch leaves a pin held by a live session alone", () => {
  const { relay } = tmpRelay();
  const a = relay.register({ kind: "pi", pid: 100, cwd: "/a", session: "s1" });
  const b = relay.register({ kind: "pi", pid: 200, cwd: "/b", session: "s2" });
  const r = relay.register({ kind: "pi", pid: 200, cwd: "/b", session: "s1" });
  assert.equal(r.id, b.id);
  assert.equal(r.session, "s1");
  assert.equal(relay.readPin("pi", "s1"), a.id);
});

test("opencode root sessions resume their pinned ID per scope", () => {
  const { relay } = tmpRelay();
  const old = relay.register({ kind: "opencode", pid: 100, cwd: "/a", scope: "r-old", session: "r-old" });
  relay.unregister(old.id);
  relay.register({ kind: "opencode", pid: 100, cwd: "/a", scope: "r-new", session: "r-new" });
  const back = relay.register({ kind: "opencode", pid: 100, cwd: "/a", scope: "r-old", session: "r-old" });
  assert.equal(back.id, old.id);
});

test("a renamed session keeps its name when its conversation reconnects", () => {
  const { relay, alive } = tmpRelay();
  const a = relay.register({ kind: "agy", pid: 100, cwd: "/a" });
  relay.rename(a.id, "Planner");
  // agy reports its conversation only after it registered.
  relay.register({ kind: "agy", pid: 100, cwd: "/a", session: "conv" });
  alive.delete(100);
  relay.sessions();
  const back = relay.register({ kind: "agy", pid: 200, cwd: "/a", session: "conv" });
  assert.equal(back.id, a.id);
  assert.equal(back.name, "Planner");
});

test("a relay rename outlives the agent's own session name, on reload and on reconnect", () => {
  const { relay } = tmpRelay();
  const input = { kind: "pi" as const, pid: 100, cwd: "/a", session: "s", name: "my chat" };
  const a = relay.register(input);
  assert.equal(relay.register({ ...input, name: "new title" }).name, "new title");
  relay.rename(a.id, "Signal");
  assert.equal(relay.register(input).name, "Signal");
  relay.unregister(a.id);
  assert.equal(relay.register(input).name, "Signal");
});

test("/resume restores the conversation's own name over the one it leaves", () => {
  const { relay } = tmpRelay();
  const a = relay.register({ kind: "claude", pid: 100, cwd: "/a", session: "s1" });
  relay.rename(a.id, "Planner");
  relay.unregister(a.id);
  const b = relay.register({ kind: "claude", pid: 100, cwd: "/a", session: "s2" });
  relay.rename(b.id, "Graphics");
  assert.equal(relay.register({ kind: "claude", pid: 100, cwd: "/a", session: "s1" }).name, "Planner");
});

test("a spawned agent keeps its preassigned name on reconnect", () => {
  const { relay } = tmpRelay();
  relay.addPending("abcde", { name: "Worker" });
  const input = { kind: "pi" as const, pid: 100, cwd: "/a", id: "abcde", session: "s" };
  assert.equal(relay.register(input).name, "Worker");
  relay.unregister("abcde");
  assert.equal(relay.register(input).name, "Worker");
});

test("a reconnecting session does not take back a name a live peer now holds", () => {
  const { relay } = tmpRelay();
  const a = relay.register({ kind: "claude", pid: 100, cwd: "/a", session: "s1" });
  const b = relay.register({ kind: "pi", pid: 200, cwd: "/b", session: "s2" });
  relay.link(a.id, b.id);
  relay.rename(a.id, "Planner");
  relay.unregister(a.id);
  relay.rename(b.id, "Planner");
  const back = relay.register({ kind: "claude", pid: 100, cwd: "/a", session: "s1" });
  assert.equal(back.id, a.id);
  assert.equal(back.name, undefined);
});

test("setAbout flattens to one line, caps at 120 and clears on empty", () => {
  const { relay, root } = tmpRelay();
  const r = relay.register({ kind: "pi", pid: 100, cwd: "/x" });
  assert.equal(relay.setAbout(r.id, "a\nb\u0007  c").about, "a b c");
  assert.equal(relay.setAbout(r.id, "x".repeat(200)).about, "x".repeat(120));
  assert.equal(relay.get(r.id)?.about, "x".repeat(120));
  const cleared = relay.setAbout(r.id, "");
  assert.equal(cleared.about, undefined);
  assert.ok(!("about" in (cleared as unknown as Record<string, unknown>)));
  const raw = JSON.parse(fs.readFileSync(path.join(root, "sessions", `${r.id}.json`), "utf8"));
  assert.ok(!("about" in raw));
});

test("registering the same process with another session drops about; the same session keeps it", () => {
  const { relay } = tmpRelay();
  const a = relay.register({ kind: "claude", pid: 100, cwd: "/x", session: "s1" });
  relay.setAbout(a.id, "working on tests");
  const same = relay.register({ kind: "claude", pid: 100, cwd: "/x", session: "s1" });
  assert.equal(same.id, a.id);
  assert.equal(same.about, "working on tests");
  const moved = relay.register({ kind: "claude", pid: 100, cwd: "/x", session: "s2" });
  assert.equal(moved.id, a.id);
  assert.equal(moved.about, undefined);
  assert.equal(relay.get(a.id)?.about, undefined);
});

test("setBusy writes only on a change and stamps busyAt", () => {
  const root = tmpRoot("relay-busy-");
  const stateDir = path.join(root, "state");
  let t = Date.parse("2026-11-11T10:00:00Z");
  const alive = new Set([100]);
  class CountingRelay extends Relay {
    writes = 0;
    protected override write(file: string, data: unknown): void {
      this.writes++;
      super.write(file, data);
    }
  }
  const relay = new CountingRelay({ root, stateDir, isAlive: (p) => alive.has(p), now: () => new Date(t), ancestorsOf: (p) => [p] });
  const r = relay.register({ kind: "pi", pid: 100, cwd: "/x" });
  relay.writes = 0;
  relay.setBusy(r.id, true);
  assert.equal(relay.writes, 1);
  const first = relay.get(r.id)!.agent?.busyAt;
  assert.equal(first, t);
  t += 5000;
  relay.setBusy(r.id, true);
  assert.equal(relay.writes, 1);
  assert.equal(relay.get(r.id)!.agent?.busyAt, first);
  relay.setBusy(r.id, false);
  assert.equal(relay.writes, 2);
  assert.equal(relay.get(r.id)!.agent?.busy, false);
  assert.equal(relay.get(r.id)!.agent?.busyAt, t);
  assert.throws(() => relay.setBusy("fffff", true), /not registered/);
});

test("about survives when the session is only learned later", () => {
  const { relay, alive } = tmpRelay();
  const r = relay.register({ kind: "agy", pid: 100, cwd: "/x" });
  relay.setAbout(r.id, "investigating card");
  const learned = relay.register({ kind: "agy", pid: 100, cwd: "/x", session: "conv-1" });
  assert.equal(learned.session, "conv-1");
  assert.equal(learned.about, "investigating card");
  const switched = relay.register({ kind: "agy", pid: 100, cwd: "/x", session: "conv-2" });
  assert.equal(switched.about, undefined);
  assert.equal(relay.get(r.id)?.about, undefined);
  assert.ok(alive.has(100));
});
