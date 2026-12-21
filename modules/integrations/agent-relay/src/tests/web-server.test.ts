
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { HUMAN_ID, Relay, RelayError } from "../core.ts";
import { WebServer, main, parseOptions, loopbackHost, type WebOptions } from "../web-server.ts";
import { tmpRelay, tmpRoot } from "./helpers.ts";

const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const os = process.getBuiltinModule("node:os") as typeof import("node:os");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");
const net = process.getBuiltinModule("node:net") as typeof import("node:net");
const http = process.getBuiltinModule("node:http") as typeof import("node:http");
const crypto = process.getBuiltinModule("node:crypto") as typeof import("node:crypto");

const ENTRY = path.join(import.meta.dirname, "..", "web-server.ts");
const INLINE = "window.__theme = 'dark';";
const HTML = `<!doctype html><html><head><style>body{color:#eee}</style></head>` +
  `<body><div id="app"></div><script>${INLINE}</script></body></html>`;

function tmpDir(prefix: string): string {
  return tmpRoot(prefix);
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

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(port: number, o: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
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
    req.end(o.body);
  });
}

interface Running {
  server: WebServer;
  port: number;
  close: () => Promise<void>;
}

async function start(relay: Relay, extra: Partial<WebOptions> = {}): Promise<Running> {
  const port = extra.port ?? (await freePort());
  const opts: WebOptions = {
    port,
    host: "127.0.0.1",
    allowHosts: [],
    graceMs: 60_000,
    idleMs: 50,
    exitWhenIdle: false,
    ...extra,
    port,
  };
  const server = new WebServer(opts, relay);
  await server.listen();
  return { server, port, close: () => server.close() };
}

function makeDist(): { root: string; outside: string } {
  const root = tmpDir("relay-web-dist-");
  fs.writeFileSync(path.join(root, "index.html"), HTML);
  fs.writeFileSync(path.join(root, "app.js"), "console.log(1);\n");
  const outside = tmpDir("relay-web-outside-");
  fs.writeFileSync(path.join(outside, "secret.txt"), "SECRET\n");
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
  return { root, outside };
}

// ---- options and the CLI guard ----

test("parseOptions defaults to loopback and a bounded idle timer", () => {
  const o = parseOptions([], {});
  assert.equal(o.host, "127.0.0.1");
  assert.equal(o.port, 7810);
  assert.deepEqual(o.allowHosts, []);
  assert.equal(o.idleMs, 5000);
  assert.equal(o.exitWhenIdle, true);
  assert.equal(o.graceMs, 60_000);
  assert.ok(loopbackHost(o.host));
});

test("parseOptions reads --host, --allow-host and clamps junk", () => {
  assert.deepEqual(parseOptions(["--allow-host", "a.test, b.test"], {}).allowHosts, ["a.test", "b.test"]);
  assert.deepEqual(parseOptions(["--allow-host=a.test"], {}).allowHosts, ["a.test"]);
  assert.equal(parseOptions(["--host=0.0.0.0"], {}).host, "0.0.0.0");
  // Below 50ms a busy check loop is a spin, so a silly value falls back to the default.
  assert.equal(parseOptions(["--idle-ms=10"], {}).idleMs, 5000);
  assert.equal(parseOptions(["--idle-ms=50"], {}).idleMs, 50);
  assert.equal(parseOptions(["--port=99999"], {}).port, 7810);
  assert.equal(parseOptions(["--no-exit"], {}).exitWhenIdle, false);
});

test("main refuses a non-loopback bind without --allow-host", async () => {
  assert.equal(await main(["--host", "0.0.0.0", "--port", String(await freePort())]), 2);
  // A loopback bind needs no allow-list, so it is allowed to start.
  const relay = tmpRelay();
  const port = await freePort();
  const server = new WebServer({ ...parseOptions(["--port", String(port)], {}), exitWhenIdle: false }, relay.relay);
  await server.listen();
  await server.close();
});

test("host guard answers only our own names", async () => {
  const { relay } = tmpRelay();
  const run = await start(relay, { allowHosts: ["chat.example"] });
  try {
    const evil = await request(run.port, { path: "/api/health", headers: { host: "evil.example" } });
    assert.equal(evil.status, 403);
    assert.match(evil.body, /is not allowed/);
    const loop = await request(run.port, { path: "/api/health", headers: { host: `localhost:${run.port}` } });
    assert.equal(loop.status, 200);
    assert.equal(JSON.parse(loop.body).ok, true);
    const named = await request(run.port, { path: "/api/health", headers: { host: `chat.example:${run.port}` } });
    assert.equal(named.status, 200);
  } finally {
    await run.close();
  }
});

