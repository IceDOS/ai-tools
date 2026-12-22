// Deterministic, offline relay for the web UI gates (plan step S0).
//
// Everything here is fake: no tmux, no systemd, no real pids, no user state. The fixture builds a
// Relay in a mkdtemp root, seeds two groups through the same core APIs the CLI uses, and serves
// web/dist through WebServer.handle() on a loopback port. The one route it adds, POST
// /__fixture/send, is loopback-only and exists so a gate can make an *agent* speak (the UI's
// /api/send always speaks as the human).
//
//   nix-shell -p bun --run "cd src && bun tests/ui-fixture.ts --port 7821"
//   nix-shell -p bun --run "cd src && bun tests/ui-fixture.ts --port 7821 --keep-root"
//
// It prints one line starting with "FIXTURE " holding the base URL, group ids, agent ids and the
// upload URL, then stays up until SIGINT/SIGTERM. The temp root is removed on the way out unless
// --keep-root or --root <dir> was given. Set AGENT_RELAY_FIXTURE_STDIN_EOF=1 to also exit on EOF
// (off by default: a launcher with stdin on /dev/null would otherwise exit immediately).
process.env.AGENT_RELAY_NO_WEB = "1";

import { HUMAN_ID, Relay, type Kind } from "../core.ts";
import { WebServer } from "../web-server.ts";

const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const os = process.getBuiltinModule("node:os") as typeof import("node:os");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");
const http = process.getBuiltinModule("node:http") as typeof import("node:http");

const DEFAULT_PORT = 7821;
const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const FORWARD_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"];
const MAX_CONTROL_BODY = 64 << 10;
// A real 320x180 PNG (gradient with a dark border), so thumbnails and the gallery show something.
function makePng(width: number, height: number): Buffer {
  const zlib = process.getBuiltinModule("node:zlib") as typeof import("node:zlib");
  const crcTable = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c;
  }
  const crc32 = (buf: Buffer): number => {
    let c = -1;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x++) {
      const edge = x < 6 || y < 6 || x >= width - 6 || y >= height - 6;
      row[1 + x * 3] = edge ? 30 : Math.round((x / width) * 200 + 40);
      row[2 + x * 3] = edge ? 30 : Math.round((y / height) * 160 + 60);
      row[3 + x * 3] = edge ? 30 : 210;
    }
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// A dark Stylix-like scheme, so the fixture exercises the same theme path as the user's machine.
const STYLIX_THEME = {
  polarity: "dark",
  colors: {
    base00: "#1e1e2e", base01: "#181825", base02: "#313244", base03: "#45475a",
    base04: "#585b70", base05: "#cdd6f4", base06: "#f5e0dc", base07: "#b4befe",
    base08: "#f38ba8", base09: "#fab387", base0A: "#f9e2af", base0B: "#a6e3a1",
    base0C: "#94e2d5", base0D: "#89b4fa", base0E: "#cba6f7", base0F: "#f2cdcd",
  },
  fonts: { sans: "Noto Sans", mono: "Noto Sans Mono" },
};

function argvValue(argv: string[], name: string): string | undefined {
  const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  if (hit.includes("=")) return hit.slice(hit.indexOf("=") + 1);
  const i = argv.indexOf(hit);
  return argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : "true";
}

function json(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
}

// A pid the kernel does not currently use, so a recorded start time can never match a real process.
function freePid(taken: Set<number>): number {
  for (let pid = 4_000_001; pid < 4_100_000; pid++) {
    if (taken.has(pid)) continue;
    if (!fs.existsSync(`/proc/${pid}`)) {
      taken.add(pid);
      return pid;
    }
  }
  throw new Error("no free pid");
}

function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_CONTROL_BODY) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const parsed: unknown = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        resolve(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {});
      } catch {
        reject(new Error("body is not JSON"));
      }
    });
    req.on("error", reject);
  });
}

interface Fixture {
  base: string;
  port: number;
  root: string;
  dist: string;
  group: string;
  group2: string;
  channel: string;
  agents: Record<string, string>;
  upload: string;
}

