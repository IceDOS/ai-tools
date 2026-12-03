
import { test } from "node:test";
import assert from "node:assert/strict";
import { HUMAN_ID, Relay } from "../core.ts";
import "./helpers.ts"; // sets AGENT_RELAY_NO_WEB so no test starts the user's web service

const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const os = process.getBuiltinModule("node:os") as typeof import("node:os");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");
const cp = process.getBuiltinModule("node:child_process") as typeof import("node:child_process");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function mk(t: { after: (fn: () => void) => void }, alive: number[] = [100, 200, 300, 400]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "a4-"));
  const stateDir = path.join(root, "state");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const set = new Set(alive);
  const kills: { pid: number; signal: string }[] = [];
  const web: string[] = [];
  const relay = new Relay({
    root,
    stateDir,
    isAlive: (p) => set.has(p),
    ancestorsOf: (p) => [p],
    kill: (pid, signal) => kills.push({ pid, signal }),
    webStart: (gid) => web.push(gid),
  });
  return { root, stateDir, relay, set, kills, web };
}

const reg = (r: Relay, kind: string, pid: number, id: string) => r.register({ kind, pid, cwd: "/tmp", id });
const lines = (file: string): any[] =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];

// A4-1 (B3 finding 1): a shell script acting for an agent must not bypass its pause or ban.
test("A4-1 sendScript on behalf of a paused or banned agent is refused", (t) => {
  const { relay } = mk(t, [100, 200, 300]);
  const a = reg(relay, "pi", 100, "aaaa1");
  const b = reg(relay, "pi", 200, "bbbb2");
  const c = reg(relay, "pi", 300, "cccc3");
  const g = relay.link(a.id, b.id);
  relay.link(b.id, c.id);
  relay.pause(a.id);
  assert.throws(() => relay.send(a.id, b.id, "direct"), /paused/);
  assert.throws(() => relay.sendScript(b.id, "via a shell", { onBehalfOf: a.id }), /paused/);
  relay.resume(a.id);
  relay.ban(g.id, a.id);
  assert.throws(() => relay.sendScript(b.id, "via a shell", { onBehalfOf: a.id }), /banned from group/);
  assert.equal(relay.pending(b.id).filter((m) => !m.event).length, 0, "nothing was delivered");
  // A script that is not acting for an agent is unaffected.
  assert.equal(relay.sendScript(b.id, "standalone").text, "standalone");
  assert.equal(relay.pending(b.id).filter((m) => !m.event).length, 1);
});

