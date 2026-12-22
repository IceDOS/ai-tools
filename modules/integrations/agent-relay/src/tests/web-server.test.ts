
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { HUMAN_ID, Relay, RelayError } from "../core.ts";
import { WebServer, main, parseOptions, loopbackHost, readWebConfig, type WebOptions } from "../web-server.ts";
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

test("a non-loopback bind with empty allowHosts starts and still requires the token", async () => {
  const { relay } = tmpRelay();
  const run = await start(relay, { host: "0.0.0.0", allowHosts: [], auth: "auto" });
  try {
    const host = `localhost:${run.port}`;
    const forwarded = { host, "x-forwarded-for": "203.0.113.9" };
    const noToken = await request(run.port, { path: "/api/health", headers: forwarded });
    assert.equal(noToken.status, 401, noToken.body);
    const okay = await request(run.port, {
      path: "/api/health",
      headers: { ...forwarded, cookie: `agent_relay_web=${run.server.token()}` },
    });
    assert.equal(okay.status, 200, okay.body);
  } finally {
    await run.close();
  }
});

test("the host and origin guards accept own hostname and interface addresses with and without port", async () => {
  const { relay } = tmpRelay();
  const run = await start(relay, { auth: "none" });
  try {
    const raw = [os.hostname(), ...Object.values(os.networkInterfaces()).flatMap((list) => (list ?? []).map((a) => a.address))];
    const names = [...new Set(raw.map((a) => a.trim().toLowerCase()).filter(Boolean).map((a) => (a.includes(":") && !a.startsWith("[") ? `[${a}]` : a)))];
    for (const h of names) {
      for (const host of [h, `${h}:${run.port}`]) {
        const r = await request(run.port, { path: "/api/health", headers: { host } });
        assert.equal(r.status, 200, `${host}: ${r.body}`);
      }
      for (const origin of [`http://${h}`, `http://${h}:${run.port}`]) {
        const r = await request(run.port, {
          method: "POST",
          path: "/api/nope",
          headers: { "content-type": "application/json", origin },
          body: "{}",
        });
        assert.equal(r.status, 404, `${origin}: ${r.status} ${r.body}`);
      }
    }
    const evil = await request(run.port, { path: "/api/health", headers: { host: "evil.example" } });
    assert.equal(evil.status, 403);
  } finally {
    await run.close();
  }
});