async function main(argv: string[]): Promise<void> {
  const port = Number(argvValue(argv, "port") ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) throw new Error(`invalid --port`);
  if (port === 7810) throw new Error("7821 is the fixture port; 7810 is the live relay and must not be touched");

  const givenRoot = argvValue(argv, "root");
  const keepRoot = argv.includes("--keep-root") || !!givenRoot;
  const root = givenRoot
    ? path.resolve(givenRoot)
    : fs.mkdtempSync(path.join(os.tmpdir(), "relay-ui-fixture-"));
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  // Register cleanup before anything can throw, so a failed start does not leak the root.
  process.on("exit", () => {
    if (!keepRoot) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {}
    }
  });
  const stateDir = path.join(root, "state");
  // Read config from an empty home: the fixture must not depend on (or read) the user's config.
  const home = path.join(root, "home");
  fs.mkdirSync(path.join(home, ".config"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(home, ".local", "state"), { recursive: true, mode: 0o700 });
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  process.env.XDG_STATE_HOME = path.join(home, ".local", "state");
  process.env.XDG_RUNTIME_DIR = path.join(home, "run");
  fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 });
  process.env.AGENT_RELAY_ROOT = path.join(root, "relay");
  if (!argv.includes("--no-theme")) {
    fs.mkdirSync(path.join(process.env.XDG_CONFIG_HOME, "agent-relay"), { recursive: true });
    fs.writeFileSync(
      path.join(process.env.XDG_CONFIG_HOME, "agent-relay", "config.json"),
      JSON.stringify({ theme: STYLIX_THEME }, null, 2),
    );
  }
  process.env.AGENT_RELAY_STATE = stateDir;

  const dist = path.resolve(argvValue(argv, "dist") ?? path.join(import.meta.dirname, "..", "..", "web", "dist"));
  if (!fs.existsSync(path.join(dist, "index.html"))) {
    throw new Error(`no web build at ${dist}: run "bun run build" in web/ first`);
  }

  const pids = new Set<number>();
  const relay = new Relay({
    root,
    stateDir,
    isAlive: (pid) => pids.has(pid),
    ancestorsOf: (pid) => [pid],
    webStart: () => {},
  });

  const AGENTS: { id: string; kind: Kind; name: string; agent?: Record<string, unknown> }[] = [
    { id: "a0001", kind: "claude", name: "Planner", agent: { model: "fixture-model", effort: "high" } },
    { id: "a0002", kind: "pi", name: "Inventory", agent: { model: "fixture-model" } },
    { id: "a0003", kind: "pi", name: "HeroUI" },
    { id: "a0004", kind: "pi", name: "Layout" },
    { id: "a0005", kind: "pi", name: "QA" },
    { id: "a0006", kind: "script", name: "Script" },
    { id: "a0007", kind: "pi", name: "Gone Agent" },
  ];
  for (const a of AGENTS) {
    relay.register({ kind: a.kind, pid: freePid(pids), cwd: root, id: a.id, name: a.name, agent: a.agent ?? {} });
  }

  const ID = Object.fromEntries(AGENTS.map((a) => [a.name.replace(/[^a-z]+/gi, "").toLowerCase(), a.id]));
  // Two groups: one named and explicit (what the UI creates), one unnamed from link() (what agents make).
  // The named group is created first so it sorts first in /api/groups and is the UI's default view.
  const group = relay.createGroup(HUMAN_ID, "fixture-group");
  const linkedGroup = relay.link("a0003", "a0005");
  for (const a of AGENTS) relay.addToGroup(group.id, a.id);
  relay.createChannel(group.id, "design", { group: group.id, members: ["a0001", "a0005"] });
  relay.ban(group.id, "a0006", "design");
  relay.pause("a0004");
  relay.deleteAgent("a0007", { kill: false });

  const say = (from: string, to: string, text: string, opts: Record<string, unknown> = {}) =>
    relay.send(from, to, text, undefined, opts);
  const human = (to: string, text: string, opts: Record<string, unknown> = {}) =>
    relay.sendHuman(group.id, to, text, opts);

  // #all: enough lines for a scroll, two author runs, one user message with expectsReply.
  human("all", "Fixture group is up. Everything here is fake: no tmux, no real agents.");
  say("a0001", "#all@fixture-group", "Planner here. Seeded message one in #all.");
  say("a0001", "#all@fixture-group", "Planner again inside the run window, so this row is a continuation.");
  say("a0002", "#all@fixture-group", "Inventory: a different author breaks the run.");
  say("a0005", "#all@fixture-group", "QA in #all.");
  human("all", "Please reply to this one; it carries expectsReply.", { expectsReply: true });
  say("a0001", "#all@fixture-group", "Planner after the user's message.");
  say("a0002", "#all@fixture-group", "Inventory again, still in #all.");
  human("all", "Second user message.");
  say("a0005", "#all@fixture-group", "QA again.");
  say("a0003", "#all@fixture-group", "HeroUI in #all, from the unnamed group too.");
  relay.appendEvent(group.id, "all", { event: "join", id: "a0002", kind: "pi", name: "Inventory", reason: "joined" });

  // #design: a channel with a subset of members, so "add to channel" has candidates.
  say("a0005", "#design@fixture-group", "QA in #design.");
  say("a0001", "#design@fixture-group", "Planner in #design.");

  // Threads: one agent-agent DM and one with the user, the latter carrying expectsReply.
  say("a0001", "a0005", "DM between Planner and QA.");
  say("a0005", "a0001", "Reply in the Planner/QA DM.");
  say("a0001", "human", "Planner to you: this thread belongs in With you.", { expectsReply: true });
  human("a0001", "User reply in the DM with Planner.");

  const web = new WebServer(
    {
      port,
      host: "127.0.0.1",
      allowHosts: [],
      graceMs: 60_000,
      idleMs: 5_000,
      exitWhenIdle: false,
      dist,
      spawnImpl: (_relay, input) => ({
        id: "a00ff",
        session: "fixture",
        attach: "tmux attach -t fixture",
        agent: input.agent,
        cwd: input.cwd,
        argv: [],
      }),
      spawnOptionsImpl: () => ({
        agents: [
          { id: "pi", label: "Pi" },
          { id: "claude", label: "Claude" },
        ],
        cwd: root,
      }),
    },
    relay,
  );

  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  const control = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const peer = req.socket.remoteAddress ?? "";
    if (!LOOPBACK_PEERS.has(peer)) return json(res, 403, { ok: false, error: "fixture control is loopback-only" });
    const forwarded = FORWARD_HEADERS.filter((h) => req.headers[h]);
    if (forwarded.length) return json(res, 403, { ok: false, error: `fixture control refuses ${forwarded.join(", ")}` });
    if (!hosts.includes((req.headers.host ?? "").toLowerCase())) {
      return json(res, 403, { ok: false, error: "fixture control: host not allowed" });
    }
    if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      return json(res, 415, { ok: false, error: "fixture control needs content-type: application/json" });
    }
    let body: Record<string, unknown>;
    try {
      body = await readBody(req);
    } catch (err) {
      return json(res, 400, { ok: false, error: err instanceof Error ? err.message : "bad body" });
    }
    const from = typeof body.agent === "string" ? body.agent : "";
    const to = typeof body.to === "string" ? body.to : "";
    const text = typeof body.text === "string" ? body.text : "";
    if (!AGENTS.some((a) => a.id === from)) return json(res, 400, { ok: false, error: `unknown fixture agent "${from}"` });
    if (!to) return json(res, 400, { ok: false, error: "to is required" });
    if (!text.trim()) return json(res, 400, { ok: false, error: "text is required" });
    try {
      const result = relay.send(from, to, text, undefined, {
        ...(body.expectsReply === true ? { expectsReply: true } : {}),
        ...(typeof body.inReplyTo === "string" ? { inReplyTo: body.inReplyTo } : {}),
      });
      json(res, 200, { ok: true, result });
    } catch (err) {
      json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };

  const server = http.createServer((req, res) => {
    const p = (req.url ?? "/").split("?")[0];
    if (req.method === "POST" && p === "/__fixture/send") {
      void control(req, res);
      return;
    }
    void web.handle(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  // Production starts these in listen(); the fixture owns its own http server, so start them here.
  (web as unknown as { watchDirs: () => void }).watchDirs();

  const base = `http://127.0.0.1:${port}`;
  // Upload through the real route (the write guard needs an Origin; the browser sends one too).
  const pngRes = await fetch(`${base}/api/upload?name=shot.png`, {
    method: "POST",
    headers: { origin: base, "content-type": "image/png" },
    body: makePng(320, 180),
  });
  if (!pngRes.ok) throw new Error(`fixture upload failed: ${pngRes.status} ${await pngRes.text()}`);
  const uploaded = (await pngRes.json()) as { path: string; url: string };
  human("all", `Screenshot below\n[image: ${uploaded.path}]`);

  const info: Fixture = {
    base,
    port,
    root,
    dist,
    group: group.id,
    group2: linkedGroup.id,
    channel: "design",
    agents: ID,
    upload: uploaded.url,
  };
  process.stdout.write(`FIXTURE ${JSON.stringify(info)}\n`);

  let closing = false;
  const stop = async (code: number): Promise<void> => {
    if (closing) return;
    closing = true;
    try {
      server.closeAllConnections();
    } catch {}
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      await web.close();
    } catch {}
    if (!keepRoot) fs.rmSync(root, { recursive: true, force: true });
    process.exit(code);
  };
  process.on("SIGINT", () => void stop(0));
  process.on("SIGTERM", () => void stop(0));
  if (process.env.AGENT_RELAY_FIXTURE_STDIN_EOF === "1") {
    process.stdin.resume();
    process.stdin.on("end", () => void stop(0));
    process.stdin.on("close", () => void stop(0));
  }
}

main(process.argv.slice(2)).catch((err: unknown) => {
  process.stderr.write(`agent-relay ui-fixture: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