test("origin guard compares scheme, host and port", async () => {
  const { relay } = tmpRelay();
  const run = await start(relay);
  try {
    const post = (origin?: string) =>
      request(run.port, { method: "POST", path: "/api/nope", headers: { ...(origin ? { origin } : {}), "content-type": "application/json" }, body: "{}" });
    const otherPort = await freePort();
    assert.equal((await post(`http://127.0.0.1:${otherPort}`)).status, 403);
    assert.equal((await post(`https://127.0.0.1:${run.port}`)).status, 403);
    assert.equal((await post(`http://127.0.0.1:${run.port}`)).status, 404);
    assert.equal((await post(`http://localhost:${run.port}`)).status, 404);
    assert.equal((await post("null")).status, 403);
  } finally {
    await run.close();
  }
});

test("a write without JSON and without an origin is 415", async () => {
  const { relay } = tmpRelay();
  const run = await start(relay);
  try {
    const r = await request(run.port, { method: "POST", path: "/api/send", headers: { "content-type": "text/plain" }, body: "x" });
    assert.equal(r.status, 415);
    assert.match(r.body, /content-type: application\/json/);
  } finally {
    await run.close();
  }
});

// ---- history ----

test("dm history needs two real ids", async () => {
  const { relay } = tmpRelay();
  const run = await start(relay);
  try {
    const one = await request(run.port, { path: "/api/history?group=g123456&dm=abcde" });
    assert.equal(one.status, 400);
    assert.match(one.body, /two or more ids/);
    const bad = await request(run.port, { path: "/api/history?group=g123456&dm=abcde,ZZZZZ" });
    assert.equal(bad.status, 400);
    assert.match(bad.body, /invalid dm id/);
    const noGroup = await request(run.port, { path: "/api/history" });
    assert.equal(noGroup.status, 400);
    const ok = await request(run.port, { path: "/api/history?group=g123456&dm=abcde,f0123" });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body).items, []);
  } finally {
    await run.close();
  }
});

test("history is 501 with pending when core has no history()", async () => {
  const root = tmpDir("relay-web-stub-");
  fs.mkdirSync(path.join(root, "state"), { recursive: true });
  const stub = {
    root,
    stateDir: path.join(root, "state"),
    sessions: () => [],
    groups: () => [],
    moderation: () => ({ paused: [], banned: {} }),
    goneList: () => [],
    isBanned: () => false,
  } as unknown as Relay;
  const run = await start(stub);
  try {
    const r = await request(run.port, { path: "/api/history?group=g123456" });
    assert.equal(r.status, 501);
    const body = JSON.parse(r.body);
    assert.equal(body.pending, true);
    assert.match(body.error, /history\(\) is pending/);
  } finally {
    await run.close();
  }
});

// ---- static files ----

test("static serves html with nosniff, no-referrer and a script hash CSP", async () => {
  const { relay } = tmpRelay();
  const dist = makeDist();
  const run = await start(relay, { dist: dist.root });
  try {
    const html = await request(run.port, { path: "/" });
    assert.equal(html.status, 200);
    assert.match(String(html.headers["content-type"]), /text\/html/);
    assert.equal(html.headers["x-content-type-options"], "nosniff");
    assert.equal(html.headers["referrer-policy"], "no-referrer");
    assert.equal(html.headers["cache-control"], "no-store");
    const hash = crypto.createHash("sha256").update(INLINE).digest("base64");
    const csp = String(html.headers["content-security-policy"]);
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.ok(csp.includes(`'sha256-${hash}'`), csp);
    assert.equal(html.body, HTML);

    const js = await request(run.port, { path: "/app.js" });
    assert.equal(js.status, 200);
    assert.match(String(js.headers["content-type"]), /text\/javascript/);
    assert.equal(js.headers["content-security-policy"], undefined);
    assert.equal(js.headers["x-content-type-options"], "nosniff");
    assert.match(String(js.headers["cache-control"]), /max-age=3600/);

    const missing = await request(run.port, { path: "/no-such-page" });
    assert.equal(missing.status, 200);
    assert.equal(missing.body, HTML);
  } finally {
    await run.close();
    fs.rmSync(dist.root, { recursive: true, force: true });
    fs.rmSync(dist.outside, { recursive: true, force: true });
  }
});

test("static never serves outside the dist root, even through a symlink", async () => {
  const { relay } = tmpRelay();
  const dist = makeDist();
  const run = await start(relay, { dist: dist.root });
  try {
    for (const p of ["/%2e%2e/secret.txt", "/..%2fsecret.txt", "/%2e%2e%2fsecret.txt", "/link.txt"]) {
      const r = await request(run.port, { path: p });
      assert.equal(r.status, 200, p);
      assert.ok(!r.body.includes("SECRET"), `${p} leaked ${r.body.slice(0, 40)}`);
      assert.equal(r.body, HTML, p);
    }
  } finally {
    await run.close();
    fs.rmSync(dist.root, { recursive: true, force: true });
    fs.rmSync(dist.outside, { recursive: true, force: true });
  }
});

// ---- live state ----