test("host guard answers only our own names", async () => {
  const { relay } = tmpRelay();
  const run = await start(relay, { allowHosts: ["chat.example"], auth: "none" });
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

function child(port: number, s: ReturnType<typeof stage>, extra: string[] = [], host = "127.0.0.1"): { proc: import("node:child_process").ChildProcess; out: () => string } {
  const chunks: string[] = [];
  const proc = spawn(
    process.execPath,
    [ENTRY, "--port", String(port), "--host", host, "--web-dir", s.dist, "--grace-ms", "300", "--idle-ms", "50", ...extra],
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

test("the entry point starts a non-loopback bind with empty allowHosts and still requires the token", async () => {
  const s = stage();
  const port = await freePort();
  const { proc, out } = child(port, s, ["--auth", "auto", "--no-exit"], "0.0.0.0");
  const forwarded = { host: `localhost:${port}`, "x-forwarded-for": "203.0.113.9" };
  try {
    let status = 0;
    for (const end = Date.now() + 10_000; Date.now() < end;) {
      if (proc.exitCode !== null) break;
      try {
        status = (await request(port, { path: "/api/health", headers: forwarded })).status;
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    assert.equal(status, 401, out());
    const token = fs.readFileSync(path.join(s.state, "web-token"), "utf8").trim();
    const ok = await request(port, {
      path: "/api/health",
      headers: { ...forwarded, cookie: `agent_relay_web=${token}` },
    });
    assert.equal(ok.status, 200, ok.body);
  } finally {
    if (proc.exitCode === null) proc.kill("SIGKILL");
    await exited(proc, 3000);
    for (const d of [s.home, s.root, s.state, s.dist]) fs.rmSync(d, { recursive: true, force: true });
  }
});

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

// ---- S2: config, channel last, token auth ----

function configEnv(web: unknown): { env: NodeJS.ProcessEnv; cleanup: () => void } {
  const home = tmpDir("relay-web-cfg-home-");
  if (web !== undefined) {
    fs.mkdirSync(path.join(home, "agent-relay"), { recursive: true });
    fs.writeFileSync(path.join(home, "agent-relay", "config.json"), JSON.stringify({ web }));
  }
  return { env: { XDG_CONFIG_HOME: home, HOME: home }, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

const WEB_DEFAULTS = {
  theme: "system",
  muteDurations: ["5m", "15m", "1h", "8h", "1d", "1w", "forever"],
  notifications: { mode: "system", trigger: "any", muted: false },
};

test("readWebConfig defaults, validates each field and drops unknown mute tokens", () => {
  const empty = configEnv(undefined);
  try {
    assert.deepEqual(readWebConfig(empty.env), WEB_DEFAULTS);
  } finally {
    empty.cleanup();
  }
  const good = configEnv({
    theme: "dark",
    muteDurations: ["15m", "5m", "2h", "5m"],
    notifications: { mode: "both", trigger: "direct", muted: true },
  });
  try {
    assert.deepEqual(readWebConfig(good.env), {
      theme: "dark",
      muteDurations: ["15m", "5m"],
      notifications: { mode: "both", trigger: "direct", muted: true },
    });
  } finally {
    good.cleanup();
  }
  const bad = configEnv({ theme: "blue", muteDurations: ["2h"], notifications: { mode: "email", trigger: "some", muted: "yes" } });
  try {
    assert.deepEqual(readWebConfig(bad.env), WEB_DEFAULTS);
  } finally {
    bad.cleanup();
  }
  const wrongTypes = configEnv({ theme: 12, muteDurations: "5m", notifications: "nope" });
  try {
    assert.deepEqual(readWebConfig(wrongTypes.env), WEB_DEFAULTS);
  } finally {
    wrongTypes.cleanup();
  }
});

test("GET /api/config serves validated defaults and config.json overrides", async () => {
  const { relay } = tmpRelay();
  const saved = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME };
  const cfg = configEnv({
    theme: "light",
    muteDurations: ["1h", "bogus"],
    notifications: { mode: "sound", trigger: "direct", muted: true },
  });
  process.env.XDG_CONFIG_HOME = String(cfg.env.XDG_CONFIG_HOME);
  process.env.HOME = String(cfg.env.HOME);
  const run = await start(relay);
  try {
    const r = await request(run.port, { path: "/api/config" });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(JSON.parse(r.body), {
      theme: "light",
      muteDurations: ["1h"],
      notifications: { mode: "sound", trigger: "direct", muted: true },
    });
  } finally {
    await run.close();
    if (saved.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved.XDG_CONFIG_HOME;
    if (saved.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = saved.HOME;
    cfg.cleanup();
  }
});

test("parseOptions reads listen, allowHosts, auth and trustProxy from config.json and flags win", () => {
  const cfg = configEnv({ listen: "0.0.0.0", allowHosts: ["lan.local", "100.64.0.2:7810"], auth: "token", trustProxy: true });
  try {
    const fromConfig = parseOptions([], cfg.env);
    assert.equal(fromConfig.host, "0.0.0.0");
    assert.deepEqual(fromConfig.allowHosts, ["lan.local", "100.64.0.2:7810"]);
    assert.equal(fromConfig.auth, "token");
    assert.equal(fromConfig.trustProxy, true);
    const fromFlags = parseOptions(["--host", "127.0.0.1", "--allow-host", "x.test", "--auth", "none", "--trust-proxy=false"], cfg.env);
    assert.equal(fromFlags.host, "127.0.0.1");
    assert.deepEqual(fromFlags.allowHosts, ["x.test"]);
    assert.equal(fromFlags.auth, "none");
    assert.equal(fromFlags.trustProxy, false);
  } finally {
    cfg.cleanup();
  }
  const junk = configEnv({ auth: "maybe", listen: 12, allowHosts: "x", trustProxy: "yes" });
  try {
    const o = parseOptions([], junk.env);
    assert.equal(o.host, "127.0.0.1");
    assert.deepEqual(o.allowHosts, []);
    assert.equal(o.auth, "auto");
    assert.equal(o.trustProxy, false);
  } finally {
    junk.cleanup();
  }
});

test("channels carry the newest message id and ts", async () => {
  const alive = new Set([process.pid]);
  const { relay } = tmpRelay(alive);
  const a = relay.register({ kind: "pi", pid: process.pid, cwd: "/x" });
  const b = relay.register({ kind: "claude", pid: process.pid, cwd: "/y" });
  const g = relay.link(a.id, b.id);
  const run = await start(relay);
  try {
    const before = JSON.parse((await request(run.port, { path: "/api/groups" })).body);
    const ch0 = before.groups.find((x: { id: string }) => x.id === g.id).channels.find((c: { name: string }) => c.name === "all");
    assert.equal(ch0.last, null);

    const sent = await request(run.port, {
      method: "POST",
      path: "/api/send",
      headers: { "content-type": "application/json", origin: `http://127.0.0.1:${run.port}` },
      body: JSON.stringify({ group: g.id, to: "all", text: "hi all" }),
    });
    assert.equal(sent.status, 200, sent.body);
    const hist = JSON.parse((await request(run.port, { path: `/api/history?group=${g.id}&channel=all` })).body);
    const lastMsg = hist.items.filter((i: { type: string }) => i.type === "message").at(-1);
    assert.ok(lastMsg, JSON.stringify(hist));
    const after = JSON.parse((await request(run.port, { path: "/api/groups" })).body);
    const ch1 = after.groups.find((x: { id: string }) => x.id === g.id).channels.find((c: { name: string }) => c.name === "all");
    assert.equal(ch1.count, 1);
    assert.deepEqual(ch1.last, { id: lastMsg.id, ts: lastMsg.ts });
  } finally {
    await run.close();
  }
});

test("thread info carries the last message id even when two messages share a timestamp", async () => {
  const alive = new Set([process.pid]);
  const fixed = new Date("2026-01-01T00:00:00.000Z");
  const { relay } = tmpRelay(alive, () => fixed);
  const a = relay.register({ kind: "pi", pid: process.pid, cwd: "/x" });
  const b = relay.register({ kind: "claude", pid: process.pid, cwd: "/y" });
  const g = relay.link(a.id, b.id);
  relay.sendHuman(g.id, a.id, "first");
  const second = relay.sendHuman(g.id, a.id, "second");
  const run = await start(relay);
  try {
    const groups = JSON.parse((await request(run.port, { path: "/api/groups" })).body);
    const thread = groups.groups.find((x: { id: string }) => x.id === g.id).threads.find((t: { participants: string[]; human: boolean }) => t.human && t.participants.includes(a.id));
    assert.ok(thread, JSON.stringify(groups.groups));
    const hist = JSON.parse((await request(run.port, { path: `/api/history?group=${g.id}&dm=${HUMAN_ID},${a.id}` })).body);
    const msgs = hist.items.filter((i: { type: string }) => i.type === "message");
    assert.ok(msgs.length >= 2, JSON.stringify(hist));
    const last = msgs[msgs.length - 1];
    const prev = msgs[msgs.length - 2];
    assert.equal(last.id, second.msgs[0].id);
    assert.equal(last.id, thread.lastId);
    assert.equal(last.ts, prev.ts, "two DM messages must share one timestamp for this test to prove the marker");
    assert.equal(thread.last, last.ts);
  } finally {
    await run.close();
  }
});

test("thread info carries lastId for a two-agent thread the user is in", async () => {
  const alive = new Set([process.pid]);
  const fixed = new Date("2026-01-01T00:00:00.000Z");
  const { relay } = tmpRelay(alive, () => fixed);
  const a = relay.register({ kind: "pi", pid: process.pid, cwd: "/x" });
  const b = relay.register({ kind: "claude", pid: process.pid, cwd: "/y" });
  const g = relay.link(a.id, b.id);
  relay.sendHuman(g.id, `${a.id},${b.id}`, "first");
  const second = relay.sendHuman(g.id, `${a.id},${b.id}`, "second");
  const run = await start(relay);
  try {
    const groups = JSON.parse((await request(run.port, { path: "/api/groups" })).body);
    const thread = groups.groups
      .find((x: { id: string }) => x.id === g.id)
      .threads.find((t: { participants: string[]; human: boolean }) => t.human && t.participants.length === 2);
    assert.ok(thread, JSON.stringify(groups.groups));
    assert.deepEqual([...thread.participants].sort(), [a.id, b.id].sort());
    const hist = JSON.parse((await request(run.port, { path: `/api/history?group=${g.id}&dm=${a.id},${b.id}` })).body);
    const msgs = hist.items.filter((i: { type: string }) => i.type === "message");
    const last = msgs[msgs.length - 1];
    assert.equal(msgs.length, 2, JSON.stringify(hist));
    assert.equal(last.id, second.msgs[0].id);
    assert.equal(thread.lastId, last.id);
    assert.equal(thread.last, last.ts);
    assert.equal(msgs[0].ts, last.ts, "both messages must share one timestamp for this test to prove the marker");
  } finally {
    await run.close();
  }
});

test("token auth: 401 without the cookie, login sets an HttpOnly Lax cookie, logout clears it", async () => {
  const { relay } = tmpRelay();
  const dist = makeDist();
  const run = await start(relay, { auth: "token", dist: dist.root });
  try {
    const denied = await request(run.port, { path: "/api/groups" });
    assert.equal(denied.status, 401);
    assert.equal(JSON.parse(denied.body).ok, false);
    assert.equal((await request(run.port, { path: "/api/config" })).status, 401);
    // Static shell stays open so the login screen can load.
    assert.equal((await request(run.port, { path: "/" })).status, 200);

    const tokenFile = path.join(relay.stateDir, "web-token");
    const token = fs.readFileSync(tokenFile, "utf8").trim();
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);

    assert.equal((await writeJson(run.port, "/api/login", { token: "0".repeat(64) })).status, 401);
    assert.equal((await writeJson(run.port, "/api/login", { token: "" })).status, 401);

    const login = await writeJson(run.port, "/api/login", { token });
    assert.equal(login.status, 200, login.body);
    const setCookie = String(login.headers["set-cookie"]);
    assert.match(setCookie, /^agent_relay_web=[0-9a-f]{64};/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Path=\//);
    assert.ok(!/Secure/.test(setCookie), setCookie);
    const jar = setCookie.split(";")[0];

    const ok = await request(run.port, { path: "/api/groups", headers: { cookie: jar } });
    assert.equal(ok.status, 200, ok.body);
    assert.equal((await request(run.port, { path: "/api/groups", headers: { cookie: "agent_relay_web=deadbeef" } })).status, 401);

    const logout = await request(run.port, {
      method: "POST",
      path: "/api/logout",
      headers: { "content-type": "application/json", origin: `http://127.0.0.1:${run.port}`, cookie: jar },
    });
    assert.equal(logout.status, 200, logout.body);
    assert.match(String(logout.headers["set-cookie"]), /Max-Age=0/);
  } finally {
    await run.close();
    fs.rmSync(dist.root, { recursive: true, force: true });
    fs.rmSync(dist.outside, { recursive: true, force: true });
  }
});

test("login failures are limited per client key, cleared by success and expire after a minute", async () => {
  const { relay } = tmpRelay();
  const run = await start(relay, { auth: "token", trustProxy: true });
  const token = run.server.token();
  const realNow = Date.now;
  let clock = 1_700_000_000_000;
  const attempt = (xff: string, candidate: string) =>
    request(run.port, {
      method: "POST",
      path: "/api/login",
      headers: { "content-type": "application/json", origin: `http://127.0.0.1:${run.port}`, "x-forwarded-for": xff },
      body: JSON.stringify({ token: candidate }),
    });
  try {
    Date.now = () => clock;
    const keyA = "203.0.113.1, 198.51.100.7";
    for (let i = 0; i < 5; i++) {
      const r = await attempt(keyA, "0".repeat(64));
      assert.equal(r.status, 401, `failure ${i + 1}: ${r.body}`);
    }
    const blocked = await attempt(keyA, "0".repeat(64));
    assert.equal(blocked.status, 429, blocked.body);
    assert.deepEqual(JSON.parse(blocked.body), { ok: false, error: "too many attempts" });
    const retry = Number(blocked.headers["retry-after"]);
    assert.ok(Number.isInteger(retry) && retry >= 1 && retry <= 60, `Retry-After ${blocked.headers["retry-after"]}`);
    // A full bucket blocks even the correct token until the window passes.
    assert.equal((await attempt(keyA, token)).status, 429);

    // Only the first X-Forwarded-For hop is the key: a different first hop is independent.
    const other = await attempt("203.0.113.2, 198.51.100.7", token);
    assert.equal(other.status, 200, other.body);

    clock += 60_001;
    const after = await attempt(keyA, token);
    assert.equal(after.status, 200, after.body);
  } finally {
    Date.now = realNow;
    await run.close();
  }
});

test("login failures use the peer IP when trustProxy is off even if X-Forwarded-For changes", async () => {
  const { relay } = tmpRelay();
  const run = await start(relay, { auth: "token" });
  const token = run.server.token();
  try {
    for (let i = 0; i < 5; i++) {
      const r = await request(run.port, {
        method: "POST",
        path: "/api/login",
        headers: { "content-type": "application/json", origin: `http://127.0.0.1:${run.port}`, "x-forwarded-for": `203.0.113.${i + 1}` },
        body: JSON.stringify({ token: "0".repeat(64) }),
      });
      assert.equal(r.status, 401, `failure ${i + 1}: ${r.body}`);
    }
    const blocked = await request(run.port, {
      method: "POST",
      path: "/api/login",
      headers: { "content-type": "application/json", origin: `http://127.0.0.1:${run.port}`, "x-forwarded-for": "203.0.113.99" },
      body: JSON.stringify({ token }),
    });
    assert.equal(blocked.status, 429, blocked.body);
  } finally {
    await run.close();
  }
});

test("the EventSource route is gated by the same token", async () => {
  const { relay } = tmpRelay();
  const run = await start(relay, { auth: "token" });
  try {
    assert.equal((await request(run.port, { path: "/api/events" })).status, 401);
    const token = run.server.token();
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: run.port, path: "/api/events", headers: { cookie: `agent_relay_web=${token}` } },
        (res) => {
          res.on("error", () => {});
          resolve(res.statusCode ?? 0);
          res.destroy();
        },
      );
      req.on("error", (e) => reject(e));
      req.end();
    });
    assert.equal(status, 200);
  } finally {
    await run.close();
  }
});

test("auth=auto exempts only loopback peer + loopback Host + no forwarded headers", async () => {
  const { relay } = tmpRelay();
  const run = await start(relay, { allowHosts: ["chat.example", "other.example:9999"] });
  const port = run.port;
  try {
    assert.equal((await request(port, { path: "/api/health" })).status, 200);
    assert.equal((await request(port, { path: "/api/health", headers: { host: `localhost:${port}` } })).status, 200);
    const named = await request(port, { path: "/api/health", headers: { host: `chat.example:${port}` } });
    assert.equal(named.status, 401, named.body);
    const forwarded = await request(port, { path: "/api/health", headers: { host: `localhost:${port}`, "x-forwarded-for": "203.0.113.9" } });
    assert.equal(forwarded.status, 401, forwarded.body);
    const fwd = await request(port, { path: "/api/health", headers: { host: `localhost:${port}`, forwarded: "for=203.0.113.9" } });
    assert.equal(fwd.status, 401, fwd.body);
    // The real token still works through a proxy with a non-loopback Host.
    const token = run.server.token();
    const ok = await request(port, {
      path: "/api/health",
      headers: { host: `chat.example:${port}`, "x-forwarded-for": "203.0.113.9", cookie: `agent_relay_web=${token}` },
    });
    assert.equal(ok.status, 200, ok.body);
  } finally {
    await run.close();
  }
});

test("an allow-host entry answers as name and name:port, and nothing else", async () => {
  const { relay } = tmpRelay();
  const run = await start(relay, { allowHosts: ["chat.example"], auth: "none" });
  try {
    for (const host of ["chat.example", `chat.example:${run.port}`, `other.test`.replace("other.test", "127.0.0.1") + `:${run.port}`]) {
      const r = await request(run.port, { path: "/api/health", headers: { host } });
      assert.equal(r.status, 200, `${host}: ${r.body}`);
    }
    assert.equal((await request(run.port, { path: "/api/health", headers: { host: "chat.example:1234" } })).status, 403);
    assert.equal((await request(run.port, { path: "/api/health", headers: { host: "evil.example" } })).status, 403);
  } finally {
    await run.close();
  }
});

test("https origins need trustProxy, a loopback peer and X-Forwarded-Proto: https", async () => {
  const { relay } = tmpRelay();
  const plain = await start(relay, { auth: "none" });
  try {
    const r = await request(plain.port, {
      method: "POST",
      path: "/api/nope",
      headers: { "content-type": "application/json", origin: `https://127.0.0.1:${plain.port}`, "x-forwarded-proto": "https" },
      body: "{}",
    });
    assert.equal(r.status, 403);
  } finally {
    await plain.close();
  }
  const proxied = await start(relay, { auth: "none", trustProxy: true, allowHosts: ["chat.example"] });
  try {
    const https = `https://127.0.0.1:${proxied.port}`;
    const withProto = await request(proxied.port, {
      method: "POST",
      path: "/api/nope",
      headers: { "content-type": "application/json", origin: https, "x-forwarded-proto": "https" },
      body: "{}",
    });
    assert.equal(withProto.status, 404, withProto.body);
    const noProto = await request(proxied.port, {
      method: "POST",
      path: "/api/nope",
      headers: { "content-type": "application/json", origin: https },
      body: "{}",
    });
    assert.equal(noProto.status, 403);
    const httpNamed = await request(proxied.port, {
      method: "POST",
      path: "/api/nope",
      headers: { "content-type": "application/json", origin: `http://chat.example:${proxied.port}` },
      body: "{}",
    });
    assert.equal(httpNamed.status, 404, httpNamed.body);
    const httpsNamed = await request(proxied.port, {
      method: "POST",
      path: "/api/nope",
      headers: { "content-type": "application/json", origin: `https://chat.example:${proxied.port}`, "x-forwarded-proto": "https" },
      body: "{}",
    });
    assert.equal(httpsNamed.status, 404, httpsNamed.body);
    // A proxy on 443/80 sends the bare allow-host name as Origin.
    const bareNamed = await request(proxied.port, {
      method: "POST",
      path: "/api/nope",
      headers: { "content-type": "application/json", origin: "https://chat.example", "x-forwarded-proto": "https" },
      body: "{}",
    });
    assert.equal(bareNamed.status, 404, bareNamed.body);
    const bareHttp = await request(proxied.port, {
      method: "POST",
      path: "/api/nope",
      headers: { "content-type": "application/json", origin: "http://chat.example" },
      body: "{}",
    });
    assert.equal(bareHttp.status, 404, bareHttp.body);
  } finally {
    await proxied.close();
  }
});

test("login cookie is Secure only on effective https via a trusted loopback proxy", async () => {
  const { relay } = tmpRelay();
  const run = await start(relay, { auth: "token", trustProxy: true });
  try {
    const token = run.server.token();
    const https = await request(run.port, {
      method: "POST",
      path: "/api/login",
      headers: {
        "content-type": "application/json",
        origin: `https://127.0.0.1:${run.port}`,
        "x-forwarded-proto": "https",
        host: `127.0.0.1:${run.port}`,
      },
      body: JSON.stringify({ token }),
    });
    assert.equal(https.status, 200, https.body);
    assert.match(String(https.headers["set-cookie"]), /; Secure/);
    const http = await writeJson(run.port, "/api/login", { token });
    assert.equal(http.status, 200, http.body);
    assert.ok(!/; Secure/.test(String(http.headers["set-cookie"])));
  } finally {
    await run.close();
  }
});

test("auth=none refuses a non-loopback listen", async () => {
  const { relay } = tmpRelay();
  const port = await freePort();
  assert.equal(await main(["--host", "0.0.0.0", "--allow-host", "chat.example", "--auth", "none", "--port", String(port)]), 2);
  const opts = parseOptions(["--host", "0.0.0.0", "--allow-host", "chat.example", "--auth", "none", "--port", String(port)], {});
  const server = new WebServer({ ...opts, exitWhenIdle: false }, relay);
  await assert.rejects(() => server.listen(), /auth=none/);
});


test("an existing web-token with loose permissions is tightened to 0600", async () => {
  const { relay } = tmpRelay();
  fs.mkdirSync(relay.stateDir, { recursive: true });
  const file = path.join(relay.stateDir, "web-token");
  const token = "a".repeat(64);
  fs.writeFileSync(file, `${token}\n`);
  fs.chmodSync(file, 0o644);
  const run = await start(relay, { auth: "token" });
  try {
    assert.equal(run.server.token(), token);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(file, "utf8").trim(), token);
  } finally {
    await run.close();
  }
});

test("auth=token refuses to listen when web-token cannot be persisted", async () => {
  const { relay } = tmpRelay();
  fs.mkdirSync(path.join(relay.stateDir, "web-token"), { recursive: true });
  const port = await freePort();
  const errors: string[] = [];
  const originalWrite = process.stderr.write;
  (process.stderr as any).write = (chunk: unknown) => (errors.push(String(chunk)), true);
  let server: WebServer | undefined;
  try {
    server = new WebServer({ port, host: "127.0.0.1", allowHosts: [], auth: "token", graceMs: 60_000, idleMs: 50, exitWhenIdle: false }, relay);
    await assert.rejects(() => server!.listen(), /web-token/);
    assert.match(errors.join(""), /web-token/);
    await assert.rejects(() => request(port, { path: "/api/health" }));
  } finally {
    (process.stderr as any).write = originalWrite;
    await server?.close();
  }
});

test("auth=none and exempt-only auto still listen when web-token cannot be persisted", async () => {
  for (const auth of ["none", "auto"] as const) {
    const { relay } = tmpRelay();
    fs.mkdirSync(path.join(relay.stateDir, "web-token"), { recursive: true });
    const run = await start(relay, { auth });
    try {
      assert.equal((await request(run.port, { path: "/api/health" })).status, 200);
    } finally {
      await run.close();
    }
  }
});

test("loopbackHost accepts bracketed IPv6 listen addresses", () => {
  assert.equal(loopbackHost("::1"), true);
  assert.equal(loopbackHost("[::1]"), true);
  assert.equal(loopbackHost("[::2]"), false);
  const port = 0;
  const opts = parseOptions(["--host", "[::1]", "--port", String(port)], {});
  assert.equal(opts.host, "[::1]");
  assert.equal(loopbackHost(opts.host), true);
});

test("an allow-host entry on 443/80 also accepts the bare Host and default-port Origins", async () => {
  const { relay } = tmpRelay();
  const run = await start(relay, { allowHosts: ["chat.example:443", "plain.example:80"], auth: "none", trustProxy: true });
  try {
    for (const host of ["chat.example", "plain.example", "chat.example:443", "plain.example:80"]) {
      const r = await request(run.port, { path: "/api/health", headers: { host } });
      assert.equal(r.status, 200, `${host}: ${r.body}`);
    }
    const post = (origin: string, forwarded = false) =>
      request(run.port, {
        method: "POST",
        path: "/api/nope",
        headers: { "content-type": "application/json", origin, ...(forwarded ? { "x-forwarded-proto": "https" } : {}) },
        body: "{}",
      });
    assert.equal((await post("https://chat.example", true)).status, 404);
    assert.equal((await post("http://chat.example")).status, 404);
    assert.equal((await post("http://plain.example")).status, 404);
    assert.equal((await post("https://plain.example", true)).status, 404);
  } finally {
    await run.close();
  }
});


test("bracketed loopback listen host is normalised before binding", async () => {
  const { relay } = tmpRelay();
  const run = await start(relay, { host: "[127.0.0.1]", auth: "none" });
  try {
    assert.equal((await request(run.port, { path: "/api/health" })).status, 200);
  } finally {
    await run.close();
  }
});
