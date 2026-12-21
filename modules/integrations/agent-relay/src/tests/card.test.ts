
import { test } from "node:test";
import type { IncomingHttpHeaders } from "node:http";
import assert from "node:assert/strict";
import { HUMAN_ID, Relay, type SessionRecord } from "../core.ts";
import { buildCard, tmuxSocketOf, gitBranch, limitsFor } from "../card.ts";
import { WebServer, type WebOptions } from "../web-server.ts";
import { saveTool, toolPath, writeLive, type LiveRecord } from "../live.ts";
import { tmpRelay, tmpRoot } from "./helpers.ts";

const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const net = process.getBuiltinModule("node:net") as typeof import("node:net");
const http = process.getBuiltinModule("node:http") as typeof import("node:http");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");

const FIXTURE = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "fixtures", "alimit-status.json"), "utf8"));

function script(dir: string, name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as import("node:net").AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

interface Reply { status: number; headers: IncomingHttpHeaders; body: string }

function request(port: number, o: { method?: string; path?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method: o.method ?? "GET", path: o.path ?? "/", headers: o.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function start(relay: Relay, extra: Partial<WebOptions> = {}) {
  const port = extra.port ?? (await freePort());
  const opts: WebOptions = { host: "127.0.0.1", allowHosts: [], graceMs: 60_000, idleMs: 50, exitWhenIdle: false, ...extra, port };
  const server = new WebServer(opts, relay);
  await server.listen();
  return { server, port, close: () => server.close() };
}

function withEnv(vars: Record<string, string | undefined>): () => void {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

test("gitBranch reads HEAD for a branch, a worktree, a detached HEAD and plain or missing folders", () => {
  const plain = tmpRoot("card-plain-");
  assert.equal(gitBranch(plain), null);
  assert.equal(gitBranch(path.join(plain, "missing")), null);
  const repo = tmpRoot("card-repo-");
  fs.mkdirSync(path.join(repo, ".git"));
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/feature/card\n");
  assert.equal(gitBranch(repo), "feature/card");
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
  assert.equal(gitBranch(repo), "01234567");
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "garbage\n");
  assert.equal(gitBranch(repo), null);
  const real = tmpRoot("card-gitdir-");
  fs.writeFileSync(path.join(real, "HEAD"), "ref: refs/heads/wt-branch\n");
  const wt = tmpRoot("card-wt-");
  fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${path.relative(wt, real)}\n`);
  assert.equal(gitBranch(wt), "wt-branch");
  fs.writeFileSync(path.join(wt, ".git"), "gitdir: /nonexistent/card-gitdir\n");
  assert.equal(gitBranch(wt), null);
});

test("gitBranch walks up from a subfolder of a repo and a worktree", () => {
  const repo = tmpRoot("card-repo-sub-");
  fs.mkdirSync(path.join(repo, ".git"));
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/sub-branch\n");
  const repoSub = path.join(repo, "a", "b");
  fs.mkdirSync(repoSub, { recursive: true });
  assert.equal(gitBranch(repoSub), "sub-branch");

  const real = tmpRoot("card-gitdir-sub-");
  fs.writeFileSync(path.join(real, "HEAD"), "ref: refs/heads/wt-sub-branch\n");
  const wt = tmpRoot("card-wt-sub-");
  fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${path.relative(wt, real)}\n`);
  const wtSub = path.join(wt, "a", "b");
  fs.mkdirSync(wtSub, { recursive: true });
  assert.equal(gitBranch(wtSub), "wt-sub-branch");
});

test("limitsFor filters by provider and full account tag from the real shape", () => {
  const rec = (kind: SessionRecord["kind"], accounts?: Record<string, string>): SessionRecord => ({
    id: "aaaa1",
    kind,
    pid: 1,
    cwd: "/x",
    started: "2026-12-21T10:00:00.000Z",
    ...(accounts ? { agent: { accounts } } : {}),
  });
  const live = (provider: string): LiveRecord => ({ provider, ts: 1 });

  const claude = limitsFor(rec("claude"), undefined, FIXTURE)!;
  assert.equal(claude.provider, "claude");
  assert.equal(claude.account, "default");
  assert.deepEqual(claude.windows.map((w) => w.label), ["weekly"]);
  assert.equal(claude.windows[0].util, 76);
  assert.equal(claude.windows[0].resetsAt, 1797973200000);
  assert.equal(claude.windows[0].exhaustsAt, null);
  assert.equal(claude.windows[0].stale, false);

  const agy = limitsFor(rec("agy"), undefined, FIXTURE)!;
  assert.equal(agy.provider, "antigravity");
  assert.equal(agy.account, "default");
  assert.deepEqual(agy.windows.map((w) => w.label), ["Antigravity · Gemini · 5-hour", "Antigravity · Gemini · weekly"]);
  assert.equal(agy.windows[0].exhaustsAt, 1797888830470);
  assert.equal(agy.windows[0].stale, false);

  const work = limitsFor(rec("agy", { antigravity: "work" }), undefined, FIXTURE)!;
  assert.equal(work.account, "work");
  assert.equal(work.windows.length, 2);
  assert.ok(work.windows.every((w) => w.label.endsWith("· work")));
  assert.equal(work.windows[0].util, 97.3227733746171);
  assert.equal(work.windows[0].stale, true);
  assert.equal(work.windows[0].exhaustsAt, 1797880063010);

  const pi = limitsFor(rec("pi"), live("anthropic"), FIXTURE)!;
  assert.equal(pi.provider, "claude");
  assert.equal(pi.windows.length, 1);
  assert.equal(limitsFor(rec("pi"), live("ollama"), FIXTURE), null);
  assert.equal(limitsFor(rec("pi"), live("unknown-provider"), FIXTURE), null);

  assert.equal(limitsFor(rec("opencode"), live("opencode-go"), FIXTURE), null);
  const oc = limitsFor(rec("opencode", { "opencode-go": "opencode.work" }), live("opencode-go"), {
    windows: [
      {
        window: "opencode-go@opencode.work/monthly",
        label: "OpenCode Go · monthly · opencode.work",
        util: 42.5,
        reset_ts: 123,
        exhaust_ts: 99,
        will_exhaust_before_reset: true,
        stale: false,
      },
    ],
  })!;
  assert.equal(oc.provider, "opencode-go");
  assert.equal(oc.account, "work");
  assert.deepEqual(oc.windows, [{ label: "OpenCode Go · monthly · opencode.work", util: 42.5, resetsAt: 123, exhaustsAt: 99, stale: false }]);

  for (const bad of ["oops", null, 42, [], {}, { windows: "x" }, { windows: [{ window: "seven_day", util: "high" }] }]) {
    assert.equal(limitsFor(rec("claude"), undefined, bad), null);
  }
  assert.equal(limitsFor(rec("claude", { claude: "nobody" }), undefined, FIXTURE), null);
});

test("buildCard joins live fields, tool, waiting, parent, limits and attach", () => {
  const titleDir = tmpRoot("card-tools-");
  const root = tmpRoot("card-relay-");
  const restoreEnv = withEnv({ AGENT_TITLE_STATE_DIR: titleDir });
  try {
    const stateDir = path.join(root, "state");
    const selfPid = process.pid;
    const alive = new Set([selfPid, 200, 300]);
    const relay = new Relay({
      root,
      stateDir,
      isAlive: (p) => alive.has(p),
      now: () => new Date("2026-12-21T10:00:00Z"),
      ancestorsOf: (p) => (p === selfPid ? [p, 200] : [p]),
    });
    const parent = relay.register({ kind: "claude", pid: 200, cwd: "/parent", id: "bbbb2", name: "Planner" });
    const other = relay.register({ kind: "pi", pid: 300, cwd: "/other", id: "cccc3", name: "Helper" });
    const work = tmpRoot("card-work-");
    fs.mkdirSync(path.join(work, ".git"));
    fs.writeFileSync(path.join(work, ".git", "HEAD"), "ref: refs/heads/feature/card\n");
    const a = relay.register({
      kind: "claude",
      pid: selfPid,
      cwd: work,
      id: "aaaa1",
      name: "Core",
      session: "sess1",
      agent: { accounts: { claude: "default" } },
    });
    relay.setAbout(a.id, "building   the card\nnow");
    relay.setBusy(a.id, true);
    const g = relay.createGroup(HUMAN_ID, "team");
    relay.addToGroup(g.id, a.id);
    relay.addToGroup(g.id, parent.id);
    relay.addToGroup(g.id, other.id);
    relay.send(parent.id, a.id, "please answer", 10, { expectsReply: true });
    const asked = relay.pending(a.id).find((m) => m.text === "please answer")!;
    relay.delivered(asked);
    relay.send(parent.id, a.id, "news", 10);
    relay.leaveGroup(other.id, g.id);
    assert.ok(relay.pending(a.id).some((m) => m.event?.event === "leave"));
    writeLive(root, a.id, { model: "claude-opus-4", provider: "claude", contextPct: 61.6, effort: "xhigh" });
    const toolFile = toolPath("sess1", { AGENT_TITLE_STATE_DIR: titleDir })!;
    fs.mkdirSync(path.dirname(toolFile), { recursive: true });
    fs.writeFileSync(toolFile, JSON.stringify({ tool: "Bash", start_ts: 1700000000.25, id: "c1", detail: "run   tests\nwith\nsecret", pid: selfPid, extra: "dropme" }));

    const card = buildCard(relay, a.id, { limits: FIXTURE, panes: [{ pid: 200, session: "other" }, { pid: selfPid, session: `ar-${a.id}` }] })!;
    assert.equal(card.id, a.id);
    assert.equal(card.kind, "claude");
    assert.equal(card.name, "Core");
    assert.equal(card.about, "building the card now");
    assert.equal(card.status, "working");
    assert.equal(card.started, relay.get(a.id)!.started);
    assert.equal(card.cwd, work);
    assert.equal(card.branch, "feature/card");
    assert.deepEqual(card.groups, [{ id: g.id, name: "team" }]);
    assert.deepEqual(card.parent, { id: "bbbb2", kind: "claude", name: "Planner", known: true });
    assert.deepEqual(card.tool, { name: "Bash", detail: "run tests with secret", startedAt: 1700000000250 });
    assert.deepEqual(Object.keys(card.tool!).sort(), ["detail", "name", "startedAt"]);
    assert.deepEqual(card.waiting, { unread: 1, owed: 1 });
    assert.equal(card.model, "claude-opus-4");
    assert.equal(card.contextPct, 62);
    assert.equal(card.effort, "xhigh");
    assert.equal(card.limits?.provider, "claude");
    assert.equal(card.limits?.account, "default");
    assert.deepEqual(card.limits?.windows.map((w) => w.label), ["weekly"]);
    assert.equal(card.attach, `tmux -L agent-relay attach -t ar-${a.id}`);
    assert.equal(card.gone, null);
  } finally {
    restoreEnv();
    fs.rmSync(`${root}-live`, { recursive: true, force: true });
  }
});

test("buildCard drops unknown tool fields, caps detail, and ignores tools when idle", () => {
  const titleDir = tmpRoot("card-tools-");
  const restoreEnv = withEnv({ AGENT_TITLE_STATE_DIR: titleDir });
  try {
    const pid = process.pid;
    const { relay } = tmpRelay(new Set([pid]));
    const r = relay.register({ kind: "claude", pid, cwd: "/x", session: "s1" });
    const file = toolPath("s1", { AGENT_TITLE_STATE_DIR: titleDir })!;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ tool: "Read", start_ts: 1700000000, detail: "x".repeat(100), pid, secret: "nope" }));
    let card = buildCard(relay, r.id, { limits: null, panes: [] })!;
    assert.equal(card.status, "unknown");
    assert.deepEqual(card.tool, { name: "Read", detail: "x".repeat(80), startedAt: 1700000000000 });
    assert.deepEqual(Object.keys(card.tool!).sort(), ["detail", "name", "startedAt"]);

    fs.writeFileSync(file, JSON.stringify({ tool: "Read", start_ts: 1700000000, detail: { secret: "x" }, pid }));
    card = buildCard(relay, r.id, { limits: null, panes: [] })!;
    assert.equal(card.tool?.name, "Read");
    assert.equal(card.tool?.detail, null);

    relay.setBusy(r.id, false);
    card = buildCard(relay, r.id, { limits: null, panes: [] })!;
    assert.equal(card.status, "idle");
    assert.equal(card.tool, null);

    relay.setBusy(r.id, true);
    relay.pause(r.id);
    assert.equal(buildCard(relay, r.id, { limits: null, panes: [] })!.status, "paused");
  } finally {
    restoreEnv();
  }
});

