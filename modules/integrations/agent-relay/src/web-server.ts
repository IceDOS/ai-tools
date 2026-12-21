import { HUMAN_ID, ID_RE, Relay, RelayError, type ChatThread, type DeleteResult, type Group, type HistoryMessage, type Receipt } from "./core.ts";
import { buildCard, cardSources } from "./card.ts";
import { spawn, spawnOptions, type SpawnInput, type SpawnOptions, type SpawnResult } from "./spawn.ts";

const http = process.getBuiltinModule("node:http") as typeof import("node:http");
const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");
const crypto = process.getBuiltinModule("node:crypto") as typeof import("node:crypto");

// Track A is adding these to core.ts in parallel; everything is feature-detected until they land.
interface CoreExtras {
  channels?: (gid: string) => ChannelFile[];
  threads?: (gid: string) => ChatThread[];
  history?: (gid: string, q: Record<string, unknown>) => unknown;
  createChannel?: (selfId: string, name: string) => unknown;
  deleteChannel?: (gid: string, name: string) => void;
  joinChannel?: (selfId: string, name: string) => unknown;
  leaveChannel?: (selfId: string, name: string) => void;
  kick?: (gid: string, id: string, channel?: string) => void;
  ban?: (gid: string, id: string, channel?: string) => void;
  unban?: (gid: string, id: string, channel?: string) => void;
  pause?: (id: string) => void;
  resume?: (id: string) => void;
  deleteAgent?: (id: string, o?: { kill?: boolean }) => DeleteResult;
  createGroup?: (by: string, name?: string) => unknown;
  renameGroup?: (ref: string, name: string) => unknown;
  deleteGroup?: (ref: string) => void;
  addToGroup?: (ref: string, id: string) => unknown;
}

export interface ChannelFile {
  name: string;
  group: string;
  members: string[];
  banned: string[];
  createdBy?: string;
  created?: string;
}

export interface GoneRecord {
  id: string;
  kind?: string;
  name?: string;
  group?: string;
  // A7 makes membership a list, so a gone agent can name every group it was in.
  groups?: string[];
  reason?: string;
  at?: string;
}

// A7's Group fields; the web only needs them to label and keep-alive a group.
export interface GroupMeta {
  name?: string;
  created?: number;
  createdBy?: string;
  // Present only on groups someone created; those survive being empty.
  explicit?: boolean;
  emptySince?: number;
}

export interface RosterEntry {
  id: string;
  kind: string;
  name: string | null;
  cwd: string;
  groups: string[];
  paused: boolean;
}

// B's spawn.ts is the only thing that knows how to start an agent; the web only validates input.
export interface SpawnSeam {
  spawn: (relay: Relay, input: SpawnInput, opts?: SpawnOptions) => SpawnResult;
  spawnOptions: (opts?: { configPath?: string; env?: Record<string, string | undefined> }) => { agents: { id: string; label: string }[]; cwd: string };
}

export interface WebOptions {
  port: number;
  host: string;
  // Extra Host names to answer to, for a bind that is not loopback.
  allowHosts: string[];
  graceMs: number;
  idleMs: number;
  exitWhenIdle: boolean;
  dist?: string;
  // Test seams for the spawn routes; production calls track B's spawn.ts directly.
  spawnImpl?: SpawnSeam["spawn"];
  spawnOptionsImpl?: SpawnSeam["spawnOptions"];
  spawnOpts?: SpawnOptions;
}

export function loopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

const CORE_METHODS = [
  "channels",
  "history",
  "createChannel",
  "deleteChannel",
  "joinChannel",
  "kick",
  "ban",
  "unban",
  "pause",
  "resume",
  "threads",
  "deleteAgent",
  "createGroup",
  "renameGroup",
  "deleteGroup",
  "addToGroup",
];

const MAX_BODY = 1 << 20;
const MAX_CLIENTS = 32;
const DM_ID_RE = /^[0-9a-f]{5}$/;
// Spawn is a trust boundary: the agent name and the prompt are bounded here, not only in spawn.ts.
const AGENT_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const MAX_PROMPT = 8000;
const MAX_UPLOAD = 25 << 20;
const UPLOAD_DIR_RE = /^[0-9a-f]{16}$/;
// Only raster images render inline; anything else (svg included) downloads, so it cannot run script.
const INLINE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