test("groups carry threads and a delete reports why it did not kill", async () => {
  const alive = new Set([process.pid]);
  const { relay } = tmpRelay(alive);
  const a = relay.register({ kind: "pi", pid: process.pid, cwd: "/x" });
  const b = relay.register({ kind: "claude", pid: process.pid, cwd: "/y" });
  const g = relay.link(a.id, b.id);
  // A third member keeps the send a DM: with two agents it would go to #all.
  relay.link(a.id, relay.register({ kind: "agy", pid: process.pid, cwd: "/z" }).id);
  relay.send(a.id, b.id, "hello");
  const run = await start(relay);
  try {
    const groups = JSON.parse((await request(run.port, { path: "/api/groups" })).body);
    const mine = groups.groups.find((x: { id: string }) => x.id === g.id);
    assert.ok(mine, JSON.stringify(groups.groups));
    assert.equal(mine.threads.length, 1);
    assert.deepEqual([...mine.threads[0].participants].sort(), [a.id, b.id].sort());
    assert.equal(mine.threads[0].human, false);

    // The same group through the human sender: the dm thread now carries the user.
    const sent = await request(run.port, {
      method: "POST",
      path: "/api/send",
      headers: { "content-type": "application/json", origin: `http://127.0.0.1:${run.port}` },
      body: JSON.stringify({ group: g.id, to: b.id, text: "hi from the ui" }),
    });
    assert.equal(sent.status, 200, sent.body);
    assert.equal(JSON.parse(sent.body).ok, true);
    const again = JSON.parse((await request(run.port, { path: "/api/groups" })).body);
    const thread = again.groups.find((x: { id: string }) => x.id === g.id).threads.find((t: { human: boolean }) => t.human);
    assert.ok(thread, JSON.stringify(again.groups));

    const missed = await request(run.port, {
      method: "DELETE",
      path: `/api/agents/${b.id}?kill=0`,
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(missed.status, 200, missed.body);
    assert.deepEqual(JSON.parse(missed.body), { ok: true, killed: false });
  } finally {
    await run.close();
  }
});

test("a group lists only the dm threads one of its own agents is in", async () => {
  const alive = new Set([process.pid]);
  const { relay } = tmpRelay(alive);
  const a = relay.register({ kind: "pi", pid: process.pid, cwd: "/x" });
  const b = relay.register({ kind: "claude", pid: process.pid, cwd: "/y" });
  const withThem = relay.link(a.id, b.id);
  // A third member keeps the send a DM: with two agents it would go to #all.
  relay.link(a.id, relay.register({ kind: "agy", pid: process.pid, cwd: "/z" }).id);
  relay.send(a.id, b.id, "hello");
  // The human's empty group: no members, so the global dm thread must not leak into it.
  const empty = relay.createGroup(HUMAN_ID, "review-squad");
  assert.deepEqual(empty.members, []);
  const run = await start(relay);
  try {
    const body = JSON.parse((await request(run.port, { path: "/api/groups" })).body);
    const none = body.groups.find((g: { id: string }) => g.id === empty.id);
    assert.ok(none, JSON.stringify(body.groups));
    assert.deepEqual(none.threads, []);
    const mine = body.groups.find((g: { id: string }) => g.id === withThem.id);
    assert.equal(mine.threads.length, 1);
    assert.deepEqual([...mine.threads[0].participants].sort(), [a.id, b.id].sort());
  } finally {
    await run.close();
  }
});

test("deleteAgent returns killed and a reason for an unverified process", async () => {
  const { relay } = tmpRelay(new Set());
  const s = relay.register({ kind: "pi", pid: 424242, cwd: "/x" });
  const run = await start(relay);
  try {
    const r = await request(run.port, {
      method: "DELETE",
      path: `/api/agents/${s.id}`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kill: true }),
    });
    assert.equal(r.status, 200, r.body);
    const body = JSON.parse(r.body);
    assert.equal(body.ok, true);
    assert.equal(body.killed, false);
    assert.match(String(body.reason), /already gone/);
  } finally {
    await run.close();
  }
});

test("events stream starts with hello and drops when the client leaves", async () => {
  const { relay } = tmpRelay();
  const run = await start(relay);
  try {
    const first = await new Promise<string>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: run.port, path: "/api/events" }, (res) => {
        assert.equal(res.statusCode, 200);
        assert.match(String(res.headers["content-type"]), /text\/event-stream/);
        res.once("data", (c: Buffer) => {
          resolve(c.toString("utf8"));
          req.destroy();
        });
      });
      req.on("error", () => {});
      req.end();
      setTimeout(() => reject(new Error("no hello frame")), 3000);
    });
    assert.match(first, /event: hello/);
    // Give the server a moment to see the close, then it must report no clients.
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((run.server as unknown as { clients: Set<unknown> }).clients.size, 0);
  } finally {
    await run.close();
  }
});

// ---- the real entry point: idle exit counts live SSE clients ----

function stage(): { home: string; root: string; state: string; dist: string } {
  const home = tmpDir("relay-web-home-");
  const root = tmpDir("relay-web-root-");
  const state = tmpDir("relay-web-state-");
  const dist = tmpDir("relay-web-dist-");
  fs.writeFileSync(path.join(dist, "index.html"), HTML);
  return { home, root, state, dist };
}