test("a gone agent gets a skeletal card and a parent in goneList stays known", () => {
  const { relay, alive } = tmpRelay(new Set([100, 200]), () => new Date("2026-12-21T10:00:00Z"));
  const parent = relay.register({ kind: "claude", pid: 200, cwd: "/p", id: "bbbb2", name: "Planner" });
  const a = relay.register({ kind: "pi", pid: 100, cwd: "/x", id: "aaaa1", name: "Core" });
  relay.link(parent.id, a.id);
  relay.setAbout(a.id, "was working");
  alive.delete(100);
  relay.sessions();
  const card = buildCard(relay, a.id, { limits: FIXTURE, panes: [{ pid: 100, session: "ar-aaaa1" }] })!;
  assert.deepEqual(card, {
    id: a.id,
    kind: "pi",
    name: "Core",
    about: null,
    status: "gone",
    started: null,
    cwd: null,
    branch: null,
    groups: [],
    parent: null,
    tool: null,
    waiting: { unread: 0, owed: 0 },
    model: null,
    effort: null,
    contextPct: null,
    limits: null,
    attach: null,
    gone: { reason: "exited", at: "2026-12-21T10:00:00.000Z" },
  });
  assert.equal(buildCard(relay, "fffff", { limits: null, panes: [] }), undefined);
  assert.equal(buildCard(relay, "../../etc/x", { limits: null, panes: [] }), undefined);
  assert.deepEqual(buildCard(relay, parent.id, { limits: null, panes: [] })!.parent, null);
});