// A4-2 (finding 2): a record's pid may now belong to an unrelated process.
test("A4-2 deleteAgent skips a dead pid and a pid that was reused", async (t) => {
  const { relay, kills, set } = mk(t, [100]);
  const a = reg(relay, "pi", 100, "aaaa1");
  set.delete(100);
  relay.deleteAgent(a.id, { kill: true });
  assert.deepEqual(kills, [], "a dead session is not signalled");

  // Real /proc: a live child stands in for the process that reused the pid.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "a4-pid-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const real = new Relay({ root, stateDir: path.join(root, "state"), ancestorsOf: (p) => [p] });
  const child = cp.spawn(process.execPath, ["-e", "setTimeout(() => {}, 300000)"], { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  await sleep(200);
  const rec = real.register({ kind: "pi", pid: child.pid!, cwd: "/tmp" });
  const file = path.join(root, "sessions", `${rec.id}.json`);
  const disk = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.ok(disk.start, "the record keeps the /proc start time");
  // A different start time is what a reused pid looks like: same number, other process.
  fs.writeFileSync(file, JSON.stringify({ ...disk, start: `${Number(disk.start) + 1}` }));
  real.deleteAgent(rec.id, { kill: true });
  await sleep(250);
  let alive = true;
  try {
    process.kill(child.pid!, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, true, "the unrelated process must not be signalled");

  // The same process is still killed: the guard only rejects a mismatch.
  const rec2 = real.register({ kind: "claude", pid: child.pid!, cwd: "/tmp" });
  real.deleteAgent(rec2.id, { kill: true });
  await new Promise((r) => child.on("exit", r));
  assert.equal(child.signalCode, "SIGTERM");
});

// A5-1: a record with no start time (legacy) or an unreadable /proc cannot be verified, so no signal.
test("A5-1 deleteAgent refuses to signal a record without a verified start", (t) => {
  const { root, relay, set, kills } = mk(t, [100, 200]);
  const a = reg(relay, "pi", 100, "aaaa1");
  const file = path.join(root, "sessions", `${a.id}.json`);
  const disk = JSON.parse(fs.readFileSync(file, "utf8"));
  delete disk.start;
  fs.writeFileSync(file, JSON.stringify(disk));
  assert.deepEqual(relay.deleteAgent(a.id, { kill: true }), { killed: false, reason: "not killed: process identity unverified" });
  assert.deepEqual(kills, [], "an unverifiable record is not signalled");
  assert.equal(relay.get(a.id), undefined, "the session is still unregistered");

  // A pid that is already gone says so, rather than claiming an unverified identity.
  const b = reg(relay, "pi", 200, "bbbb2");
  set.delete(200);
  assert.deepEqual(relay.deleteAgent(b.id, { kill: true }), { killed: false, reason: "not killed: process already gone" });
  assert.deepEqual(kills, []);
});

// A4-3 (finding 3): two readers reaping one dead session must announce it once.
test("A4-3 a dead session is reaped and announced exactly once", (t) => {
  const { root, stateDir } = mk(t);
  const alive = new Set([100, 200, 300]);
  let armed = false;
  let other: Relay | undefined;
  const first = new Relay({
    root,
    stateDir,
    ancestorsOf: (p) => [p],
    isAlive: (p) => {
      // Another process reaps the same record while we sit between read and forget.
      if (armed && p === 300) {
        armed = false;
        other!.sessions();
      }
      return alive.has(p);
    },
  });
  other = new Relay({ root, stateDir, isAlive: (p) => alive.has(p), ancestorsOf: (p) => [p] });
  const a = reg(first, "pi", 100, "aaaa1");
  const b = reg(first, "pi", 200, "bbbb2");
  const d = reg(first, "pi", 300, "dddd4");
  first.link(a.id, b.id);
  first.link(b.id, d.id);
  const gid = first.get(a.id)!.groups![0];
  alive.delete(300);
  armed = true;
  first.sessions();
  const leaves = lines(path.join(stateDir, "history", gid, "ch-all.jsonl")).filter((l) => l.event === "leave");
  assert.deepEqual(leaves.map((l) => l.id), [d.id]);
  const notices = first.pending(a.id).filter((m) => m.event?.event === "leave");
  assert.equal(notices.length, 1, "one leave notice, not two");
});

// A4-4 (finding 4): a ban belongs to its group, not to the id forever.
test("A4-4 a ban dies with its group and does not mute a later one", (t) => {
  const { relay, set } = mk(t, [100, 200, 300, 400]);
  const a = reg(relay, "pi", 100, "aaaa1");
  const b = reg(relay, "pi", 200, "bbbb2");
  const c = reg(relay, "pi", 300, "cccc3");
  const d = reg(relay, "pi", 400, "dddd4");
  const g1 = relay.link(a.id, b.id);
  relay.link(b.id, c.id);
  relay.ban(g1.id, a.id);
  assert.deepEqual(relay.moderation().banned[g1.id], [a.id]);
  set.delete(200);
  set.delete(300);
  relay.sessions(); // B and C die, so the group goes away
  assert.equal(relay.group(g1.id), undefined);
  assert.equal(relay.moderation().banned[g1.id], undefined, "the group's ban goes with it");
  const g2 = relay.link(d.id, a.id);
  assert.notEqual(g2.id, g1.id);
  const r = relay.send(a.id, d.id, "hello again");
  assert.deepEqual(r.targets, [d.id]);
  assert.deepEqual(relay.pending(d.id).map((m) => m.text), ["hello again"]);
});

// A4-5 (finding 7): a deleted agent is not left in channel member lists.
test("A4-5 deleting an agent drops it from every channel", (t) => {
  const { relay } = mk(t, [100, 200, 300]);
  const a = reg(relay, "pi", 100, "aaaa1");
  const b = reg(relay, "pi", 200, "bbbb2");
  const c = reg(relay, "pi", 300, "cccc3");
  const g = relay.link(a.id, b.id);
  relay.link(b.id, c.id);
  relay.createChannel(a.id, "dev");
  relay.joinChannel(b.id, "dev");
  relay.deleteAgent(b.id, { kill: false });
  assert.deepEqual(relay.channel(g.id, "dev")!.members, [a.id]);
  assert.equal(relay.channels(g.id).find((ch) => ch.name === "dev")!.members.includes(b.id), false);
});

// A4-6 (finding 11): a dm id is a file name, so it cannot walk out of the group directory.
test("A4-6 history() rejects dm ids that are not relay ids", (t) => {
  const { stateDir, relay } = mk(t, [100, 200]);
  const a = reg(relay, "pi", 100, "aaaa1");
  const b = reg(relay, "pi", 200, "bbbb2");
  const g = relay.link(a.id, b.id);
  const secret = path.join(stateDir, "history", "g2aa1");
  fs.mkdirSync(secret, { recursive: true });
  const planted = JSON.stringify({
    v: 1, id: "x", short: "aaaa", from: { id: "secret", kind: "pi" }, to: "all", targets: [], hop: 1,
    ts: "2026-12-02T00:00:00.000Z", text: "SECRET-G2",
  });
  fs.writeFileSync(path.join(secret, "ch-all.jsonl"), `${planted}\n`);
  assert.throws(() => relay.history(g.id, { dm: ["def34", "q/../../g2aa1/ch-all"] }), /invalid dm id/);
  assert.throws(() => relay.historyFile(g.id, { dm: [a.id, "../../g2aa1/ch-all"] }), /invalid dm id/);
  // A real pair still reads, and "human" is a legal thread member.
  assert.deepEqual(relay.history(g.id, { dm: [b.id, a.id] }), []);
  assert.deepEqual(relay.history(g.id, { dm: [a.id, HUMAN_ID] }), []);
});

// A4-7 (planner): a person repeating themselves is not a retry loop.
test("A4-7 the user's repeated identical text is delivered every time", (t) => {
  const { stateDir, relay } = mk(t, [100, 200]);
  const a = reg(relay, "pi", 100, "aaaa1");
  reg(relay, "pi", 200, "bbbb2");
  const g = relay.link(a.id, "bbbb2");
  const first = relay.sendHuman(g.id, a.id, "ok");
  const second = relay.sendHuman(g.id, a.id, "ok");
  assert.deepEqual(first.targets, [a.id]);
  assert.deepEqual(second.targets, [a.id]);
  assert.equal(second.deduped, undefined);
  assert.deepEqual(relay.pending(a.id).map((m) => m.text), ["ok", "ok"]);
  assert.equal(lines(path.join(stateDir, "history", "dm", `dm-${a.id}-human.jsonl`)).length, 2);
});

// A4-8 (finding 5): the prune must not drop a line appended while it rewrites.
test("A4-8 pruneHistory keeps a line appended during the sweep", async (t) => {
  const { root, stateDir, relay } = mk(t, [100, 200]);
  const a = reg(relay, "pi", 100, "aaaa1");
  reg(relay, "pi", 200, "bbbb2");
  const g = relay.link(a.id, "bbbb2");
  const file = path.join(stateDir, "history", g.id, "ch-all.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fresh = JSON.stringify({
    v: 1, id: "f", short: "bbbb", from: { id: a.id, kind: "pi" }, to: "all", targets: [], hop: 1,
    ts: new Date().toISOString(), text: "fresh",
  });
  const old = JSON.stringify({ ...JSON.parse(fresh), id: "o", text: "old", ts: "2026-01-01T00:00:00.000Z" });
  const fd = fs.openSync(file, "w");
  for (let i = 0; i < 30000; i++) fs.writeSync(fd, `${fresh}\n`);
  fs.writeSync(fd, `${old}\n`);
  fs.closeSync(fd);

  // A second process appends through the relay (so it takes the same per-file lock) mid-sweep.
  const flag = path.join(root, "flag");
  const code = `
    const [corePath, flag, root, stateDir, gid] = process.argv.slice(-5);
    const { existsSync } = await import("node:fs");
    const { Relay } = await import(corePath);
    const r = new Relay({ root, stateDir, isAlive: () => true, ancestorsOf: (p) => [p] });
    const end = Date.now() + 8000;
    while (!existsSync(flag)) { if (Date.now() > end) process.exit(1); }
    r.appendEvent(gid, "all", { event: "join", id: "eeee5", kind: "pi", reason: "appended" });
    process.stdout.write("APPENDED\\n");
  `;
  const child = cp.spawn(
    process.execPath,
    ["--input-type=module", "-e", code, path.join(path.dirname(new URL(import.meta.url).pathname), "..", "core.ts"), flag, root, stateDir, g.id],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(() => child.kill("SIGKILL"));
  const appended = new Promise<void>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`child never appended: ${buf}`)), 20000);
    child.stdout!.on("data", (d: Buffer) => {
      buf += d.toString();
      if (buf.includes("APPENDED")) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  // Slow the sweep's read so the child's append lands inside it, as in the B3 probe.
  const realRead = fs.readFileSync;
  let patched = false;
  (fs as any).readFileSync = (p: any, ...rest: any[]) => {
    const out = (realRead as any)(p, ...rest);
    if (!patched && String(p) === file) {
      patched = true;
      fs.writeFileSync(flag, "1");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
    }
    return out;
  };
  let dropped = 0;
  try {
    dropped = relay.pruneHistory(86_400_000);
  } finally {
    (fs as any).readFileSync = realRead;
  }
  await appended;
  await new Promise((r) => child.on("exit", r));
  assert.equal(patched, true);
  assert.equal(dropped, 1, "the stale line is the only one dropped");
  const after = fs.readFileSync(file, "utf8");
  assert.equal(after.includes('"reason":"appended"'), true, "the concurrent append survives the sweep");
  assert.equal(after.includes('"text":"old"'), false);
});

// A4-9 (finding 6): the lock is not stolen from a live holder, and a late owner cannot free it.
test("A4-9 a slow holder keeps the lock and its write is not lost", { timeout: 30_000 }, async (t) => {
  const { root, stateDir, relay } = mk(t);
  const a = reg(relay, "pi", 100, "aaaa1");
  const b = reg(relay, "pi", 200, "bbbb2");
  const c = reg(relay, "pi", 300, "cccc3");
  const d = reg(relay, "pi", 400, "dddd4");
  const g = relay.link(a.id, b.id);
  const code = `
    const cfg = JSON.parse(process.argv.at(-1));
    const { Relay } = await import(cfg.corePath);
    const r = new Relay({ root: cfg.root, stateDir: cfg.stateDir, isAlive: () => true, ancestorsOf: (p) => [p] });
    r.lockGroups(() => {
      process.stdout.write("HELD\\n");
      const end = Date.now() + 3200;
      while (Date.now() < end) { /* hold past the old 2s give-up */ }
      r.saveGroup({ id: cfg.gid, members: cfg.members });
      process.stdout.write("WROTE\\n");
    });
  `;
  const child = cp.spawn(
    process.execPath,
    ["--input-type=module", "-e", code, JSON.stringify({
      corePath: path.join(path.dirname(new URL(import.meta.url).pathname), "..", "core.ts"),
      root, stateDir, gid: g.id, members: [a.id, b.id, c.id],
    })],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(() => child.kill("SIGKILL"));
  const waitFor = (word: string) =>
    new Promise<void>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error(`no ${word}: ${buf}`)), 20000);
      child.stdout!.on("data", (d: Buffer) => {
        buf += d.toString();
        if (buf.includes(word)) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
  await waitFor("HELD");
  const start = Date.now();
  (relay as any).lockGroups(() => (relay as any).saveGroup({ id: g.id, members: [a.id, b.id, d.id] }));
  const waited = Date.now() - start;
  await waitFor("WROTE");
  await new Promise((r) => child.on("exit", r));
  const members = relay.group(g.id)!.members;
  assert.ok(waited >= 3000, `the lock was taken from a live holder after ${waited}ms`);
  assert.deepEqual([...members].sort(), [a.id, b.id, d.id].sort(), "the later writer wins, nothing is lost");
});

// A4-10 (finding 9): a link that changes nothing must not start the web service again.
test("A4-10 the web service is started once, by the link that forms the group", (t) => {
  const saved = process.env.AGENT_RELAY_NO_WEB;
  delete process.env.AGENT_RELAY_NO_WEB;
  t.after(() => {
    process.env.AGENT_RELAY_NO_WEB = saved;
  });
  const { relay, web } = mk(t, [100, 200, 300]);
  const a = reg(relay, "pi", 100, "aaaa1");
  const b = reg(relay, "pi", 200, "bbbb2");
  const c = reg(relay, "pi", 300, "cccc3");
  const g = relay.link(a.id, b.id);
  assert.deepEqual(web, [g.id]);
  relay.link(a.id, b.id);
  relay.link(b.id, a.id);
  relay.link(b.id, c.id);
  assert.deepEqual(web, [g.id], "no-op links do not spawn again");
});

// A4-11 (finding 8): history() reads only the tail, not the whole file.
test("A4-11 history(limit) reads the tail instead of parsing the whole file", (t) => {
  const { stateDir, relay } = mk(t, [100, 200]);
  const a = reg(relay, "pi", 100, "aaaa1");
  reg(relay, "pi", 200, "bbbb2");
  const g = relay.link(a.id, "bbbb2");
  const file = path.join(stateDir, "history", g.id, "ch-all.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = (i: number) =>
    JSON.stringify({
      v: 1, id: `x${i}`, short: "aaaa", from: { id: a.id, kind: "pi" }, to: "all", targets: [], hop: 1,
      ts: new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + i * 1000).toISOString(), text: `line-${i}`,
    });
  const fd = fs.openSync(file, "w");
  for (let i = 0; i < 60000; i++) fs.writeSync(fd, `${line(i)}\n`);
  fs.closeSync(fd);

  // Count the bytes the read path pulls in: readSync for the tail reader, readFileSync so a
  // whole-file rewrite cannot pass by avoiding the first path.
  const size = fs.statSync(file).size;
  const realReadSync = fs.readSync;
  const realReadFile = fs.readFileSync;
  let bytes = 0;
  (fs as any).readSync = (fd: number, buf: any, off: number, len: number, pos: any) => {
    const n = (realReadSync as any)(fd, buf, off, len, pos);
    bytes += n;
    return n;
  };
  (fs as any).readFileSync = (p: any, ...rest: any[]) => {
    const out = (realReadFile as any)(p, ...rest);
    if (String(p) === file) bytes += Buffer.isBuffer(out) ? out.length : Buffer.byteLength(String(out));
    return out;
  };
  let texts: string[];
  try {
    texts = (relay.history(g.id, { channel: "all", limit: 5 }) as any[]).map((l) => l.text);
  } finally {
    (fs as any).readSync = realReadSync;
    (fs as any).readFileSync = realReadFile;
  }
  assert.deepEqual(texts, ["line-59995", "line-59996", "line-59997", "line-59998", "line-59999"]);
  assert.ok(bytes > 0, "the read spy must fire");
  // Five lines fit in one 64 KiB chunk; a full read of 60000 lines is orders of magnitude more.
  assert.ok(bytes < size / 4, `read ${bytes} of ${size} bytes`);
  // `before` still stops where asked, even when it lands in an earlier chunk.
  const cut = (relay.history(g.id, { channel: "all", limit: 3, before: line(59990).slice(0, 0) || undefined }) as any[]).length;
  assert.equal(cut, 3);
  const before = JSON.parse(line(59990)).ts;
  assert.deepEqual(
    (relay.history(g.id, { channel: "all", limit: 3, before }) as any[]).map((l) => l.text),
    ["line-59987", "line-59988", "line-59989"],
  );
});

// A4-12 (finding 10): a link/unlink loop cannot flood a peer's inbox with notices.
test("A4-12 a link/unlink loop leaves one unread notice per peer", (t) => {
  const { relay } = mk(t, [100, 200, 300]);
  const a = reg(relay, "pi", 100, "aaaa1");
  const b = reg(relay, "pi", 200, "bbbb2");
  const c = reg(relay, "pi", 300, "cccc3");
  relay.link(a.id, b.id);
  relay.link(b.id, c.id);
  for (let i = 0; i < 5; i++) {
    relay.unlink(a.id);
    relay.link(a.id, b.id);
  }
  const leaves = (id: string) => relay.pending(id).filter((m) => m.event?.event === "leave").length;
  assert.equal(leaves(b.id), 1);
  assert.equal(leaves(c.id), 1);
});

// A4-13 (A4b): a record written in another pid namespace cannot be judged from this one.
test("A4-13 a record from another pid namespace is kept, not reaped", (t) => {
  const { relay, set } = mk(t, [100]);
  const a = reg(relay, "pi", 100, "aaaa1");
  const file = path.join(relay.root, "sessions", `${a.id}.json`);
  const disk = JSON.parse(fs.readFileSync(file, "utf8"));
  // That namespace recorded a pid this one cannot see: the record must survive the read.
  fs.writeFileSync(file, JSON.stringify({ ...disk, start: "1", ns: "pid:[1]" }));
  set.delete(100);
  assert.ok(relay.get(a.id), "a foreign record is kept");
  assert.deepEqual(relay.sessions().map((s) => s.id), [a.id]);
  // The same record without that namespace is judged, and reaped, as before.
  fs.writeFileSync(file, JSON.stringify({ ...disk, start: "1" }));
  assert.equal(relay.get(a.id), undefined);
});

// A4-14 (A4b): a claim left behind by a forget() that died is swept, a fresh one is not.
test("A4-14 stale session claims are swept after a minute", (t) => {
  const { relay } = mk(t, [100]);
  const dir = path.join(relay.root, "sessions");
  const stale = path.join(dir, "aaaa1.json.claim");
  const fresh = path.join(dir, "bbbb2.json.claim");
  fs.writeFileSync(stale, "{}");
  fs.writeFileSync(fresh, "{}");
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(stale, old, old);
  relay.sessions();
  assert.equal(fs.existsSync(stale), false, "the abandoned claim is gone");
  assert.equal(fs.existsSync(fresh), true, "a claim in flight is left alone");
});