// Agents read the file by this name, so keep it plain: no dirs, no leading dot, bounded length.
export function uploadName(raw: string): string {
  const base = path.basename(raw.replace(/\\/g, "/")).replace(/[^\w.\- ]+/g, "_").trim().slice(-100);
  return !base || base.startsWith(".") ? `file${base}` : base;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

// An explicit group is one someone created; only core sets this, so the web never guesses.
export function explicitGroup(g: Group & GroupMeta): boolean {
  return g.explicit === true;
}

// Group names are what the user typed: trimmed here, then validated by core so the pattern,
// the gid-lookalike rule and the error text have a single owner (core.ts Relay.groupName).
export function groupName(v: unknown, required = false): string | undefined {
  if (v === undefined || v === null || v === "") {
    if (required) throw new HttpError(400, "name is required");
    return undefined;
  }
  if (typeof v !== "string") throw new HttpError(400, "name must be a string");
  const name = v.trim();
  if (!name) {
    if (required) throw new HttpError(400, "name is required");
    return undefined;
  }
  // core owns the rule; its RelayError is mapped to a 400 at the request boundary.
  return Relay.groupName(name);
}

function arg(argv: string[], name: string): string | undefined {
  const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  if (hit.includes("=")) return hit.slice(hit.indexOf("=") + 1);
  const i = argv.indexOf(hit);
  return argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : "true";
}

function readUserConfig(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> | undefined {
  const base = env.XDG_CONFIG_HOME ?? path.join(env.HOME ?? "", ".config");
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(base, "agent-relay", "config.json"), "utf8"));
    return isObject(cfg) ? cfg : undefined;
  } catch {
    return undefined;
  }
}

// The system theme (stylix) the Nix module writes; null keeps the UI's own light/dark toggle.
export function readTheme(env: NodeJS.ProcessEnv = process.env): unknown {
  const theme = readUserConfig(env)?.theme;
  return isObject(theme) && isObject(theme.colors) ? theme : null;
}

function configuredPort(env: NodeJS.ProcessEnv): number {
  const fromEnv = Number(env.AGENT_RELAY_WEB_PORT);
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv;
  try {
    const cfg = readUserConfig(env) as { web?: { port?: unknown } } | undefined;
    const port = Number(cfg?.web?.port);
    if (Number.isInteger(port) && port > 0) return port;
  } catch {}
  return 7810;
}