test("card route: gone, unknown and invalid ids, and foreign Host", async () => {
  const { relay, alive } = tmpRelay(new Set([100, 200]), () => new Date("2026-12-21T10:00:00Z"));
  const a = relay.register({ kind: "pi", pid: 100, cwd: "/x", id: "aaaa1", name: "Core" });
  const b = relay.register({ kind: "claude", pid: 200, cwd: "/y", id: "bbbb2", name: "Other" });
  relay.link(a.id, b.id);
  alive.delete(100);
  relay.sessions();
  const run = await start(relay);
  try {
    const foreign = await request(run.port, { path: `/api/agents/${a.id}/card`, headers: { host: "evil.example" } });
    assert.equal(foreign.status, 403);
    const gone = await request(run.port, { path: `/api/agents/${a.id}/card` });
    assert.equal(gone.status, 200, gone.body);
    const body = JSON.parse(gone.body);
    assert.equal(body.status, "gone");
    assert.deepEqual(body.gone, { reason: "exited", at: "2026-12-21T10:00:00.000Z" });
    assert.equal(body.about, null);
    assert.equal(body.tool, null);
    assert.equal(body.limits, null);
    assert.equal(body.attach, null);
    assert.equal((await request(run.port, { path: "/api/agents/fffff/card" })).status, 404);
    for (const p of ["/api/agents/..%2f..%2fetc/card", "/api/agents/abcdef/card", "/api/agents/ZZZZZ/card"]) {
      assert.equal((await request(run.port, { path: p })).status, 400, p);
    }
  } finally {
    await run.close();
  }
});

