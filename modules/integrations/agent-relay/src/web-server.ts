import { HUMAN_ID, ID_RE, Relay, RelayError, type ChatThread, type DeleteResult, type Group, type HistoryMessage, type Receipt } from "./core.ts";
import { buildCard, cardSources } from "./card.ts";
import { spawn, spawnOptions, type SpawnInput, type SpawnOptions, type SpawnResult } from "./spawn.ts";

const http = process.getBuiltinModule("node:http") as typeof import("node:http");
const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");
const crypto = process.getBuiltinModule("node:crypto") as typeof import("node:crypto");
const os = process.getBuiltinModule("node:os") as typeof import("node:os");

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

export type WebTheme = "system" | "dark" | "light";
export type WebNotifyMode = "system" | "sound" | "both" | "none";
export type WebNotifyTrigger = "any" | "direct";
export type WebAuth = "auto" | "token" | "none";

export const MUTE_DURATIONS = ["5m", "15m", "1h", "8h", "1d", "1w", "forever"] as const;
const THEME_MODES: readonly WebTheme[] = ["system", "dark", "light"];
const NOTIFY_MODES: readonly WebNotifyMode[] = ["system", "sound", "both", "none"];
const NOTIFY_TRIGGERS: readonly WebNotifyTrigger[] = ["any", "direct"];
const AUTH_MODES: readonly WebAuth[] = ["auto", "token", "none"];

export interface WebConfig {
  theme: WebTheme;
  muteDurations: string[];
  notifications: { mode: WebNotifyMode; trigger: WebNotifyTrigger; muted: boolean };
}

export const WEB_CONFIG_DEFAULTS: WebConfig = {
  theme: "system",
  muteDurations: [...MUTE_DURATIONS],
  notifications: { mode: "system", trigger: "any", muted: false },
};

export interface WebOptions {
  port: number;
  host: string;
  // Extra Host names (name or name:port) beyond loopback and this host's own names.
  allowHosts: string[];
  // Auth mode and proxy trust; omitted means auto and no proxy.
  auth?: WebAuth;
  trustProxy?: boolean;
  graceMs: number;
  idleMs: number;
  exitWhenIdle: boolean;
  dist?: string;
  // Test seams for the spawn routes; production calls track B's spawn.ts directly.
  spawnImpl?: SpawnSeam["spawn"];
  spawnOptionsImpl?: SpawnSeam["spawnOptions"];
  spawnOpts?: SpawnOptions;
}

// Own names: hostname and every interface address (IPv6 bracketed), read per call for DHCP/tailscale changes.
function localHostNames(): string[] {
  const names = new Set<string>();
  const add = (raw: string) => {
    const name = raw.trim().toLowerCase();
    if (!name) return;
    names.add(name.includes(":") && !name.startsWith("[") ? `[${name}]` : name);
  };
  add(os.hostname());
  for (const list of Object.values(os.networkInterfaces())) for (const entry of list ?? []) add(entry.address);
  return [...names];
}

export function loopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  const bare = h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
  return bare === "127.0.0.1" || bare === "::1" || bare === "localhost";
}

const AUTH_COOKIE = "agent_relay_web";
const AUTH_COOKIE_MAX_AGE = 30 * 86_400;

function hostnameOf(host: string): string {
  const h = host.trim().toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    return end > 0 ? h.slice(1, end) : h.slice(1);
  }
  const first = h.indexOf(":");
  if (first < 0) return h;
  return first === h.lastIndexOf(":") ? h.slice(0, first) : h;
}

function hasPort(host: string): boolean {
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end > 0 && host[end + 1] === ":";
  }
  const first = host.indexOf(":");
  return first >= 0 && first === host.lastIndexOf(":");
}

function loopbackName(host: string): boolean {
  const name = hostnameOf(host);
  return name === "127.0.0.1" || name === "localhost" || name === "::1";
}

// Accept the bare Host and Origin browsers send when the allow-list entry carries 80/443.
function defaultPortHost(host: string): string | undefined {
  const i = host.lastIndexOf(":");
  if (i < 0) return undefined;
  const port = host.slice(i + 1);
  return port === "80" || port === "443" ? host.slice(0, i) : undefined;
}