export function parseOptions(argv: string[], env: NodeJS.ProcessEnv = process.env): WebOptions {
  const port = Number(arg(argv, "port") ?? configuredPort(env));
  const grace = Number(arg(argv, "grace-ms") ?? env.AGENT_RELAY_WEB_GRACE_MS ?? 60_000);
  const idle = Number(arg(argv, "idle-ms") ?? 5_000);
  return {
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 7810,
    host: arg(argv, "host") ?? "127.0.0.1",
    allowHosts: (arg(argv, "allow-host") ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    graceMs: Number.isInteger(grace) && grace >= 0 ? grace : 60_000,
    idleMs: Number.isInteger(idle) && idle >= 50 ? idle : 5_000,
    exitWhenIdle: (arg(argv, "no-exit") ?? env.AGENT_RELAY_WEB_EXIT) !== "0" && !argv.includes("--no-exit"),
    dist: arg(argv, "web-dir") ?? env.AGENT_RELAY_WEB_DIST,
  };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function realpath(file: string): string | undefined {
  try {
    return fs.realpathSync(file);
  } catch {
    return undefined;
  }
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}


export interface MessageItem {
  type: "message";
  id: string;
  short?: string;
  ts: string;
  from: { id: string; kind?: string; name?: string };
  to?: string;
  channel?: string;
  text: string;
  targets?: string[];
  inReplyTo?: string;
  state?: string;
  receipts?: Receipt[];
}

export interface EventItem {
  type: "event";
  event: string;
  id: string;
  kind?: string;
  name?: string;
  reason?: string;
  ts?: string;
}

export type HistoryItem = MessageItem | EventItem;

// One shape for history lines: A's history() and the raw JSONL use the same file format.
export function normalizeHistory(line: unknown): HistoryItem | undefined {
  if (!isObject(line)) return undefined;
  if (typeof line.event === "string") {
    return {
      type: "event",
      event: line.event,
      id: String(line.id ?? ""),
      ...(typeof line.kind === "string" ? { kind: line.kind } : {}),
      ...(typeof line.name === "string" ? { name: line.name } : {}),
      ...(typeof line.reason === "string" ? { reason: line.reason } : {}),
      ...(typeof line.ts === "string" ? { ts: line.ts } : {}),
    };
  }
  if (typeof line.text !== "string") return undefined;
  const from = isObject(line.from) ? line.from : typeof line.from === "string" ? { id: line.from } : {};
  return {
    type: "message",
    id: String(line.id ?? ""),
    ...(typeof line.short === "string" ? { short: line.short } : {}),
    ts: typeof line.ts === "string" ? line.ts : "",
    from: {
      id: String(from.id ?? ""),
      ...(typeof from.kind === "string" ? { kind: from.kind } : {}),
      ...(typeof from.name === "string" ? { name: from.name } : {}),
    },
    ...(typeof line.to === "string" ? { to: line.to } : {}),
    ...(typeof line.channel === "string" ? { channel: line.channel } : {}),
    text: line.text,
    ...(Array.isArray(line.targets) ? { targets: line.targets.map(String) } : {}),
    ...(typeof line.inReplyTo === "string" ? { inReplyTo: line.inReplyTo } : {}),
    ...(line.expectsReply === true ? { expectsReply: true } : {}),
    ...(typeof line.state === "string" ? { state: line.state } : {}),
  };
}

export class WebServer {
  readonly relay: Relay;
  readonly opts: WebOptions;
  readonly startedAt = new Date().toISOString();
  private readonly clients = new Set<http.ServerResponse>();
  private readonly watchers: fs.FSWatcher[] = [];
  private readonly timers: NodeJS.Timeout[] = [];
  private server?: http.Server;
  private rev = 0;
  private idleSince = 0;
  private closing = false;

  constructor(opts: WebOptions, relay: Relay = new Relay()) {
    this.opts = opts;
    this.relay = relay;
  }

  get core(): Relay & CoreExtras {
    return this.relay as Relay & CoreExtras;
  }

  pendingMethods(): string[] {
    return CORE_METHODS.filter((m) => typeof (this.core as unknown as Record<string, unknown>)[m] !== "function");
  }

  // ---- state readers: files first, so the UI works before A's history lands ----

  moderation(): { paused: Set<string>; banned: Record<string, string[]> } {
    const raw = this.relay.moderation();
    return { paused: new Set(raw.paused), banned: raw.banned };
  }

  gone(): GoneRecord[] {
    return this.relay.goneList();
  }

  // core channels() already synthesizes the implicit #all from the group.
  channels(gid: string): ChannelFile[] {
    const list = this.relay.channels(gid);
    return Array.isArray(list) ? list.filter((c) => c && typeof c.name === "string") : [];
  }

  history(gid: string, q: { channel?: string; dm?: string[]; before?: string; limit: number }): { items: HistoryItem[]; source: string } {
    // Core owns the dm file name and its ids; the server never joins a path from a request.
    const res = this.need("history")(gid, {
      ...(q.channel ? { channel: q.channel } : {}),
      ...(q.dm ? { dm: q.dm } : {}),
      ...(q.before ? { before: q.before } : {}),
      limit: q.limit,
    });
    const list = Array.isArray(res) ? res : isObject(res) && Array.isArray(res.items) ? res.items : [];
    const items = list.map(normalizeHistory).filter((x): x is HistoryItem => !!x);
    const msgs = items.filter((x): x is MessageItem => x.type === "message" && !!x.targets?.length);
    const receipts = this.relay.receipts(msgs.map((m) => ({ from: { id: m.from.id }, targets: m.targets!, ts: m.ts }) as HistoryMessage));
    msgs.forEach((m, i) => (m.receipts = receipts[i]));
    items.sort((a, b) => (a.ts ?? "").localeCompare(b.ts ?? ""));
    return { items: items.slice(-q.limit), source: "core" };
  }

  // Every dm thread of the group, so the sidebar can list threads the user is not in.
  threads(gid: string): ChatThread[] {
    if (typeof this.core.threads !== "function") return [];
    const list = this.core.threads(gid);
    return Array.isArray(list) ? list.filter((t) => t && Array.isArray(t.participants)) : [];
  }

  groupsPayload() {
    const sessions = this.relay.sessions();
    const live = new Map(sessions.map((s) => [s.id, s]));
    const { paused } = this.moderation();
    const gone = this.gone();
    const groups = this.relay.groups().map((g: Group) => {
      const members = g.members.map((id) => {
        const s = live.get(id);
        const left = gone.find((x) => x.id === id);
        return s
          ? {
              id,
              kind: s.kind,
              name: s.name ?? null,
              about: typeof s.about === "string" && s.about ? s.about : null,
              busy: typeof s.agent?.busy === "boolean" ? (s.agent.busy as boolean) : null,
              cwd: s.cwd,
              paused: paused.has(id),
              banned: this.relay.isBanned(g.id, id),
              alive: true,
              started: s.started,
              reason: null,
            }
          : {
              id,
              kind: left?.kind ?? "unknown",
              name: left?.name ?? null,
              about: null,
              busy: null,
              cwd: null,
              paused: false,
              banned: this.relay.isBanned(g.id, id),
              alive: false,
              started: null,
              reason: left?.reason ?? "process exited",
            };
      });
      const meta = g as Group & GroupMeta;
      return {
        id: g.id,
        name: meta.name ?? null,
        created: meta.created ?? null,
        createdBy: meta.createdBy ?? null,
        explicit: explicitGroup(meta),
        emptySince: meta.emptySince ?? null,
        members,
        // Message count per channel, so the UI can tell unread from its own last-seen count.
        channels: this.channels(g.id).map((c) => ({
          ...c,
          count: this.relay.history(g.id, { channel: c.name, limit: 1000 }).filter((l) => "text" in l).length,
        })),
        // DMs are global now, so a group lists only threads one of its own agents is in.
        threads: this.threads(g.id).filter((t) => t.participants.some((id) => g.members.includes(id))),
        gone: gone
          .filter((x) => (x.group === g.id || (Array.isArray(x.groups) && x.groups.includes(g.id))) && !live.has(x.id))
          .map((x) => ({ ...x, banned: this.relay.isBanned(g.id, x.id) })),
      };
    });
    return { groups, roster: this.roster(), server: this.serverInfo() };
  }

  // Every live agent and the groups it is in: the add-agent picker needs agents from other groups.
  roster(): RosterEntry[] {
    const where = new Map<string, string[]>();
    for (const g of this.relay.groups()) {
      for (const id of g.members) where.set(id, [...(where.get(id) ?? []), g.id]);
    }
    const { paused } = this.moderation();
    return this.relay
      .sessions()
      .map((s) => ({
        id: s.id,
        kind: s.kind,
        name: s.name ?? null,
        cwd: s.cwd,
        groups: where.get(s.id) ?? [],
        paused: paused.has(s.id),
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  serverInfo() {
    return {
      pid: process.pid,
      port: this.opts.port,
      humanId: HUMAN_ID,
      dist: this.distDir() ?? null,
      pending: this.pendingMethods(),
      startedAt: this.startedAt,
      graceMs: this.opts.graceMs,
      exitWhenIdle: this.opts.exitWhenIdle,
    };
  }

  // The web UI speaks as core's virtual "human" sender: no session, no group membership.
  send(gid: string, to: string, text: string, expectsReply = false) {
    const target = to.trim();
    if (!target) throw new HttpError(400, "to is required");
    return this.relay.sendHuman(gid, target, text, expectsReply ? { expectsReply: true } : {});
  }

  // ---- moderation ----

  private need<K extends keyof CoreExtras>(name: K): NonNullable<CoreExtras[K]> {
    const fn = this.core[name];
    if (typeof fn !== "function") throw new HttpError(501, `${String(name)}() is pending in core (track A)`);
    // Methods are extracted from the relay, so they must stay bound to it.
    return (fn as (...args: unknown[]) => unknown).bind(this.core) as NonNullable<CoreExtras[K]>;
  }

  moderate(action: string, id: string, body: Record<string, unknown>) {
    const gid = typeof body.group === "string" ? body.group : this.relay.findGroupForMember(id)?.id;
    const channel = typeof body.channel === "string" && body.channel && body.channel !== "all" ? body.channel : undefined;
    switch (action) {
      case "pause":
        return this.need("pause")(id);
      case "resume":
        return this.need("resume")(id);
      case "kick":
        if (!gid) throw new HttpError(400, "group is required");
        return this.need("kick")(gid, id, channel);
      case "ban":
        if (!gid) throw new HttpError(400, "group is required");
        return this.need("ban")(gid, id, channel);
      case "unban":
        if (!gid) throw new HttpError(400, "group is required");
        return this.need("unban")(gid, id, channel);
      default:
        throw new HttpError(404, `unknown action ${action}`);
    }
  }

  // Core decides whether it could verify the process; the UI shows that instead of claiming a kill.
  removeAgent(id: string, body: Record<string, unknown>): DeleteResult {
    return this.need("deleteAgent")(id, { kill: body.kill !== false && body.kill !== "0" });
  }

  // ---- group management ----

  private groupOf(out: unknown): unknown {
    return typeof out === "string" ? { id: out } : (out ?? null);
  }

  // The web UI creates as the virtual human sender, so core does not add the human to the group.
  private createGroup(body: Record<string, unknown>) {
    const name = groupName(body.name);
    const group = this.need("createGroup")(HUMAN_ID, name);
    return { ok: true, group: this.groupOf(group) };
  }

  private renameGroup(ref: string, body: Record<string, unknown>) {
    if (!ref) throw new HttpError(400, "group is required");
    const name = groupName(body.name, true);
    const group = this.need("renameGroup")(ref, name);
    return { ok: true, group: this.groupOf(group) };
  }

  private deleteGroup(ref: string) {
    if (!ref) throw new HttpError(400, "group is required");
    this.need("deleteGroup")(ref);
    return { ok: true };
  }

  // Pull an existing live agent into this group; core still refuses a banned agent.
  private addMember(ref: string, body: Record<string, unknown>) {
    if (!ref) throw new HttpError(400, "group is required");
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!DM_ID_RE.test(id)) throw new HttpError(400, "id must be a 5-character agent id");
    const group = this.need("addToGroup")(ref, id);
    return { ok: true, group: this.groupOf(group) };
  }

  // ---- spawn (track B owns src/spawn.ts) ----

  // Tests swap either half; the default is track B's real module.
  private seam(): SpawnSeam {
    return {
      spawn: this.opts.spawnImpl ?? ((relay, input, opts) => spawn(relay, input, opts)),
      spawnOptions: this.opts.spawnOptionsImpl ?? ((opts) => spawnOptions(opts)),
    };
  }

  private spawnOptionsPayload() {
    const raw = (this.seam().spawnOptions(this.spawnOpts()) ?? {}) as { agents?: unknown; cwd?: unknown };
    const agents = Array.isArray(raw.agents)
      ? raw.agents
          .filter(isObject)
          .map((a) => ({ id: String(a.id ?? ""), label: String(a.label ?? a.id ?? "") }))
          .filter((a) => a.id)
      : [];
    const cwd = typeof raw.cwd === "string" && raw.cwd ? raw.cwd : process.cwd();
    return { agents, cwd };
  }

  // Spawn is a trust boundary: agent and cwd are checked here before core or tmux sees them.
  private spawnCwd(v: unknown): string {
    if (typeof v !== "string" || !v.trim()) throw new HttpError(400, "cwd is required");
    const cwd = v.trim();
    if (!path.isAbsolute(cwd)) throw new HttpError(400, "cwd must be an absolute path");
    const real = realpath(cwd);
    let dir = false;
    try {
      dir = !!real && fs.statSync(real).isDirectory();
    } catch {}
    if (!real || !dir) throw new HttpError(400, `cwd is not a directory: ${cwd}`);
    return real;
  }

  // spawn.ts reads the config path and env itself; a test seam may hand it its own.
  private spawnOpts(): SpawnOptions | undefined {
    return this.opts.spawnOpts;
  }

  private spawnAgent(body: Record<string, unknown>) {
    const group = typeof body.group === "string" ? body.group.trim() : "";
    if (!group) throw new HttpError(400, "group is required");
    const agent = typeof body.agent === "string" ? body.agent.trim() : "";
    if (!AGENT_RE.test(agent)) throw new HttpError(400, "agent must be a name from /api/spawn-options");
    const cwd = this.spawnCwd(body.cwd);
    const prompt = typeof body.prompt === "string" && body.prompt.trim() ? body.prompt : undefined;
    if (prompt && prompt.length > MAX_PROMPT) throw new HttpError(400, `prompt is longer than ${MAX_PROMPT} characters`);
    const name = groupName(body.name);
    const result = this.seam().spawn(this.relay, { group, agent, cwd, ...(prompt ? { prompt } : {}), ...(name ? { name } : {}) }, this.spawnOpts());
    return { ok: true, ...result };
  }

  // ---- http plumbing ----

  private json(res: http.ServerResponse, status: number, data: unknown): void {
    const body = JSON.stringify(data);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(body);
  }

  private async body(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) throw new HttpError(413, "body too large");
      chunks.push(chunk as Buffer);
    }
    if (!chunks.length) return {};
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      return isObject(parsed) ? parsed : {};
    } catch {
      throw new HttpError(400, "body is not JSON");
    }
  }

  // DNS rebinding: the browser sends the attacker's Host, so only our own names may answer at all.
  private hostAllowed(req: http.IncomingMessage): boolean {
    const host = (req.headers.host ?? "").toLowerCase();
    return this.allowedHosts().includes(host);
  }

  private allowedHosts(): string[] {
    const names = new Set([`127.0.0.1:${this.opts.port}`, `localhost:${this.opts.port}`, `[::1]:${this.opts.port}`]);
    // A non-loopback bind must name each Host it answers to; the guard never widens to any Host.
    for (const raw of this.opts.allowHosts) {
      const name = raw.toLowerCase();
      names.add(name.includes(":") && !name.startsWith("[") ? name : `${name}:${this.opts.port}`);
    }
    return [...names];
  }

  private jsonBody(req: http.IncomingMessage): boolean {
    return (req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json");
  }

  // A local server still has to refuse cross-origin writes from a random page in the browser.
  private sameOrigin(req: http.IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true;
    return this.allowedOrigins().includes(origin.toLowerCase());
  }

  // Scheme, host and port all have to match: another loopback port is another origin.
  private allowedOrigins(): string[] {
    const hosts = ["127.0.0.1", "localhost", "[::1]"];
    if (!loopbackHost(this.opts.host)) hosts.push(this.opts.host.includes(":") ? `[${this.opts.host}]` : this.opts.host);
    return hosts.map((h) => `http://${h}:${this.opts.port}`);
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.opts.port}`);
    const p = url.pathname;
    try {
      if (!this.hostAllowed(req)) throw new HttpError(403, `host ${req.headers.host ?? ""} is not allowed`);
      if (!p.startsWith("/api/")) return this.static(req, res, p);
      if (req.method !== "GET" && req.method !== "HEAD") {
        if (!this.sameOrigin(req)) throw new HttpError(403, "cross-origin write refused");
        if (!req.headers.origin && !this.jsonBody(req)) throw new HttpError(415, "writes need content-type: application/json");
      }
      if (req.method === "GET" && p === "/api/health") return this.json(res, 200, { ok: true, ...this.serverInfo() });
      if (req.method === "GET" && p === "/api/groups") return this.json(res, 200, this.groupsPayload());
      if (req.method === "GET" && p === "/api/theme") return this.json(res, 200, { theme: readTheme() });
      if (req.method === "POST" && p === "/api/groups") return this.json(res, 200, this.createGroup(await this.body(req)));
      if (req.method === "GET" && p === "/api/spawn-options") return this.json(res, 200, this.spawnOptionsPayload());
      if (req.method === "POST" && p === "/api/spawn") return this.json(res, 200, this.spawnAgent(await this.body(req)));
      if (req.method === "GET" && p === "/api/history") return this.json(res, 200, this.historyQuery(url));
      if (req.method === "GET" && p === "/api/events") return this.sse(req, res);
      if (req.method === "POST" && p === "/api/send") return this.json(res, 200, this.sendQuery(await this.body(req)));
      if (req.method === "POST" && p === "/api/upload") return this.json(res, 200, await this.upload(req, url));
      const up = p.match(/^\/api\/uploads\/([^/]+)\/([^/]+)$/);
      if (up && (req.method === "GET" || req.method === "HEAD")) return this.serveUpload(req, res, up[1], decodeURIComponent(up[2]));
      if (req.method === "POST" && p === "/api/channels") return this.json(res, 200, this.createChannel(await this.body(req)));
      const mem = p.match(/^\/api\/channels\/([^/]+)\/([^/]+)\/members$/);
      if (mem && req.method === "POST") {
        return this.json(res, 200, this.channelMember(decodeURIComponent(mem[1]), decodeURIComponent(mem[2]), await this.body(req)));
      }
      const ch = p.match(/^\/api\/channels\/([^/]+)\/([^/]+)$/);
      if (ch && req.method === "DELETE") return this.json(res, 200, this.deleteChannel(ch[1], ch[2]));
      const card = p.match(/^\/api\/agents\/([^/]+)\/card$/);
      if (card && req.method === "GET") {
        let id: string;
        try {
          id = decodeURIComponent(card[1]);
        } catch {
          throw new HttpError(400, "invalid agent id");
        }
        if (!ID_RE.test(id)) throw new HttpError(400, "invalid agent id");
        const rec = this.relay.get(id);
        const data = rec
          ? buildCard(this.relay, id, await cardSources(rec.pid))
          : buildCard(this.relay, id, { limits: null, panes: [] });
        if (!data) throw new HttpError(404, `no agent ${id}`);
        return this.json(res, 200, data);
      }
      const act = p.match(/^\/api\/agents\/([^/]+)\/(pause|resume|kick|ban|unban)$/);
      if (act && req.method === "POST") {
        const id = decodeURIComponent(act[1]);
        this.moderate(act[2], id, await this.body(req));
        return this.json(res, 200, { ok: true });
      }
      const del = p.match(/^\/api\/agents\/([^/]+)$/);
      if (del && req.method === "DELETE") {
        const id = decodeURIComponent(del[1]);
        const result = this.removeAgent(id, { ...Object.fromEntries(url.searchParams), ...(await this.body(req)) });
        return this.json(res, 200, { ok: true, ...result });
      }
      // A gid or a group name: core resolves either, and a name may hold characters that need decoding.
      const grp = p.match(/^\/api\/groups\/([^/]+)$/);
      if (grp && req.method === "PATCH") {
        return this.json(res, 200, this.renameGroup(decodeURIComponent(grp[1]), await this.body(req)));
      }
      if (grp && req.method === "DELETE") return this.json(res, 200, this.deleteGroup(decodeURIComponent(grp[1])));
      const gmem = p.match(/^\/api\/groups\/([^/]+)\/members$/);
      if (gmem && req.method === "POST") {
        return this.json(res, 200, this.addMember(decodeURIComponent(gmem[1]), await this.body(req)));
      }
      throw new HttpError(404, `no route ${req.method} ${p}`);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : err instanceof RelayError ? 400 : 500;
      // Our own errors are meant for the caller; anything else is a bug and stays on stderr.
      const expected = err instanceof HttpError || err instanceof RelayError;
      if (!expected) process.stderr.write(`agent-relay-web: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      const message = expected && err instanceof Error ? err.message : "internal error";
      this.json(res, status, { ok: false, error: message, ...(status === 501 ? { pending: true } : {}) });
    }
  }

  private historyQuery(url: URL): unknown {
    const gid = url.searchParams.get("group") ?? "";
    if (!gid) throw new HttpError(400, "group is required");
    const dmRaw = url.searchParams.get("dm");
    const dm = dmRaw ? [...new Set(dmRaw.split(",").map((s) => s.trim()).filter(Boolean))] : undefined;
    // A thread is two or more ids; every id becomes a file name, so it must be a real id.
    if (dm && dm.length < 2) throw new HttpError(400, "dm needs two or more ids");
    for (const id of dm ?? []) if (!DM_ID_RE.test(id) && id !== HUMAN_ID) throw new HttpError(400, `invalid dm id "${id}"`);
    const channel = dm ? undefined : url.searchParams.get("channel") ?? "all";
    const limitRaw = Number(url.searchParams.get("limit") ?? 200);
    const limit = Number.isInteger(limitRaw) ? Math.min(Math.max(limitRaw, 1), 500) : 200;
    const before = url.searchParams.get("before") ?? undefined;
    const { items, source } = this.history(gid, { channel, dm, before, limit });
    return { group: gid, channel: channel ?? null, dm: dm ?? null, items, source };
  }

  private sendQuery(body: Record<string, unknown>) {
    const group = typeof body.group === "string" ? body.group : "";
    const to = typeof body.to === "string" ? body.to : "";
    const text = typeof body.text === "string" ? body.text : "";
    if (!group) throw new HttpError(400, "group is required");
    if (!text.trim()) throw new HttpError(400, "text is required");
    const result = this.send(group, to, text, body.expectsReply === true);
    return { ok: true, ...result };
  }

  private uploadsDir(): string {
    return path.join(this.relay.stateDir, "uploads");
  }

  // The body is the raw file; the browser's Origin header already passed the same-origin guard.
  private async upload(req: http.IncomingMessage, url: URL) {
    const name = uploadName(url.searchParams.get("name") ?? "");
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_UPLOAD) throw new HttpError(413, `file is larger than ${MAX_UPLOAD >> 20} MiB`);
      chunks.push(chunk as Buffer);
    }
    if (!size) throw new HttpError(400, "file is empty");
    this.pruneUploads();
    const id = crypto.randomBytes(8).toString("hex");
    const dir = path.join(this.uploadsDir(), id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, name);
    fs.writeFileSync(file, Buffer.concat(chunks), { mode: 0o600 });
    const image = path.extname(name).toLowerCase() in INLINE_TYPES;
    return { ok: true, path: file, url: `/api/uploads/${id}/${encodeURIComponent(name)}`, name, size, image };
  }

  // Uploads live as long as the history that mentions them.
  private pruneUploads(): void {
    const root = this.uploadsDir();
    const cutoff = Date.now() - this.relay.historyDays * 86_400_000;
    let dirs: string[];
    try {
      dirs = fs.readdirSync(root);
    } catch {
      return;
    }
    for (const d of dirs) {
      const dir = path.join(root, d);
      try {
        if (UPLOAD_DIR_RE.test(d) && fs.statSync(dir).mtimeMs < cutoff) fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  }

  private serveUpload(req: http.IncomingMessage, res: http.ServerResponse, id: string, name: string): void {
    if (!UPLOAD_DIR_RE.test(id) || uploadName(name) !== name) throw new HttpError(404, "no such upload");
    const file = path.join(this.uploadsDir(), id, name);
    if (!isFile(file)) throw new HttpError(404, "no such upload");
    const type = INLINE_TYPES[path.extname(name).toLowerCase()];
    res.writeHead(200, {
      "content-type": type ?? "application/octet-stream",
      "content-disposition": `${type ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
      "content-security-policy": "sandbox; default-src 'none'",
      "x-content-type-options": "nosniff",
      "cache-control": "private, max-age=86400",
    });
    res.end(req.method === "HEAD" ? undefined : fs.readFileSync(file));
  }

  private createChannel(body: Record<string, unknown>) {
    const group = typeof body.group === "string" ? body.group : "";
    const name = typeof body.name === "string" ? body.name.trim().replace(/^#/, "") : "";
    if (!group || !name) throw new HttpError(400, "group and name are required");
    // groupOf() takes a group id, so the channel is created for the group, not for a session.
    return { ok: true, channel: this.need("createChannel")(group, name) };
  }

  // joinChannel/kick take a session id, so the UI adds or removes one agent from one channel.
  private channelMember(gid: string, name: string, body: Record<string, unknown>) {
    const id = typeof body.id === "string" ? body.id : "";
    if (!id) throw new HttpError(400, "id is required");
    if (body.action === "remove") this.need("kick")(gid, id, name);
    else this.need("joinChannel")(id, name);
    return { ok: true };
  }

  private deleteChannel(gid: string, name: string) {
    const del = this.need("deleteChannel");
    del(decodeURIComponent(gid), decodeURIComponent(name));
    return { ok: true };
  }

  private sse(req: http.IncomingMessage, res: http.ServerResponse): void {
    // A tab that never reads must not keep the process alive, so the oldest one goes.
    if (this.clients.size >= MAX_CLIENTS) {
      const oldest = this.clients.values().next().value;
      if (oldest) {
        this.clients.delete(oldest);
        try {
          oldest.end();
        } catch {}
      }
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-content-type-options": "nosniff",
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ rev: this.rev })}\n\n`);
    this.clients.add(res);
    const drop = () => {
      this.clients.delete(res);
      if (!this.clients.size) this.lastClientLeft();
    };
    req.on("close", drop);
    req.on("error", drop);
    res.on("close", drop);
    res.on("error", drop);
  }

  // Nothing is watching any more: start the idle clock now, not on the next tick.
  private lastClientLeft(): void {
    if (this.clients.size || this.idleSince) return;
    if (!this.liveGroups().length) this.idleSince = Date.now();
  }

  private broadcast(): void {
    this.rev++;
    const frame = `event: change\ndata: ${JSON.stringify({ rev: this.rev })}\n\n`;
    for (const client of this.clients) client.write(frame);
  }

  private watchDirs(): void {
    let timer: NodeJS.Timeout | undefined;
    const bump = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        this.broadcast();
      }, 200);
    };
    for (const dir of [this.relay.root, this.relay.stateDir]) {
      try {
        const w = fs.watch(dir, { recursive: true }, bump);
        w.on("error", () => {});
        this.watchers.push(w);
      } catch {}
    }
    this.timers.push(setInterval(() => this.broadcast(), 15_000));
    // A dropped network leaves a half-open socket that only a write can notice.
    this.timers.push(
      setInterval(() => {
        for (const client of this.clients) {
          if (client.writableEnded || client.destroyed) {
            this.clients.delete(client);
            continue;
          }
          try {
            client.write(": ping\n\n");
          } catch {
            this.clients.delete(client);
            try {
              client.destroy();
            } catch {}
          }
        }
        if (!this.clients.size) this.lastClientLeft();
      }, 20_000),
    );
  }

  private distDir(): string | undefined {
    const here = import.meta.dirname;
    const candidates = [this.opts.dist, path.join(here, "web", "dist"), path.join(here, "..", "web", "dist")];
    for (const dir of candidates) {
      if (dir && fs.existsSync(path.join(dir, "index.html"))) return path.resolve(dir);
    }
    return undefined;
  }

  // The theme script is inline, so its hash has to be in the policy; recomputed when the file changes.
  private readonly cspCache = new Map<string, string>();

  private csp(file: string, html: string): string {
    const stamp = String(fs.statSync(file).mtimeMs);
    const cached = this.cspCache.get(file);
    if (cached && cached.startsWith(`${stamp} `)) return cached.slice(stamp.length + 1);
    const hashes = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
      .map((m) => `'sha256-${crypto.createHash("sha256").update(m[1]).digest("base64")}'`)
      .join(" ");
    const policy = [
      "default-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
      `script-src 'self'${hashes ? ` ${hashes}` : ""}`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "connect-src 'self'",
    ].join("; ");
    this.cspCache.set(file, `${stamp} ${policy}`);
    return policy;
  }

  private static(req: http.IncomingMessage, res: http.ServerResponse, p: string): void {
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "method not allowed");
    const root = this.distDir();
    const types: Record<string, string> = {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".json": "application/json",
      ".svg": "image/svg+xml",
      ".png": "image/png",
      ".ico": "image/x-icon",
      ".woff2": "font/woff2",
      ".map": "application/json",
    };
    if (!root) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>agent-relay web</title><p>web build missing: run <code>bun run build</code> in web/");
      return;
    }
    const rel = decodeURIComponent(p).replace(/^\/+/, "");
    const file = path.resolve(root, rel || "index.html");
    const inside = file === root || file.startsWith(root + path.sep);
    // A symlink inside dist can point anywhere, so the real path has to stay inside too.
    const realRoot = realpath(root);
    const real = inside ? realpath(file) : undefined;
    const served = real && realRoot && real.startsWith(realRoot + path.sep) && isFile(real) ? real : undefined;
    const hit = served ?? path.join(realRoot ?? root, "index.html");
    const body = fs.readFileSync(hit);
    const html = hit.endsWith(".html");
    res.writeHead(200, {
      "content-type": types[path.extname(hit)] ?? "application/octet-stream",
      "cache-control": html ? "no-store" : "public, max-age=3600",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      ...(html ? { "content-security-policy": this.csp(hit, body.toString("utf8")) } : {}),
    });
    res.end(req.method === "HEAD" ? undefined : body);
  }

  // Two live agents keep the server up, and so does any group someone created: the user needs it
  // there to spawn into. The human running the UI does not count as a live member.
  liveGroups(): string[] {
    const live = new Set(this.relay.sessions().map((s) => s.id));
    return this.relay
      .groups()
      .filter((g) => explicitGroup(g as Group & GroupMeta) || g.members.filter((m) => live.has(m)).length >= 2)
      .map((g) => g.id);
  }

  async listen(): Promise<void> {
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        process.stderr.write(`agent-relay-web: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
        try {
          this.json(res, 500, { ok: false, error: "internal error" });
        } catch {}
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.opts.port, this.opts.host, resolve);
    });
    this.watchDirs();
    if (this.opts.exitWhenIdle) {
      this.idleSince = Date.now();
      this.timers.push(setInterval(() => this.checkIdle(), this.opts.idleMs));
    }
  }

  private checkIdle(): void {
    if (this.closing) return;
    if (this.liveGroups().length || this.clients.size > 0) {
      this.idleSince = 0;
      return;
    }
    if (!this.idleSince) this.idleSince = Date.now();
    if (Date.now() - this.idleSince >= this.opts.graceMs) {
      process.stderr.write(`agent-relay-web: no group to watch for ${this.opts.graceMs}ms, exiting\n`);
      void this.close();
    }
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    for (const t of this.timers) clearInterval(t);
    for (const w of this.watchers) w.close();
    for (const c of this.clients) {
      try {
        c.end();
      } catch {}
    }
    this.clients.clear();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const opts = parseOptions(argv);
  // Binding elsewhere is opt-in: the Host guard only answers the names it is given.
  if (!loopbackHost(opts.host) && !opts.allowHosts.length) {
    process.stderr.write(`agent-relay-web: refusing --host ${opts.host} without --allow-host=<name[,name]>\n`);
    return 2;
  }
  const server = new WebServer(opts);
  const pending = server.pendingMethods();
  await server.listen();
  const dist = server.serverInfo().dist;
  process.stderr.write(
    `agent-relay-web: http://${opts.host}:${opts.port} (human ${HUMAN_ID}, dist ${dist ?? "missing"}, ` +
      `idle-exit ${opts.exitWhenIdle ? `${opts.graceMs}ms` : "off"})\n`,
  );
  if (pending.length) process.stderr.write(`agent-relay-web: pending core methods: ${pending.join(", ")}\n`);
  const stop = () => void server.close().then(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  return 0;
}

if (import.meta.main) {
  main().then(
    (code) => {
      if (code) process.exit(code);
    },
    (err) => {
      process.stderr.write(`agent-relay-web: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