test("card route serves a live card, warms alimit asynchronously, and groups carry about and busy", async () => {
  const bins = tmpRoot("card-bins-");
  const titleDir = tmpRoot("card-tools-");
  const tmux = script(bins, "tmux", `printf '%s\\n' '${process.pid} ar-aaaa1'`);
  const alimit = script(bins, "alimit", `cat '${path.join(import.meta.dirname, "fixtures", "alimit-status.json")}'`);
  const restoreEnv = withEnv({ AGENT_RELAY_ALIMIT: alimit, AGENT_RELAY_TMUX: tmux, AGENT_TITLE_STATE_DIR: titleDir });
  const { relay, root, alive } = tmpRelay(new Set([process.pid, 200]));
  const a = relay.register({ kind: "claude", pid: process.pid, cwd: "/work", id: "aaaa1", name: "Core", session: "sess1", agent: { accounts: { claude: "default" } } });
  const goneAgent = relay.register({ kind: "pi", pid: 200, cwd: "/y", id: "bbbb2", name: "Old", session: "old-sess" });
  relay.setAbout(a.id, "building the card");
  relay.setBusy(a.id, true);
  const g = relay.createGroup(HUMAN_ID, "team");
  relay.addToGroup(g.id, a.id);
  relay.addToGroup(g.id, goneAgent.id);
  relay.setAbout(goneAgent.id, "about to leave");
  writeLive(root, a.id, { model: "claude-opus-4", provider: "claude", contextPct: 61.6 });
  saveTool("sess1", { tool: "Bash", start_ts: 1700000000, detail: "run tests", pid: process.pid }, { AGENT_TITLE_STATE_DIR: titleDir });
  alive.delete(200);
  relay.sessions();
  const run = await start(relay);
  try {
    const first = await request(run.port, { path: `/api/agents/${a.id}/card` });
    assert.equal(first.status, 200, first.body);
    const one = JSON.parse(first.body);
    assert.equal(one.id, a.id);
    assert.equal(one.name, "Core");
    assert.equal(one.about, "building the card");
    assert.equal(one.status, "working");
    assert.deepEqual(one.groups, [{ id: g.id, name: "team" }]);
    assert.equal(one.limits, null);
    assert.equal(one.model, "claude-opus-4");
    assert.equal(one.contextPct, 62);
    assert.equal(one.attach, "tmux -L agent-relay attach -t ar-aaaa1");
    assert.deepEqual(one.tool, { name: "Bash", detail: "run tests", startedAt: 1700000000000 });

    let warm = one;
    for (let i = 0; i < 60 && !warm.limits; i++) {
      await new Promise((r) => setTimeout(r, 25));
      warm = JSON.parse((await request(run.port, { path: `/api/agents/${a.id}/card` })).body);
    }
    assert.equal(warm.limits?.provider, "claude");
    assert.equal(warm.limits?.account, "default");
    assert.deepEqual(warm.limits?.windows.map((w: { label: string }) => w.label), ["weekly"]);

    const groups = JSON.parse((await request(run.port, { path: "/api/groups" })).body);
    const team = groups.groups.find((x: { id: string }) => x.id === g.id);
    const liveMember = team.members.find((m: { id: string }) => m.id === a.id);
    assert.equal(liveMember.about, "building the card");
    assert.equal(liveMember.busy, true);
    const deadMember = team.members.find((m: { id: string }) => m.id === goneAgent.id);
    assert.equal(deadMember.alive, false);
    assert.equal(deadMember.about, null);
    assert.equal(deadMember.busy, null);
    const goneRes = await request(run.port, { path: `/api/agents/${goneAgent.id}/card` });
    assert.equal(goneRes.status, 200, goneRes.body);
    assert.equal(JSON.parse(goneRes.body).status, "gone");
  } finally {
    await run.close();
    restoreEnv();
    fs.rmSync(`${root}-live`, { recursive: true, force: true });
  }
});