function child(port: number, s: ReturnType<typeof stage>, extra: string[] = []): { proc: import("node:child_process").ChildProcess; out: () => string } {
  const chunks: string[] = [];
  const proc = spawn(
    process.execPath,
    [ENTRY, "--port", String(port), "--host", "127.0.0.1", "--web-dir", s.dist, "--grace-ms", "300", "--idle-ms", "50", ...extra],
    {
      env: { ...process.env, HOME: s.home, XDG_CONFIG_HOME: path.join(s.home, ".config"), AGENT_RELAY_ROOT: s.root, AGENT_RELAY_STATE: s.state, AGENT_RELAY_NO_WEB: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  proc.stdout?.on("data", (c: Buffer) => chunks.push(c.toString("utf8")));
  proc.stderr?.on("data", (c: Buffer) => chunks.push(c.toString("utf8")));
  return { proc, out: () => chunks.join("") };
}

async function waitHealth(port: number, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if ((await request(port, { path: "/api/health" })).status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("server did not come up");
}

async function exited(proc: import("node:child_process").ChildProcess, ms = 6000): Promise<number | null> {
  return await new Promise((resolve) => {
    if (proc.exitCode !== null) return resolve(proc.exitCode);
    const timer = setTimeout(() => resolve(null), ms);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

test("the server exits after the grace when nothing is attached", async () => {
  const s = stage();
  const port = await freePort();
  const { proc, out } = child(port, s);
  try {
    await waitHealth(port);
    assert.equal(await exited(proc), 0, out());
  } finally {
    if (proc.exitCode === null) proc.kill("SIGKILL");
    for (const d of [s.home, s.root, s.state, s.dist]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("a live event stream keeps the server up until it leaves", async () => {
  const s = stage();
  const port = await freePort();
  const { proc, out } = child(port, s);
  let closed = false;
  try {
    await waitHealth(port);
    const req = http.request({ host: "127.0.0.1", port, path: "/api/events" }, (res) => {
      res.on("data", () => {});
      res.on("error", () => {});
    });
    req.on("error", () => {});
    req.end();
    await new Promise((r) => setTimeout(r, 1000)); // three times the grace
    assert.equal(proc.exitCode, null, `exited while a client was attached: ${out()}`);
    req.destroy();
    closed = true;
    assert.equal(await exited(proc), 0, out());
  } finally {
    if (!closed) {
      try {
        proc.kill("SIGKILL");
      } catch {}
    }
    if (proc.exitCode === null) proc.kill("SIGKILL");
    for (const d of [s.home, s.root, s.state, s.dist]) fs.rmSync(d, { recursive: true, force: true });
  }
});


// ---- C5: group management and spawn routes ----

interface StubCall {
  fn: string;
  args: unknown[];
}

// A stub relay that records group calls, so the routes can be tested before A7 lands in core.
function stubRelay(): { relay: Relay; calls: StubCall[]; groups: Record<string, unknown>[] } {
  const calls: StubCall[] = [];
  const groups: Record<string, unknown>[] = [];
  const base = {
    root: tmpDir("relay-web-stub-"),
    stateDir: tmpDir("relay-web-stub-state-"),
    sessions: () => [],
    groups: () => groups,
    moderation: () => ({ paused: [], banned: {} }),
    goneList: () => [],
    isBanned: () => false,
    createGroup: (by: string, name?: string) => {
      calls.push({ fn: "createGroup", args: [by, name] });
      const g = { id: "gabc12", name, members: [], created: 1, createdBy: by, explicit: true };
      groups.push(g);
      return g;
    },
    renameGroup: (ref: string, name: string) => {
      calls.push({ fn: "renameGroup", args: [ref, name] });
      if (ref === "nope") throw new RelayError("unknown group nope");
      return { id: ref, name, members: [], created: 1, createdBy: "human", explicit: true };
    },
    deleteGroup: (ref: string) => {
      calls.push({ fn: "deleteGroup", args: [ref] });
      if (ref === "nope") throw new RelayError("unknown group nope");
    },
    addToGroup: (ref: string, id: string) => {
      calls.push({ fn: "addToGroup", args: [ref, id] });
      if (id === "fffff") throw new RelayError(`no live agent ${id}`);
      return { id: ref, name: null, members: [id], created: 1, createdBy: "human", explicit: true };
    },
  };
  return { relay: base as unknown as Relay, calls, groups };
}

const JSON_HEADERS = (port: number) => ({ "content-type": "application/json", origin: `http://127.0.0.1:${port}` });

function writeJson(port: number, path: string, body: unknown, method = "POST"): Promise<Reply> {
  return request(port, { method, path, headers: JSON_HEADERS(port), body: JSON.stringify(body) });
}

function fakeSpawn(record: { group: string; agent: string; cwd: string; prompt?: string; name?: string }[]) {
  return (relay: Relay, input: { group: string; agent: string; cwd: string; prompt?: string; name?: string }) => {
    void relay;
    record.push(input);
    return {
      id: "abc12",
      session: "ar-abc12",
      attach: "tmux -L agent-relay attach -t ar-abc12",
      agent: input.agent,
      cwd: input.cwd,
      argv: ["agent-launch", "--agent", input.agent],
    };
  };
}

test("POST /api/groups creates as the human and rejects a bad name", async () => {
  const { relay, calls } = stubRelay();
  const run = await start(relay);
  try {
    const ok = await writeJson(run.port, "/api/groups", { name: "review" });
    assert.equal(ok.status, 200, ok.body);
    assert.equal(JSON.parse(ok.body).group.name, "review");
    // The web speaks as the virtual human, so core must not add the human as a member.
    assert.deepEqual(calls[0], { fn: "createGroup", args: ["human", "review"] });

    const unnamed = await writeJson(run.port, "/api/groups", {});
    assert.equal(unnamed.status, 200, unnamed.body);
    assert.equal(calls[1].args[1], undefined);

    // The name rule belongs to core (Relay.groupName): the web only trims, so the reject
    // text is core's and a gid-lookalike is refused here instead of deeper in.
    for (const bad of ["x".repeat(33), "two\nlines", "\u0007bell", "g1a2b3"]) {
      const r = await writeJson(run.port, "/api/groups", { name: bad });
      assert.equal(r.status, 400, `${JSON.stringify(bad)} -> ${r.status} ${r.body}`);
      assert.match(r.body, /invalid group name/);
    }
    const wrongType = await writeJson(run.port, "/api/groups", { name: 12 });
    assert.equal(wrongType.status, 400);
    assert.equal(calls.length, 2);
  } finally {
    await run.close();
  }
});

test("the new group routes keep the host, origin and JSON guards", async () => {
  const { relay, calls } = stubRelay();
  const run = await start(relay);
  try {
    const body = JSON.stringify({ name: "review" });
    const evilHost = await request(run.port, { method: "POST", path: "/api/groups", headers: { host: "evil.example", "content-type": "application/json" }, body });
    assert.equal(evilHost.status, 403);
    const crossOrigin = await request(run.port, {
      method: "POST",
      path: "/api/groups",
      headers: { "content-type": "application/json", origin: `http://127.0.0.1:${(await freePort())}` },
      body,
    });
    assert.equal(crossOrigin.status, 403);
    const plain = await request(run.port, { method: "POST", path: "/api/groups", headers: { "content-type": "text/plain" }, body });
    assert.equal(plain.status, 415);
    const spawn = await request(run.port, { method: "POST", path: "/api/spawn", headers: { "content-type": "text/plain" }, body });
    assert.equal(spawn.status, 415);
    assert.equal(calls.length, 0);
  } finally {
    await run.close();
  }
});

test("PATCH /api/groups/:gid renames, takes a name, and maps a RelayError to 400", async () => {
  const { relay, calls } = stubRelay();
  const run = await start(relay);
  try {
    const ok = await writeJson(run.port, "/api/groups/gabc12", { name: "design" }, "PATCH");
    assert.equal(ok.status, 200, ok.body);
    assert.equal(JSON.parse(ok.body).group.name, "design");
    assert.deepEqual(calls[0], { fn: "renameGroup", args: ["gabc12", "design"] });

    const missing = await writeJson(run.port, "/api/groups/gabc12", {}, "PATCH");
    assert.equal(missing.status, 400);
    assert.match(missing.body, /name is required/);

    // Anywhere a gid is accepted a group name is too, so the path is decoded before core sees it.
    const named = await writeJson(run.port, `/api/groups/${encodeURIComponent("my group")}`, { name: "x" }, "PATCH");
    assert.equal(named.status, 200, named.body);
    assert.equal(calls[calls.length - 1].args[0], "my group");

    const unknown = await writeJson(run.port, "/api/groups/nope", { name: "x" }, "PATCH");
    assert.equal(unknown.status, 400);
    assert.match(unknown.body, /unknown group nope/);
  } finally {
    await run.close();
  }
});

test("DELETE /api/groups/:gid deletes and reports an unknown group as 400", async () => {
  const { relay, calls } = stubRelay();
  const run = await start(relay);
  try {
    const ok = await request(run.port, { method: "DELETE", path: "/api/groups/gabc12", headers: JSON_HEADERS(run.port) });
    assert.equal(ok.status, 200, ok.body);
    assert.deepEqual(JSON.parse(ok.body), { ok: true });
    assert.deepEqual(calls[0], { fn: "deleteGroup", args: ["gabc12"] });

    const unknown = await request(run.port, { method: "DELETE", path: "/api/groups/nope", headers: JSON_HEADERS(run.port) });
    assert.equal(unknown.status, 400);
    assert.match(unknown.body, /unknown group nope/);

    const guarded = await request(run.port, { method: "DELETE", path: "/api/groups/gabc12", headers: { "content-type": "text/plain" } });
    assert.equal(guarded.status, 415);
  } finally {
    await run.close();
  }
});

test("POST /api/groups/:gid/members adds an existing agent and rejects a bad id", async () => {
  const { relay, calls } = stubRelay();
  const run = await start(relay);
  try {
    const ok = await writeJson(run.port, "/api/groups/gabc12/members", { id: "abcde" });
    assert.equal(ok.status, 200, ok.body);
    assert.deepEqual(JSON.parse(ok.body).group.members, ["abcde"]);
    assert.deepEqual(calls[0], { fn: "addToGroup", args: ["gabc12", "abcde"] });

    for (const bad of ["", "zz", "abcdef", "../x"]) {
      const r = await writeJson(run.port, "/api/groups/gabc12/members", { id: bad });
      assert.equal(r.status, 400, `${JSON.stringify(bad)} -> ${r.status} ${r.body}`);
      assert.match(r.body, /5-character agent id/);
    }
    const banned = await writeJson(run.port, "/api/groups/gabc12/members", { id: "fffff" });
    assert.equal(banned.status, 400);
    assert.match(banned.body, /no live agent fffff/);
  } finally {
    await run.close();
  }
});

test("the groups payload names groups and lists a roster across groups", async () => {
  const groups = [
    { id: "g1", name: "design", members: ["abcde", "fghij"], created: 1, createdBy: "human", explicit: true },
    { id: "g2", members: ["abcde"], created: 2, createdBy: "" },
  ];
  const stub = {
    root: tmpDir("relay-web-roster-"),
    stateDir: tmpDir("relay-web-roster-state-"),
    sessions: () => [
      { id: "abcde", kind: "pi", cwd: "/x", name: "alice", started: "t" },
      { id: "fghij", kind: "claude", cwd: "/y", started: "t" },
      { id: "klmno", kind: "pi", cwd: "/z", started: "t" },
    ],
    groups: () => groups,
    moderation: () => ({ paused: ["klmno"], banned: {} }),
    goneList: () => [],
    isBanned: () => false,
    channels: () => [],
  } as unknown as Relay;
  const run = await start(stub);
  try {
    const body = JSON.parse((await request(run.port, { path: "/api/groups" })).body);
    const design = body.groups.find((g: { id: string }) => g.id === "g1");
    assert.equal(design.name, "design");
    assert.equal(design.explicit, true);
    assert.equal(body.groups.find((g: { id: string }) => g.id === "g2").explicit, false);
    // One agent in two groups shows up in both, which is the phase-2 point.
    assert.deepEqual(design.members.map((m: { id: string }) => m.id), ["abcde", "fghij"]);
    assert.deepEqual(body.groups.find((g: { id: string }) => g.id === "g2").members.map((m: { id: string }) => m.id), ["abcde"]);
    const roster = body.roster.find((r: { id: string }) => r.id === "abcde");
    assert.deepEqual([...roster.groups].sort(), ["g1", "g2"]);
    assert.equal(body.roster.find((r: { id: string }) => r.id === "klmno").paused, true);
  } finally {
    await run.close();
  }
});

test("an explicitly created empty group keeps the server up, a link-made one does not", () => {
  const groups = [{ id: "g1", members: [], created: 1, createdBy: "human", explicit: true }];
  const stub = { groups: () => groups, sessions: () => [], moderation: () => ({ paused: [], banned: {} }), goneList: () => [], isBanned: () => false, channels: () => [] } as unknown as Relay;
  const server = new WebServer({ port: 1, host: "127.0.0.1", allowHosts: [], graceMs: 0, idleMs: 50, exitWhenIdle: true }, stub);
  const inner = server as unknown as { checkIdle: () => void; idleSince: number; closing: boolean };

  assert.deepEqual(server.liveGroups(), ["g1"]);
  inner.idleSince = Date.now() - 10;
  inner.checkIdle();
  assert.equal(inner.closing, false);

  groups[0] = { ...groups[0], explicit: false, createdBy: "" };
  assert.deepEqual(server.liveGroups(), []);
  inner.idleSince = Date.now() - 10;
  inner.checkIdle();
  assert.equal(inner.closing, true);
});

test("GET /api/spawn-options lists the agents spawn.ts knows", async () => {
  const { relay } = stubRelay();
  const run = await start(relay, {
    spawnOptionsImpl: () => ({ agents: [{ id: "claude", label: "Claude Code" }, { id: "pi", label: "pi" }], cwd: "/tmp" }),
  });
  try {
    const r = await request(run.port, { path: "/api/spawn-options" });
    assert.equal(r.status, 200, r.body);
    const body = JSON.parse(r.body);
    assert.deepEqual(body.agents.map((a: { id: string }) => a.id), ["claude", "pi"]);
    assert.equal(body.cwd, "/tmp");
  } finally {
    await run.close();
  }
});

test("POST /api/spawn validates agent and cwd server-side, then calls spawn.ts", async () => {
  const { relay } = stubRelay();
  const record: { group: string; agent: string; cwd: string; prompt?: string; name?: string }[] = [];
  const dir = tmpDir("relay-web-cwd-");
  const file = path.join(dir, "not-a-dir.txt");
  fs.writeFileSync(file, "x");
  const run = await start(relay, { spawnImpl: fakeSpawn(record), spawnOptionsImpl: () => ({ agents: [], cwd: dir }) });
  try {
    const base = { group: "gabc12", agent: "claude", cwd: dir };
    const bad: [string, Record<string, unknown>][] = [
      ["group", { ...base, group: "" }],
      ["agent", { ...base, agent: "" }],
      ["agent", { ...base, agent: "../evil" }],
      ["cwd", { ...base, cwd: "" }],
      ["cwd", { ...base, cwd: "relative/path" }],
      ["cwd", { ...base, cwd: "/nope/does/not/exist" }],
      ["cwd", { ...base, cwd: file }],
      ["prompt", { ...base, prompt: "x".repeat(8001) }],
      ["name", { ...base, name: "bad\nname" }],
    ];
    for (const [field, body] of bad) {
      const r = await writeJson(run.port, "/api/spawn", body);
      assert.equal(r.status, 400, `${field} ${JSON.stringify(body).slice(0, 80)} -> ${r.status} ${r.body}`);
      assert.match(r.body, new RegExp(field), r.body);
    }
    assert.equal(record.length, 0);

    const ok = await writeJson(run.port, "/api/spawn", { ...base, prompt: "say hi", name: "reviewer" });
    assert.equal(ok.status, 200, ok.body);
    const body = JSON.parse(ok.body);
    assert.equal(body.ok, true);
    assert.equal(body.attach, "tmux -L agent-relay attach -t ar-abc12");
    assert.equal(record.length, 1);
    // The cwd reaches spawn.ts resolved, not as the caller typed it.
    assert.equal(record[0].cwd, fs.realpathSync(dir));
    assert.equal(record[0].prompt, "say hi");
    assert.equal(record[0].name, "reviewer");
    assert.equal(record[0].agent, "claude");
    assert.equal(record[0].group, "gabc12");
  } finally {
    await run.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /api/spawn turns a spawn.ts refusal into 400, not 500", async () => {
  const { relay } = stubRelay();
  const dir = tmpDir("relay-web-cwd-");
  const run = await start(relay, {
    spawnImpl: () => {
      throw new RelayError("unknown agent nope; valid: claude, pi");
    },
  });
  try {
    const r = await writeJson(run.port, "/api/spawn", { group: "gabc12", agent: "nope", cwd: dir });
    assert.equal(r.status, 400, r.body);
    assert.match(r.body, /unknown agent nope/);
  } finally {
    await run.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /api/spawn calls track B's real spawn() and returns its attach command", async () => {
  const { relay } = stubRelay();
  const dir = tmpDir("relay-web-cwd-");
  const cfgDir = tmpDir("relay-web-cfg-");
  const cfg = path.join(cfgDir, "agent-launch.json");
  fs.writeFileSync(cfg, JSON.stringify({ agents: { claude: { command: ["claude"], label: "Claude Code" } } }));
  const argvSeen: string[][] = [];
  // No spawnImpl: this goes through src/spawn.ts with a fake exec, so nothing real starts.
  const run = await start(relay, {
    spawnOpts: {
      configPath: cfg,
      id: "abc12",
      stateDir: cfgDir,
      env: {},
      exec: (argv: string[]) => {
        argvSeen.push(argv);
        return { status: 0 };
      },
    },
  });
  try {
    const ok = await writeJson(run.port, "/api/spawn", { group: "gabc12", agent: "claude", cwd: dir, prompt: "say hi", name: "reviewer" });
    assert.equal(ok.status, 200, ok.body);
    const body = JSON.parse(ok.body);
    assert.equal(body.id, "abc12");
    assert.equal(body.session, "ar-abc12");
    assert.equal(body.attach, "tmux -L agent-relay attach -t ar-abc12");
    assert.equal(argvSeen.length, 1);
    const argv = argvSeen[0];
    assert.deepEqual(argv.slice(0, 6), ["tmux", "-L", "agent-relay", "new-session", "-d", "-s"]);
    assert.equal(argv[6], "ar-abc12");
    assert.ok(argv.includes("AGENT_RELAY_ID=abc12"), argv.join(" "));
    assert.ok(argv.includes("--"), argv.join(" "));
    assert.equal(argv[argv.length - 1], "say hi");
    // spawn.ts refuses an agent agent-launch does not know, and the route reports 400.
    const unknown = await writeJson(run.port, "/api/spawn", { group: "gabc12", agent: "nope", cwd: dir });
    assert.equal(unknown.status, 400, unknown.body);
    assert.match(unknown.body, /unknown agent nope/);
  } finally {
    await run.close();
    for (const d of [dir, cfgDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("group routes call real core once A7 lands, and say pending before", async () => {
  const { relay } = tmpRelay();
  const live = typeof (relay as unknown as { createGroup?: unknown }).createGroup === "function";
  const run = await start(relay);
  try {
    const created = await writeJson(run.port, "/api/groups", { name: "review" });
    if (!live) {
      assert.equal(created.status, 501, created.body);
      assert.equal(JSON.parse(created.body).pending, true);
      return;
    }
    assert.equal(created.status, 200, created.body);
    const gid = JSON.parse(created.body).group.id;
    const renamed = await writeJson(run.port, `/api/groups/${gid}`, { name: "design" }, "PATCH");
    assert.equal(renamed.status, 200, renamed.body);
    const payload = JSON.parse((await request(run.port, { path: "/api/groups" })).body);
    assert.equal(payload.groups.find((g: { id: string }) => g.id === gid).name, "design");
    // An explicit group with no members is still listed and keeps the server up.
    assert.ok(payload.groups.find((g: { id: string }) => g.id === gid).explicit);
    assert.deepEqual(run.server.liveGroups(), [gid]);
    const deleted = await request(run.port, { method: "DELETE", path: `/api/groups/${gid}`, headers: JSON_HEADERS(run.port) });
    assert.equal(deleted.status, 200, deleted.body);
    assert.equal(JSON.parse((await request(run.port, { path: "/api/groups" })).body).groups.length, 0);
  } finally {
    await run.close();
  }
});

// ---- uploads ----

test("upload stores the file under the state dir and serves images inline, others as downloads", async () => {
  const { relay } = tmpRelay();
  const run = await start(relay);
  const origin = { origin: `http://127.0.0.1:${run.port}`, "content-type": "application/octet-stream" };
  try {
    const img = JSON.parse((await request(run.port, { method: "POST", path: "/api/upload?name=../../a%20b.png", headers: origin, body: "PNGDATA" })).body);
    assert.equal(img.ok, true);
    assert.equal(img.name, "a b.png");
    assert.equal(img.image, true);
    assert.ok(img.path.startsWith(path.join(relay.stateDir, "uploads") + path.sep));
    assert.equal(fs.readFileSync(img.path, "utf8"), "PNGDATA");
    const got = await request(run.port, { path: img.url });
    assert.equal(got.status, 200);
    assert.equal(got.headers["content-type"], "image/png");
    assert.equal(got.body, "PNGDATA");

    const svg = JSON.parse((await request(run.port, { method: "POST", path: "/api/upload?name=x.svg", headers: origin, body: "<svg/>" })).body);
    assert.equal(svg.image, false);
    const dl = await request(run.port, { path: svg.url });
    assert.equal(dl.headers["content-type"], "application/octet-stream");
    assert.match(String(dl.headers["content-disposition"]), /^attachment/);

    assert.equal((await request(run.port, { method: "POST", path: "/api/upload?name=e.txt", headers: origin, body: "" })).status, 400);
    assert.equal((await request(run.port, { path: "/api/uploads/zz/..%2Fsecret" })).status, 404);
    const evil = await request(run.port, { method: "POST", path: "/api/upload?name=a.txt", headers: { ...origin, origin: "http://evil.example" }, body: "x" });
    assert.equal(evil.status, 403);
  } finally {
    await run.close();
  }
});

test("/api/send passes expectsReply through to the human send", async () => {
  const alive = new Set([process.pid]);
  const { relay } = tmpRelay(alive);
  const a = relay.register({ kind: "pi", pid: process.pid, cwd: "/x" });
  const b = relay.register({ kind: "claude", pid: process.pid, cwd: "/y" });
  const g = relay.link(a.id, b.id);
  const run = await start(relay);
  try {
    const post = (body: unknown) =>
      request(run.port, {
        method: "POST",
        path: "/api/send",
        headers: { "content-type": "application/json", origin: `http://127.0.0.1:${run.port}` },
        body: JSON.stringify(body),
      });

    const marked = await post({ group: g.id, to: b.id, text: "needs an answer", expectsReply: true });
    assert.equal(marked.status, 200, marked.body);
    const first = relay.pending(b.id).at(-1)!;
    assert.equal(first.expectsReply, true);
    // Handed to the agent, the flag becomes that agent's owed reply: the point of the toggle.
    relay.delivered(first);
    assert.equal(relay.owed(b.id).at(-1)?.short, first.short);

    // The UI reads the marker off the history line, so the flag must survive the round trip.
    const hist = JSON.parse((await request(run.port, { path: `/api/history?group=${g.id}&dm=human,${b.id}` })).body);
    const line = hist.items.filter((i: { type: string; text?: string }) => i.type === "message" && i.text === "needs an answer").at(-1);
    assert.equal(line?.expectsReply, true);

    const plain = await post({ group: g.id, to: b.id, text: "no answer needed" });
    assert.equal(plain.status, 200, plain.body);
    assert.equal(relay.pending(b.id).at(-1)?.expectsReply, undefined);
  } finally {
    await run.close();
  }
});