function loopbackPeer(req: http.IncomingMessage): boolean {
  const addr = req.socket.remoteAddress ?? "";
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

// Any proxy header means the request came through something, so the loopback exemption does not apply.
function forwardedHeader(req: http.IncomingMessage): boolean {
  for (const key of Object.keys(req.headers)) {
    if (key === "forwarded" || key.startsWith("x-forwarded-")) return true;
  }
  return false;
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0 || part.slice(0, i).trim() !== name) continue;
    const raw = part.slice(i + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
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
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_FAILURES = 5;
const MAX_LOGIN_KEYS = 4096;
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

function pickMode<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function configWeb(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const cfg = readUserConfig(env);
  return isObject(cfg) && isObject(cfg.web) ? cfg.web : {};
}

// The UI defaults the Nix module writes into config.json. Every field is validated on its own, so one
// bad value cannot sink the rest; unknown mute tokens are dropped and an empty list falls back to the defaults.
export function readWebConfig(env: NodeJS.ProcessEnv = process.env): WebConfig {
  const web = configWeb(env);
  const notif = isObject(web.notifications) ? web.notifications : {};
  const durations = Array.isArray(web.muteDurations)
    ? [
        ...new Set(
          web.muteDurations.filter(
            (d): d is string => typeof d === "string" && (MUTE_DURATIONS as readonly string[]).includes(d),
          ),
        ),
      ]
    : [];
  return {
    theme: pickMode(web.theme, THEME_MODES, "system"),
    muteDurations: durations.length ? durations : [...MUTE_DURATIONS],
    notifications: {
      mode: pickMode(notif.mode, NOTIFY_MODES, "system"),
      trigger: pickMode(notif.trigger, NOTIFY_TRIGGERS, "any"),
      muted: typeof notif.muted === "boolean" ? notif.muted : false,
    },
  };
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
  const web = configWeb(env);
  const port = Number(arg(argv, "port") ?? configuredPort(env));
  const grace = Number(arg(argv, "grace-ms") ?? env.AGENT_RELAY_WEB_GRACE_MS ?? 60_000);
  const idle = Number(arg(argv, "idle-ms") ?? 5_000);
  const hostArg = arg(argv, "host");
  const host = hostArg ?? (typeof web.listen === "string" && web.listen.trim() ? web.listen.trim() : "127.0.0.1");
  const allowArg = arg(argv, "allow-host");
  const allowHosts =
    allowArg !== undefined
      ? allowArg.split(",").map((s) => s.trim()).filter(Boolean)
      : Array.isArray(web.allowHosts)
        ? web.allowHosts
            .filter((s): s is string => typeof s === "string")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
  const authRaw = (arg(argv, "auth") ?? (typeof web.auth === "string" ? web.auth : "")).toLowerCase();
  const auth = pickMode(authRaw, AUTH_MODES, "auto");
  const trustArg = arg(argv, "trust-proxy");
  const trustProxy = trustArg === undefined ? web.trustProxy === true : !["false", "0", "no"].includes(trustArg.toLowerCase());
  return {
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 7810,
    host,
    allowHosts,
    auth,
    trustProxy,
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
  private tokenValue?: string;
  private readonly loginFailures = new Map<string, number[]>();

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
        // Message count and newest message per channel, so the UI can tell unread without relying on counts.
        channels: this.channels(g.id).map((c) => {
          const lines = this.relay.history(g.id, { channel: c.name, limit: 1000 }).filter((l) => "text" in l);
          const last = lines[lines.length - 1];
          return {
            ...c,
            count: lines.length,
            last: last ? { id: String(last.id ?? ""), ts: typeof last.ts === "string" ? last.ts : "" } : null,
          };
        }),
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
    const port = this.opts.port;
    const names = new Set<string>();
    for (const h of ["127.0.0.1", "localhost", "[::1]", ...localHostNames()]) {
      names.add(h);
      names.add(`${h}:${port}`);
    }
    // Extra names for DNS the local interfaces cannot see (tailnet DNS, a proxy).
    for (const raw of this.opts.allowHosts) {
      const name = raw.toLowerCase().trim();
      if (!name) continue;
      names.add(name);
      if (!hasPort(name)) names.add(`${name}:${port}`);
      const bare = defaultPortHost(name);
      if (bare) names.add(bare);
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
    return this.allowedOrigins(req).includes(origin.toLowerCase());
  }

  // Scheme, host and port all have to match: another loopback port is another origin. https origins are
  // trusted only behind a trusted proxy on loopback that forwarded X-Forwarded-Proto: https.
  private allowedOrigins(req?: http.IncomingMessage): string[] {
    const port = this.opts.port;
    const hosts: string[] = ["127.0.0.1", "localhost", "[::1]"].map((h) => `${h}:${port}`);
    for (const h of localHostNames()) hosts.push(h, `${h}:${port}`);
    if (!loopbackHost(this.opts.host)) {
      const h = this.opts.host.includes(":") && !this.opts.host.startsWith("[") ? `[${this.opts.host}]` : this.opts.host;
      hosts.push(`${h}:${port}`);
    }
    for (const raw of this.opts.allowHosts) {
      const name = raw.toLowerCase().trim();
      if (!name) continue;
      hosts.push(hasPort(name) ? name : `${name}:${port}`);
      // A reverse proxy on 443/80 sends the bare name as Origin (tailscale serve); accept both forms.
      if (!hasPort(name)) hosts.push(name);
      else {
        const bare = defaultPortHost(name);
        if (bare) hosts.push(bare);
      }
    }
    const origins = hosts.map((h) => `http://${h}`);
    if (req && this.isHttps(req)) origins.push(...hosts.map((h) => `https://${h}`));
    return origins;
  }

  // ---- token auth ----

  private authMode(): WebAuth {
    return this.opts.auth ?? "auto";
  }

  // The scheme the browser used: https only when a trusted loopback proxy said so.
  private isHttps(req: http.IncomingMessage): boolean {
    if (this.opts.trustProxy !== true || !loopbackPeer(req)) return false;
    const raw = req.headers["x-forwarded-proto"];
    const first = Array.isArray(raw) ? raw[0] : raw ?? "";
    return String(first).split(",")[0].trim().toLowerCase() === "https";
  }

  // 32 random bytes in <stateDir>/web-token, 0600; the token the user hands to their phone.
  token(): string {
    if (this.tokenValue) return this.tokenValue;
    const file = path.join(this.relay.stateDir, "web-token");
    let raw = "";
    try {
      raw = fs.readFileSync(file, "utf8").trim();
    } catch {}
    if (/^[0-9a-f]{64}$/.test(raw)) {
      try {
        if ((fs.statSync(file).mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
      } catch (err) {
        throw new Error(`cannot secure web-token ${file}: ${err instanceof Error ? err.message : String(err)}`);
      }
      this.tokenValue = raw;
      return raw;
    }
    const token = crypto.randomBytes(32).toString("hex");
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
      fs.chmodSync(file, 0o600);
    } catch (err) {
      throw new Error(`cannot persist web-token ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.tokenValue = token;
    return token;
  }

  private tokenMatches(candidate: string): boolean {
    const expected = Buffer.from(this.token(), "utf8");
    const got = Buffer.from(candidate.trim(), "utf8");
    if (!expected.length || expected.length !== got.length) return false;
    return crypto.timingSafeEqual(expected, got);
  }

  private hasAuthCookie(req: http.IncomingMessage): boolean {
    const value = cookieValue(req.headers.cookie, AUTH_COOKIE);
    return !!value && this.tokenMatches(value);
  }

  // No token needed on loopback only when the Host is loopback too and nothing was forwarded: a LAN
  // client spoofing Host or a proxy adding X-Forwarded-* cannot ride the user's own exemption.
  private exempt(req: http.IncomingMessage): boolean {
    return loopbackPeer(req) && loopbackName(req.headers.host ?? "") && !forwardedHeader(req);
  }

  private authorized(req: http.IncomingMessage): boolean {
    const mode = this.authMode();
    if (mode === "none") return true;
    if (mode === "auto" && this.exempt(req)) return true;
    return this.hasAuthCookie(req);
  }

  private loginKey(req: http.IncomingMessage): string {
    const peer = req.socket.remoteAddress ?? "";
    if (this.opts.trustProxy === true && loopbackPeer(req)) {
      const raw = req.headers["x-forwarded-for"];
      const first = (Array.isArray(raw) ? raw[0] : raw ?? "").split(",")[0]?.trim();
      if (first) return first;
    }
    return peer || "unknown";
  }

  private pruneLoginFailures(now: number): void {
    const cutoff = now - LOGIN_WINDOW_MS;
    for (const [key, times] of this.loginFailures) {
      const live = times.filter((ts) => ts > cutoff);
      if (live.length) this.loginFailures.set(key, live);
      else this.loginFailures.delete(key);
    }
  }

  private recordLoginFailure(key: string, now: number): void {
    const times = this.loginFailures.get(key);
    if (times) {
      times.push(now);
      return;
    }
    if (this.loginFailures.size >= MAX_LOGIN_KEYS) {
      const oldest = this.loginFailures.keys().next().value;
      if (oldest !== undefined) this.loginFailures.delete(oldest);
    }
    this.loginFailures.set(key, [now]);
  }

  private login(req: http.IncomingMessage, res: http.ServerResponse, body: Record<string, unknown>): void {
    const now = Date.now();
    const key = this.loginKey(req);
    this.pruneLoginFailures(now);
    const failures = this.loginFailures.get(key);
    if (failures && failures.length >= LOGIN_MAX_FAILURES) {
      const retryAfter = Math.max(1, Math.ceil((failures[0] + LOGIN_WINDOW_MS - now) / 1000));
      res.setHeader("retry-after", String(retryAfter));
      this.json(res, 429, { ok: false, error: "too many attempts" });
      return;
    }
    const token = typeof body.token === "string" ? body.token : "";
    if (!token || !this.tokenMatches(token)) {
      this.recordLoginFailure(key, now);
      throw new HttpError(401, "invalid token");
    }
    this.loginFailures.delete(key);
    const cookie = [
      `${AUTH_COOKIE}=${this.token()}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${AUTH_COOKIE_MAX_AGE}`,
      ...(this.isHttps(req) ? ["Secure"] : []),
    ].join("; ");
    res.setHeader("set-cookie", cookie);
    this.json(res, 200, { ok: true });
  }

  private logout(req: http.IncomingMessage, res: http.ServerResponse): void {
    const cookie = [
      `${AUTH_COOKIE}=`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      "Max-Age=0",
      ...(this.isHttps(req) ? ["Secure"] : []),
    ].join("; ");
    res.setHeader("set-cookie", cookie);
    this.json(res, 200, { ok: true });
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
      // The login route is the one API that must answer before a cookie exists; logout only clears one.
      if (req.method === "POST" && p === "/api/login") return this.login(req, res, await this.body(req));
      if (req.method === "POST" && p === "/api/logout") return this.logout(req, res);
      if (!this.authorized(req)) throw new HttpError(401, "login required");
      if (req.method === "GET" && p === "/api/health") return this.json(res, 200, { ok: true, ...this.serverInfo() });
      if (req.method === "GET" && p === "/api/config") return this.json(res, 200, readWebConfig());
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

  private tokenRequired(): boolean {
    const mode = this.authMode();
    if (mode === "none") return false;
    if (mode === "token") return true;
    // auto on loopback with no allowed non-loopback Host and no proxy is exemption-only.
    if (!loopbackHost(this.opts.host) || this.opts.trustProxy === true) return true;
    return this.opts.allowHosts.some((raw) => {
      const name = raw.toLowerCase().trim();
      return !!name && !loopbackName(name);
    });
  }

  async listen(): Promise<void> {
    if (this.authMode() === "none" && !loopbackHost(this.opts.host)) {
      throw new Error(`--auth=none refuses a non-loopback --host ${this.opts.host}`);
    }
    const needToken = this.tokenRequired();
    if (needToken) {
      try {
        this.token();
      } catch (err) {
        process.stderr.write(`agent-relay-web: refusing to listen: ${err instanceof Error ? err.message : String(err)}\n`);
        throw err;
      }
    }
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
      const host = this.opts.host.startsWith("[") && this.opts.host.endsWith("]") ? this.opts.host.slice(1, -1) : this.opts.host;
      this.server!.listen(this.opts.port, host, resolve);
    });
    // In exempt-only/none modes a token is still handy if writable, but never required to listen.
    if (!needToken) {
      try {
        this.token();
      } catch {}
    }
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
  // No auth on a non-loopback bind would expose the relay to the whole network.
  if (opts.auth === "none" && !loopbackHost(opts.host)) {
    process.stderr.write(`agent-relay-web: refusing --auth=none on a non-loopback --host ${opts.host}\n`);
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