test("a sleeping alimit never delays the card route past 500 ms", async () => {
  const bins = tmpRoot("card-bins-");
  const tmux = script(bins, "tmux", "exit 0");
  const alimit = script(bins, "alimit", "sleep 1\necho '{}'");
  const restoreEnv = withEnv({ AGENT_RELAY_ALIMIT: alimit, AGENT_RELAY_TMUX: tmux });
  const { relay } = tmpRelay();
  const a = relay.register({ kind: "claude", pid: 100, cwd: "/x", id: "aaaa1" });
  const run = await start(relay);
  try {
    const t0 = Date.now();
    const r = await request(run.port, { path: `/api/agents/${a.id}/card` });
    const elapsed = Date.now() - t0;
    assert.equal(r.status, 200, r.body);
    assert.equal(JSON.parse(r.body).limits, null);
    assert.ok(elapsed < 500, `route took ${elapsed} ms`);
  } finally {
    await run.close();
    restoreEnv();
  }
});

test("attach follows the tmux server the agent runs in", () => {
  const { spawnSync, spawn } = process.getBuiltinModule("node:child_process") as typeof import("node:child_process");
  const uid = process.getuid?.() ?? 0;
  const sleeper = (tmux: string) =>
    spawn("sleep", ["30"], { env: { PATH: process.env.PATH, TMUX: `${tmux},5987,12` }, stdio: "ignore" });
  const named = sleeper(`/tmp/tmux-${uid}/zed-agent-bridge`);
  const custom = sleeper("/run/my sock");
  const plain = spawn("sleep", ["30"], { env: { PATH: process.env.PATH }, stdio: "ignore" });
  try {
    spawnSync("sleep", ["0.2"]);
    assert.equal(tmuxSocketOf(named.pid!, {}), "-L zed-agent-bridge");
    assert.equal(tmuxSocketOf(custom.pid!, {}), "-S '/run/my sock'");
    assert.equal(tmuxSocketOf(plain.pid!, {}), undefined);
    assert.equal(tmuxSocketOf(999_999_999, {}), undefined);
  } finally {
    for (const p of [named, custom, plain]) p.kill();
  }

  const { relay } = tmpRelay(new Set([process.pid]));
  const a = relay.register({ kind: "pi", pid: process.pid, cwd: "/x", id: "aaaa1" });
  const panes = [{ pid: process.pid, session: "zab-1 x", socket: "-L zed-agent-bridge" }];
  assert.equal(buildCard(relay, a.id, { limits: null, panes })!.attach, "tmux -L zed-agent-bridge attach -t 'zab-1 x'");
});
