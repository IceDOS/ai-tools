const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");
const crypto = process.getBuiltinModule("node:crypto") as typeof import("node:crypto");
const { spawn } = process.getBuiltinModule("node:child_process") as typeof import("node:child_process");
import { dropLive } from "./live.ts";

export type Kind = "pi" | "claude" | "agy" | "script" | "opencode" | "human";

export interface SessionRecord {
  id: string;
  kind: Kind;
  pid: number;
  cwd: string;
  scope?: string;
  name?: string;
  // Short one-line description of current work, set by relay_rename about.
  about?: string;
  // Every group this session is in; `group` is the pre-A7 single-group field, read once and never written.
  groups?: string[];
  group?: string;
  started: string;
  session?: string;
  agent?: Record<string, unknown>;
  // Nearest registered agent above this process, e.g. the pi that spawned an RLM child.
  parent?: ParentRef | null;
  // /proc/<pid>/stat field 22: a reused pid never matches, so it cannot stand in for a dead session.
  start?: string;
  // The pid namespace the pid was recorded in; a reader elsewhere cannot judge this record.
  ns?: string;
}

// What deleteAgent did with the process: a web UI can show `reason` instead of claiming a kill.
export interface DeleteResult {
  killed: boolean;
  reason?: string;
}

export interface ParentRef {
  id: string;
  kind: Kind;
  name?: string;
}

export interface Group {
  id: string;
  // 1-32 printable chars, unique per relay (case-insensitive); anywhere a gid is accepted a name is too.
  name?: string;
  members: string[];
  created: number;
  createdBy: string;
  // Only createGroup sets this: an explicit group survives being empty, then prunes after 30 days.
  explicit?: boolean;
  emptySince?: number;
}

export interface RegisterInput {
  kind: Kind;
  pid: number;
  cwd: string;
  id?: string;
  scope?: string;
  name?: string;
  session?: string;
  agent?: Record<string, unknown>;
}

export interface Limits {
  pairLimit: number;
  rateLimit: number;
  windowMs: number;
  resetMs: number;
  dedupeMs: number;
}

// How long the JSONL chat history is kept, unless config.json says otherwise.
export const DEFAULT_HISTORY_DAYS = 30;
export const GONE_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_LIMITS: Limits = {
  pairLimit: 10,
  rateLimit: 12,
  windowMs: 60_000,
  resetMs: 600_000,
  dedupeMs: 30_000,
};

export interface RelayOptions {
  root?: string;
  stateDir?: string;
  isAlive?: (pid: number) => boolean;
  now?: () => Date;
  ancestorsOf?: (pid: number) => number[];
  limits?: Partial<Limits>;
  historyDays?: number;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  // Test seam for the systemd auto-start; production spawns systemctl.
  webStart?: (gid: string) => void;
}

export class RelayError extends Error {}

export const ID_RE = /^[0-9a-f]{5}$/;

// A pid alone does not identify a process: the kernel reuses it. Field 22 of /proc/<pid>/stat is the
// start time in clock ticks, which no two processes share.
function procStart(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
  } catch {
    return undefined;
  }
}

// The pid namespace a pid lives in: the same number means another process in another namespace.
function procNs(pid: number): string | undefined {
  try {
    return fs.readlinkSync(`/proc/${pid}/ns/pid`);
  } catch {
    return undefined;
  }
}

let ownNs: string | undefined;
let ownNsRead = false;
function ownPidNs(): string | undefined {
  if (!ownNsRead) {
    ownNs = procNs(process.pid);
    ownNsRead = true;
  }
  return ownNs;
}

export function defaultRoot(env: Record<string, string | undefined> = process.env): string {
  if (env.AGENT_RELAY_ROOT) return env.AGENT_RELAY_ROOT;
  return path.join(env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 0}`, "agent-relay");
}

export function defaultStateDir(env: Record<string, string | undefined> = process.env): string {
  if (env.AGENT_RELAY_STATE) return env.AGENT_RELAY_STATE;
  const base = env.XDG_STATE_HOME ?? path.join(env.HOME ?? "", ".local", "state");
  return path.join(base, "icedos", "agent-relay");
}

export function sanitizeSessionKey(key: string): string {
  const safe = key.replace(/[^a-zA-Z0-9_-]/g, "_");
  return safe || "default";
}

function positive(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : fallback;
}

export function readConfig(
  env: Record<string, string | undefined> = process.env,
): Limits & { hopLimit: number; historyDays: number } {
  const base = env.XDG_CONFIG_HOME ?? path.join(env.HOME ?? "", ".config");
  let cfg: Record<string, unknown> = {};
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(base, "agent-relay", "config.json"), "utf8"));
    // JSON.parse("null") is a legal file and a TypeError in every reader; only objects carry limits.
    if (raw && typeof raw === "object" && !Array.isArray(raw)) cfg = raw as Record<string, unknown>;
  } catch {}
  const pairLimit = positive(cfg.pairLimit ?? cfg.hopLimit, DEFAULT_LIMITS.pairLimit);
  return {
    hopLimit: pairLimit,
    historyDays: positive(cfg.historyDays, DEFAULT_HISTORY_DAYS),
    pairLimit,
    rateLimit: positive(cfg.rateLimit, DEFAULT_LIMITS.rateLimit),
    windowMs: positive(cfg.windowMs, DEFAULT_LIMITS.windowMs),
    resetMs: positive(cfg.resetMs, DEFAULT_LIMITS.resetMs),
    dedupeMs: positive(cfg.dedupeMs, DEFAULT_LIMITS.dedupeMs),
  };
}

export function procState(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
  } catch {
    return undefined;
  }
}

// kill(0) still succeeds for a zombie, so the state has to say whether it exited.
export function pidAlive(pid: number, state: (pid: number) => string | undefined = procState): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as { code?: string }).code !== "EPERM") return false;
  }
  return state(pid) !== "Z";
}

// Walks /proc parent links; hooks and MCP servers find their agent's record this way.
export function ancestors(pid: number = process.pid): number[] {
  const out: number[] = [];
  let cur = pid;
  for (let i = 0; i < 32 && cur > 1; i++) {
    out.push(cur);
    try {
      const stat = fs.readFileSync(`/proc/${cur}/stat`, "utf8");
      cur = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    } catch {
      break;
    }
  }
  return out;
}

export function describe(s: SessionRecord): string {
  return `${s.kind} ${s.id}${s.name ? ` "${s.name}"` : ""}`;
}

export const hex = (n: number): string => crypto.randomBytes(Math.ceil(n / 2)).toString("hex").slice(0, n);

export const hashText = (text: string): string =>
  crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);

export type MsgState = "queued" | "delivered" | "read" | "superseded" | "withheld";

export interface Message {
  v: 1;
  id: string;
  short?: string;
  from: { id: string; kind: Kind; name?: string; parent?: ParentRef | null; onBehalfOf?: ParentRef };
  to: string;
  group?: string;
  hop: number;
  ts: string;
  text: string;
  reply?: boolean;
  state?: MsgState;
  stateAt?: string;
  inReplyTo?: string;
  // The receiver owes an answer until it replies naming this message or dismisses it.
  expectsReply?: boolean;
  supersedes?: string[];
  cancels?: string[];
  supersededBy?: string;
  notice?: { reason: string; preview: string; bytes: number };
  // Set on channel posts; DMs carry none.
  channel?: string;
  // Agents of a DM thread, sorted; only a user post sets it.
  thread?: string[];
  // Set on relay's own presence notices (a peer joined or left).
  event?: MessageEvent;
}

export interface PresenceEvent {
  event: "join" | "leave";
  id: string;
  kind: Kind;
  name?: string;
  reason?: string;
}

export interface MessageEvent extends PresenceEvent {
  reason: string;
}

// stateDir/channels/<gid>/<name>.json
export interface Channel {
  name: string;
  group: string;
  members: string[];
  banned: string[];
  createdBy: string;
  created: string;
}

export interface GoneEntry {
  id: string;
  kind: Kind;
  name?: string;
  group?: string;
  reason: string;
  at: string;
}

export interface HistoryMessage {
  v: 1;
  id: string;
  short: string;
  from: { id: string; kind: Kind; name?: string };
  to: string;
  targets: string[];
  hop: number;
  ts: string;
  text: string;
  channel?: string;
  inReplyTo?: string;
  expectsReply?: boolean;
  supersedes?: string[];
  cancels?: string[];
}

export interface Receipt {
  id: string;
  state: MsgState;
  at?: string;
}

export interface HistoryEvent {
  v: 1;
  event: "join" | "leave";
  id: string;
  kind: Kind;
  name?: string;
  reason: string;
  ts: string;
}

export type HistoryLine = HistoryMessage | HistoryEvent;

export interface Moderation {
  paused: string[];
  banned: Record<string, string[]>;
}

export interface HistoryOptions {
  channel?: string;
  // Two or more ids, any order: the file name is their sorted join.
  dm?: string[];
  before?: string;
  limit?: number;
}

// One DM thread as the web UI lists it: its agents, the user's flag, and the newest line.
export interface ChatThread {
  participants: string[];
  human: boolean;
  count: number;
  last: string;
  lastId: string | null;
}

export interface Watcher {
  close(): void;
  drain(): Promise<void>;
}

export interface SentRef {
  to: string;
  id: string;
  short: string;
}

export interface SendOptions {
  inReplyTo?: string;
  expectsReply?: boolean;
  supersedes?: string[];
  cancels?: string[];
}

export interface SendResult {
  targets: string[];
  msgs: SentRef[];
  deduped?: SentRef;
  withheld?: { to: string; reason: string }[];
}

export interface StatusRow {
  id: string;
  short: string;
  to: string;
  ts: string;
  state: MsgState;
  stateAt?: string;
  reason?: string;
  inReplyTo?: string;
  expectsReply?: boolean;
}

// A message this session was handed that still expects an answer from it.
export interface OwedRow {
  id: string;
  short: string;
  from: { id: string; name?: string };
  ts: string;
  preview: string;
}

// The receiver's side of the ledger: one row per message another session handed to this one.
export interface ReceivedRow {
  id: string;
  short: string;
  from: string;
  name?: string;
  ts: string;
  answered: boolean;
}

// Sender-side ledger row. Survives removal of the inbox file, so relay_status can answer later.
interface LedgerRow {
  v: 1;
  id: string;
  short: string;
  to: string;
  ts: string;
  state: MsgState;
  stateAt?: string;
  h: string;
  len: number;
  inReplyTo?: string;
  expectsReply?: boolean;
  notice?: true;
  reason?: string;
}

interface PairState {
  n: number;
  lastAt: string;
  recent: number[];
}

const LEDGER_MS = 24 * 60 * 60 * 1000;
// A lock older than this belongs to a writer that died; stealing it beats deadlocking. It is far
// above any real critical section (a handful of small writes), so a live holder is never raced.
const LOCK_STALE_MS = 10_000;
// States only ever advance, so rank decides whether a transition is a rewrite of history.
const STATE_RANK: Record<MsgState, number> = {
  queued: 0,
  withheld: 1,
  superseded: 1,
  delivered: 2,
  read: 3,
};
// States a row can rest in: nothing is waiting on it any more, so 24h of stateAt is enough to forget.
const TERMINAL_STATES = new Set<MsgState>(["read", "superseded", "withheld", "delivered"]);
const SHORT_RE = /^[0-9a-f]{4,6}$/;

export const RELAY_PREFIX = "[relay from ";
export const ALL = "all";
export const RELAY_ID = "relay";
// The web UI writes as this pseudo-session: it owns no pid and no pair budget.
export const HUMAN_ID = "human";
// relay_send to either of these from a group member is a DM to the user.
export const HUMAN_ALIASES = [HUMAN_ID, "user"];
export const CHANNEL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
// A name may not hold the characters `#chan@name` and `a,b` need, and may never look like a gid.
export const GROUP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,31}$/;
export const GROUP_BAD_RE = /[#@,\/\\]/;
export const GID_LIKE_RE = /^g[0-9a-f]+$/i;
// A spawned agent registers within seconds; a pending membership older than this is a leftover.
export const PENDING_MS = 10 * 60 * 1000;
export const MAX_TEXT_BYTES = 64 * 1024;

export function capText(text: string, maxBytes = MAX_TEXT_BYTES): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  const cut = buf.subarray(0, end).toString("utf8");
  return `${cut}\n[truncated ${buf.length - Buffer.byteLength(cut, "utf8")} bytes]`;
}

const clock = (ts: string): string => (ts ? ts.slice(11, 19) : "");

const PREVIEW_CHARS = 80;
// One line, cut to about a status row's width.
const previewOf = (text: string): string => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > PREVIEW_CHARS ? `${one.slice(0, PREVIEW_CHARS - 3)}...` : one;
};

// One line, control characters flattened, cut to the card's limit.
function flattenAbout(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120).trim();
}

// The session an answer to m goes to: a script that asked (reply) keeps its own id, one acting for an
// agent answers to that agent, and a script with neither cannot be answered at all.
function replyTo(m: Message): { id: string; name?: string } | undefined {
  const f = m.from;
  // The user has no session record of their own; a debt held by them answers to "human".
  if (f.kind === "human") return { id: HUMAN_ID, name: "human" };
  if (f.kind === "script" && !m.reply) {
    const behalf = f.onBehalfOf;
    return behalf ? { id: behalf.id, ...(behalf.name ? { name: behalf.name } : {}) } : undefined;
  }
  return { id: f.id, ...(f.name ? { name: f.name } : {}) };
}

export function formatMessage(m: Message): string {
  // A presence notice is one line: no hop, no body, nothing to reply to.
  if (m.event) {
    const e = m.event;
    const who = `${e.kind} ${e.id}${e.name ? ` "${e.name}"` : ""}`;
    const where = m.channel ? `#${m.channel}` : "the group";
    const verb = e.event === "join" ? `joined ${where}` : `left ${where}`;
    return `${RELAY_PREFIX}relay ${who} ${verb} (${e.reason})${m.ts ? ` ${clock(m.ts)}` : ""}]`;
  }
  const stamp = m.short ? `, msg ${m.short}${m.ts ? ` ${clock(m.ts)}` : ""}` : "";
  // No debt is written when no answer can reach anyone, so the flag follows the debt.
  const answer = replyTo(m);
  const flags = [
    m.inReplyTo ? `reply to ${m.inReplyTo}` : "",
    m.expectsReply && answer ? "reply expected" : "",
    m.supersedes?.length ? `replaces ${m.supersedes.join(" ")}` : "",
    m.cancels?.length ? `cancels ${m.cancels.join(" ")}` : "",
    m.notice ? "withheld" : "",
  ].filter(Boolean);
  const extra = flags.length ? `, ${flags.join(", ")}` : "";
  const body = m.notice ? `${m.text}\n(withheld text: "${m.notice.preview}" ${m.notice.bytes} bytes)` : m.text;
  const back = (to: string) => `\n(reply with relay_send to="${to}"${m.short ? ` in_reply_to="${m.short}"` : ""})`;
  if (m.from.kind === "script") {
    const who = m.from.name ? `"${m.from.name}"` : m.from.id;
    const behalf = m.from.onBehalfOf ? ` on behalf of ${m.from.onBehalfOf.kind} ${m.from.onBehalfOf.id}` : "";
    return `${RELAY_PREFIX}script ${who}${behalf}${stamp}${extra}]\n${body}${answer ? back(answer.id) : ""}`;
  }
  // A user post to two or more agents names the thread instead of the user.
  const thread = m.thread && m.thread.length > 1 ? m.thread : undefined;
  const name = m.from.name && !thread ? ` "${m.from.name}"` : "";
  const chan = m.channel ? ` in #${m.channel}` : "";
  const dm = thread ? ` in DM ${thread.join("\u2194")}` : "";
  const p = m.from.parent;
  const parent = p ? `, parent ${p.kind} ${p.id}${p.name ? ` "${p.name}"` : ""}` : "";
  // The web UI's pseudo-session carries no address, so its kind is all a header needs.
  const who = m.from.kind === "human" ? "human" : `${m.from.kind} ${m.from.id}`;
  // A channel post is answered on the channel; a DM to the sender, or to the user and the
  // thread's other agents when the user wrote it.
  const others = thread ? thread.filter((id) => id !== m.to) : [];
  const reply = back(m.channel ? `#${m.channel}` : m.from.kind === "human" ? [...others, HUMAN_ID].join(",") : m.from.id);
  return `${RELAY_PREFIX}${who}${name}${chan}${dm}${parent}, hop ${m.hop}${stamp}${extra}]\n${body}${reply}`;
}

let seq = 0;
// Lexically sortable: time, then a per-process counter, then randomness.
function messageId(now: Date): string {
  seq = (seq + 1) % 36 ** 4;
  return now.getTime().toString(36).padStart(10, "0") + seq.toString(36).padStart(4, "0") + hex(4);
}

// Readers never see a partial file: write a .tmp sibling, then rename.
export function writeAtomic(file: string, data: unknown): void {
  const tmp = `${file}.${process.pid}.${hex(6)}.tmp`;
  fs.mkdirSync(path.dirname(tmp), { recursive: true, mode: 0o700 });
  const str = typeof data === "string" ? data : JSON.stringify(data);
  fs.writeFileSync(tmp, str, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// "#dev@team" -> { name: "dev", ref: "team" }; the ref names a group so multi-group agents can pick.
function splitChannelRef(raw: string): { name: string; ref?: string } {
  const body = raw.trim();
  const at = body.indexOf("@");
  const head = at >= 0 ? body.slice(0, at) : body;
  const ref = at >= 0 ? body.slice(at + 1).trim() : "";
  const name = Relay.channelName(head);
  return { name, ...(ref ? { ref } : {}) };
}

export class Relay {
  readonly root: string;
  readonly stateDir: string;
  readonly limits: Limits;
  readonly historyDays: number;
  protected isAlive: (pid: number) => boolean;
  protected now: () => Date;
  protected ancestorsOf: (pid: number) => number[];
  protected kill: (pid: number, signal: NodeJS.Signals) => void;
  protected webStart?: (gid: string) => void;
  protected groupDepth = 0;
  protected lastPinPrune = 0;
  protected lastHistoryPrune = 0;
  protected webStarts = new Map<string, number>();

  constructor(o: RelayOptions = {}) {
    this.root = o.root ?? defaultRoot();
    this.stateDir = o.stateDir ?? defaultStateDir();
    const cfg = readConfig();
    this.limits = { ...cfg, ...o.limits };
    this.historyDays = o.historyDays ?? cfg.historyDays;
    this.isAlive = o.isAlive ?? pidAlive;
    this.now = o.now ?? (() => new Date());
    this.ancestorsOf = o.ancestorsOf ?? ancestors;
    this.kill = o.kill ?? ((pid, sig) => void process.kill(pid, sig));
    this.webStart = o.webStart;
    for (const d of ["sessions", "inbox", "outbox", "pairs", "shorts"]) {
      fs.mkdirSync(path.join(this.root, d), { recursive: true, mode: 0o700 });
    }
    const stateGroups = path.join(this.stateDir, "groups");
    fs.mkdirSync(stateGroups, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(this.stateDir, "channels"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(this.stateDir, "history", "dm"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(this.stateDir, "pending"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(this.stateDir, "owed"), { recursive: true, mode: 0o700 });
    const legacyGroups = path.join(this.root, "groups");
    if (fs.existsSync(legacyGroups) && legacyGroups !== stateGroups) {
      try {
        for (const f of fs.readdirSync(legacyGroups)) {
          if (!f.endsWith(".json")) continue;
          const src = path.join(legacyGroups, f);
          const dst = path.join(stateGroups, f);
          try {
            if (!fs.existsSync(dst)) fs.copyFileSync(src, dst);
            fs.rmSync(src, { force: true });
          } catch {}
        }
      } catch {}
    }
    this.migrateDmHistory();
  }

  // Pre-A7 threads lived in history/<gid>/dm-*.jsonl; each file moves once into the group-free dm dir.
  protected migrateDmHistory(): void {
    const root = path.join(this.stateDir, "history");
    const dmRoot = path.join(root, "dm");
    let dirs: string[] = [];
    try {
      dirs = fs.readdirSync(root);
    } catch {
      return;
    }
    for (const gid of dirs) {
      if (gid === "dm") continue;
      const dir = path.join(root, gid);
      let files: string[] = [];
      try {
        files = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const f of files) {
        if (!/^dm-.*\.jsonl$/.test(f)) continue;
        const src = path.join(dir, f);
        const dst = path.join(dmRoot, f);
        try {
          if (!fs.existsSync(dst)) {
            fs.renameSync(src, dst);
            continue;
          }
          // Two groups held the same thread: merge by timestamp so neither side loses a line.
          const lines = `${fs.readFileSync(dst, "utf8")}\n${fs.readFileSync(src, "utf8")}`
            .split("\n")
            .filter((l) => l.trim());
          const merged = lines
            .map((l, i) => ({ l, i, ts: this.lineTs(l) }))
            .sort((a, b) => a.ts.localeCompare(b.ts) || a.i - b.i)
            .map((x) => x.l);
          this.write(dst, `${merged.join("\n")}\n`);
          fs.rmSync(src, { force: true });
        } catch {}
      }
    }
  }

  protected lineTs(line: string): string {
    try {
      return String((JSON.parse(line) as { ts?: unknown }).ts ?? "");
    } catch {
      return "";
    }
  }

  pinDir(kind: Kind): string {
    return path.join(this.stateDir, "pins", kind);
  }

  pinPath(kind: Kind, sessionKey: string): string {
    return path.join(this.pinDir(kind), `${sanitizeSessionKey(sessionKey)}.txt`);
  }

  readPin(kind: Kind, sessionKey: string): string | undefined {
    const file = this.pinPath(kind, sessionKey);
    try {
      const raw = fs.readFileSync(file, "utf8").split("\n")[0].trim();
      if (!ID_RE.test(raw)) return undefined;
      try {
        const d = this.now();
        fs.utimesSync(file, d, d);
      } catch {}
      return raw;
    } catch {
      return undefined;
    }
  }

  // The pin's second line: the relay name that conversation goes by, if it has one.
  protected readPinName(kind: Kind, sessionKey: string): string | undefined {
    try {
      return fs.readFileSync(this.pinPath(kind, sessionKey), "utf8").split("\n")[1]?.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  writePin(kind: Kind, sessionKey: string, id: string, name?: string): void {
    const dir = this.pinDir(kind);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = this.pinPath(kind, sessionKey);
    writeAtomic(file, `${id}\n${name ? `${name}\n` : ""}`);
    try {
      const d = this.now();
      fs.utimesSync(file, d, d);
    } catch {}
  }

  removePin(kind: Kind, sessionKey: string): void {
    try {
      fs.rmSync(this.pinPath(kind, sessionKey), { force: true });
    } catch {}
  }

  prunePins(maxAgeMs: number = 30 * 86_400_000): void {
    const pinsRoot = path.join(this.stateDir, "pins");
    if (!fs.existsSync(pinsRoot)) return;
    const now = this.now().getTime();
    try {
      for (const kind of fs.readdirSync(pinsRoot)) {
        const kdir = path.join(pinsRoot, kind);
        try {
          if (!fs.statSync(kdir).isDirectory()) continue;
        } catch {
          continue;
        }
        for (const f of fs.readdirSync(kdir)) {
          if (!f.endsWith(".txt")) continue;
          const p = path.join(kdir, f);
          try {
            if (now - fs.statSync(p).mtimeMs > maxAgeMs) fs.rmSync(p, { force: true });
          } catch {}
        }
      }
    } catch {}
  }

  groupPath(gid: string): string {
    return path.join(this.stateDir, "groups", `${gid}.json`);
  }

  groupLockPath(): string {
    return path.join(this.stateDir, "groups", "topology.lock");
  }

  // A group file written before A7 holds only id and members; the rest is filled from the file itself.
  protected readGroup(file: string, gid: string): Group | undefined {
    const raw = this.readJson<Partial<Group>>(file);
    if (!raw) return undefined;
    let created = typeof raw.created === "number" ? raw.created : 0;
    if (!created) {
      try {
        created = Math.floor(fs.statSync(file).mtimeMs);
      } catch {}
    }
    return {
      id: typeof raw.id === "string" ? raw.id : gid,
      ...(typeof raw.name === "string" && raw.name ? { name: raw.name } : {}),
      members: Array.isArray(raw.members) ? raw.members.filter((m): m is string => typeof m === "string") : [],
      created,
      createdBy: typeof raw.createdBy === "string" ? raw.createdBy : "",
      ...(raw.explicit === true ? { explicit: true } : {}),
      ...(typeof raw.emptySince === "number" ? { emptySince: raw.emptySince } : {}),
    };
  }

  groups(): Group[] {
    const dir = path.join(this.stateDir, "groups");
    if (!fs.existsSync(dir)) return [];
    const out: Group[] = [];
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      const g = this.readGroup(path.join(dir, f), f.slice(0, -5));
      if (g) out.push(g);
    }
    return out.sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
  }

  // Names and gids share one namespace: a name may never look like a gid, so one lookup serves both.
  group(ref: string): Group | undefined {
    const key = ref.trim();
    if (!key) return undefined;
    const byId = GROUP_BAD_RE.test(key) ? undefined : this.readGroup(this.groupPath(key), key);
    if (byId) return byId;
    const want = key.toLowerCase();
    return this.groups().find((g) => g.name?.toLowerCase() === want);
  }

  resolveGroup(ref: string): string {
    const g = this.group(ref);
    if (!g) throw new RelayError(`no group matches "${ref}"`);
    return g.id;
  }

  protected groupByName(name: string): Group | undefined {
    const want = name.trim().toLowerCase();
    return this.groups().find((g) => g.name?.toLowerCase() === want);
  }

  protected newGid(): string {
    const taken = new Set(this.groups().map((g) => g.id));
    let gid = `g${hex(3)}`;
    while (taken.has(gid)) gid = `g${hex(3)}`;
    return gid;
  }

  // "g1f9 \"team\"": enough to tell two candidates apart in an ambiguity error.
  protected groupLabel(gid: string): string {
    const g = this.group(gid);
    return g?.name ? `${gid} "${g.name}"` : gid;
  }

  protected groupList(gids: string[]): string {
    return gids.map((gid) => this.groupLabel(gid)).join(", ");
  }

  groupsOf(id: string): string[] {
    const r = this.readSession(this.p("sessions", `${id}.json`));
    if (!r?.groups?.length) return [];
    const live = new Set(this.groups().map((g) => g.id));
    return r.groups.filter((gid) => live.has(gid));
  }

  pruneGroups(maxAgeMs: number = 30 * 86_400_000): void {
    const dir = path.join(this.stateDir, "groups");
    if (!fs.existsSync(dir)) return;
    const now = this.now().getTime();
    const liveIds = new Set(this.sessions().map((s) => s.id));
    const pinMtimes = new Map<string, number>();
    const pinsRoot = path.join(this.stateDir, "pins");
    if (fs.existsSync(pinsRoot)) {
      try {
        for (const kind of fs.readdirSync(pinsRoot)) {
          const kdir = path.join(pinsRoot, kind);
          try {
            if (!fs.statSync(kdir).isDirectory()) continue;
            for (const f of fs.readdirSync(kdir)) {
              if (!f.endsWith(".txt")) continue;
              const p = path.join(kdir, f);
              try {
                const id = fs.readFileSync(p, "utf8").trim();
                if (ID_RE.test(id)) {
                  const mtime = fs.statSync(p).mtimeMs;
                  pinMtimes.set(id, Math.max(pinMtimes.get(id) ?? 0, mtime));
                }
              } catch {}
            }
          } catch {}
        }
      } catch {}
    }

    for (const g of this.groups()) {
      const surviving = g.members.filter((m) => {
        if (liveIds.has(m)) return true;
        const mt = pinMtimes.get(m);
        return mt !== undefined && now - mt <= maxAgeMs;
      });
      // An explicit group is kept alive on purpose: someone made it to spawn or chat into.
      if (g.explicit) {
        const empty = g.emptySince ?? g.created;
        if (!surviving.length && now - empty > maxAgeMs) {
          this.dropGroup(g.id);
          fs.rmSync(this.channelDir(g.id), { recursive: true, force: true });
        } else if (surviving.length !== g.members.length) {
          this.saveGroup({ ...g, members: surviving });
        }
        continue;
      }
      if (surviving.length < 2) {
        this.dropGroup(g.id);
        fs.rmSync(this.channelDir(g.id), { recursive: true, force: true });
        for (const m of surviving) this.setGroups(m, this.groupsOf(m).filter((x) => x !== g.id));
      } else if (surviving.length !== g.members.length) {
        this.saveGroup({ ...g, members: surviving });
      }
    }
  }

  pinnedIds(): Set<string> {
    const ids = new Set<string>();
    const root = path.join(this.stateDir, "pins");
    if (!fs.existsSync(root)) return ids;
    try {
      for (const kind of fs.readdirSync(root)) {
        const kdir = path.join(root, kind);
        try {
          if (!fs.statSync(kdir).isDirectory()) continue;
          for (const f of fs.readdirSync(kdir)) {
            if (!f.endsWith(".txt")) continue;
            try {
              const id = fs.readFileSync(path.join(kdir, f), "utf8").split("\n")[0].trim();
              if (ID_RE.test(id)) ids.add(id);
            } catch {}
          }
        } catch {}
      }
    } catch {}
    return ids;
  }

  findGroupForMember(id: string): Group | undefined {
    return this.groups().find((g) => g.members.includes(id));
  }

  protected p(...parts: string[]): string {
    return path.join(this.root, ...parts);
  }

  protected readJson<T>(file: string): T | undefined {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8")) as T;
    } catch {
      return undefined;
    }
  }

  // `group` is the pre-A7 field: fold it into `groups` on the way in and never write it again.
  protected readSession(file: string): SessionRecord | undefined {
    const raw = this.readJson<SessionRecord>(file);
    if (!raw) return undefined;
    const list = Array.isArray(raw.groups) ? raw.groups.filter((g): g is string => typeof g === "string") : [];
    if (raw.group && !list.includes(raw.group)) list.push(raw.group);
    const { group: _legacy, ...rest } = raw;
    return { ...rest, groups: [...new Set(list)] };
  }

  // Readers never see a partial file: write a .tmp sibling, then rename.
  protected write(file: string, data: unknown): void {
    writeAtomic(file, data);
  }

  // Cross-process mutex around one read-modify-write. The token in the file is what makes a release
  // safe: a straggler that gave up cannot free the lock of the writer that took over from it.
  protected lock<T>(file: string, fn: () => T): T {
    const lk = `${file}.lock`;
    fs.mkdirSync(path.dirname(lk), { recursive: true, mode: 0o700 });
    const token = `${process.pid}-${hex(6)}`;
    const start = Date.now();
    let held = false;
    for (;;) {
      try {
        fs.writeFileSync(lk, token, { flag: "wx", mode: 0o600 });
        held = true;
        break;
      } catch (e) {
        if ((e as { code?: string }).code !== "EEXIST") throw e;
      }
      try {
        if (Date.now() - fs.statSync(lk).mtimeMs > LOCK_STALE_MS) fs.rmSync(lk, { force: true });
      } catch {}
      if (Date.now() - start > LOCK_STALE_MS) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    }
    try {
      return fn();
    } finally {
      if (held) {
        try {
          if (fs.readFileSync(lk, "utf8") === token) fs.rmSync(lk, { force: true });
        } catch {}
      }
    }
  }

  protected iso(): string {
    return this.now().toISOString();
  }

  sessions(): SessionRecord[] {
    const out: SessionRecord[] = [];
    const dir = this.p("sessions");
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir);
    } catch {
      return out;
    }
    const stale = Date.now() - 60_000;
    for (const f of files) {
      // A forget() that died between its rename and its cleanup leaves a claim behind.
      if (f.endsWith(".json.claim")) {
        const claim = path.join(dir, f);
        try {
          if (fs.statSync(claim).mtimeMs < stale) fs.rmSync(claim, { force: true });
        } catch {}
        continue;
      }
      if (!f.endsWith(".json")) continue;
      const r = this.readSession(path.join(dir, f));
      if (!r) continue;
      if (!this.judgeable(r) || (this.isAlive(r.pid) && this.sameProcess(r))) out.push(r);
      else this.forget(r);
    }
    return out;
  }

  // A record whose pid now belongs to another process is as dead as one whose pid is gone.
  protected sameProcess(r: SessionRecord): boolean {
    if (!r.start) return true;
    const start = procStart(r.pid);
    return !start || start === r.start;
  }

  // Killing needs the opposite default: an unreadable /proc or a missing start is a refusal, not a pass.
  protected verifiedProcess(r: SessionRecord): boolean {
    return !!r.start && procStart(r.pid) === r.start;
  }

  // A record written in another pid namespace describes a process this one cannot see or verify.
  // shortcut: such a record is never reaped while dead; add a heartbeat/TTL (or a cross-namespace
  // probe) if agents ever run in their own pid namespaces.
  protected judgeable(r: SessionRecord): boolean {
    if (!r.ns) return true;
    const mine = ownPidNs();
    return !mine || r.ns === mine;
  }

  get(id: string): SessionRecord | undefined {
    const r = this.readSession(this.p("sessions", `${id}.json`));
    if (r && this.judgeable(r) && (!this.isAlive(r.pid) || !this.sameProcess(r))) {
      this.forget(r);
      return undefined;
    }
    return r;
  }

  findByPid(pids: number[], filter?: ((s: SessionRecord) => boolean) | Kind[]): SessionRecord | undefined {
    const match = typeof filter === "function"
      ? filter
      : Array.isArray(filter)
        ? (s: SessionRecord) => filter.includes(s.kind)
        : undefined;
    const all = this.sessions();
    for (const pid of pids) {
      const r = all.find((s) => s.pid === pid && (!match || match(s)));
      if (r) return r;
    }
    return undefined;
  }

  register(input: RegisterInput): SessionRecord {
    const all = this.sessions();
    const existing = all.find(
      (s) =>
        s.kind === input.kind &&
        (input.scope ? s.scope === input.scope : s.pid === input.pid && this.sameProcess(s)),
    );
    const liveIds = new Set(all.map((s) => s.id));
    if (existing) {
      const pinned = input.session && existing.session !== input.session ? this.readPin(input.kind, input.session) : undefined;
      // A conversation switch (/resume) takes back that conversation's pinned ID and group; the ID it
      // leaves stays pinned to its own conversation.
      if (pinned && pinned !== existing.id && !liveIds.has(pinned)) {
        this.forget(existing);
        return this.register({
          ...input,
          ...(existing.name && !input.name ? { name: existing.name } : {}),
          ...(existing.agent || input.agent ? { agent: { ...existing.agent, ...input.agent } } : {}),
        });
      }
      const saved = input.session && this.readPin(input.kind, input.session) === existing.id
        ? this.readPinName(input.kind, input.session)
        : undefined;
      const name = saved && !this.nameClash(existing.id, saved, this.groupsOf(existing.id)) ? saved : input.name;
      // A pin held by a live session in another process stays with it.
      // An agent's own session title is not pinned: it can change, and the agent passes it every time.
      if (input.session && !pinned) this.writePin(input.kind, input.session, existing.id, saved ?? (input.name ? undefined : existing.name));
      const sessionChanged = existing.session !== undefined && input.session !== undefined && input.session !== existing.session;
      const updated = this.update(existing.id, {
        cwd: input.cwd,
        ...(input.scope ? { scope: input.scope } : {}),
        ...(name ? { name } : {}),
        ...(input.agent ? { agent: { ...existing.agent, ...input.agent } } : {}),
        ...(input.session ? { session: input.session } : {}),
      });
      // A new conversation's old description would mislead, so a session change drops it.
      return sessionChanged && updated.about !== undefined ? this.setAbout(existing.id, "") : updated;
    }
    const pinnedId = input.session ? this.readPin(input.kind, input.session) : undefined;
    let id = pinnedId && !liveIds.has(pinnedId) ? pinnedId : "";
    if (!id) {
      const taken = new Set<string>(liveIds);
      for (const g of this.groups()) for (const m of g.members) taken.add(m);
      for (const pid of this.pinnedIds()) taken.add(pid);
      if (input.id && ID_RE.test(input.id) && !taken.has(input.id)) id = input.id;
      while (!id || taken.has(id)) id = hex(5);
    }
    const saved = input.session && id === pinnedId ? this.readPinName(input.kind, input.session) : undefined;
    if (input.session) this.writePin(input.kind, input.session, id, saved);
    const nowMs = this.now().getTime();
    if (nowMs - this.lastPinPrune > 3600_000) {
      this.lastPinPrune = nowMs;
      this.prunePins();
      this.pruneGroups();
      this.prunePending();
    }
    const above = this.ancestorsOf(input.pid).filter((pid) => pid !== input.pid);
    const p = this.findByPid(above, (s) => s.kind !== "script");
    // A pinned id keeps its seat in every group it held, without a link() call.
    const seat = this.groups().filter((g) => g.members.includes(id)).map((g) => g.id);
    const name = saved && !this.nameClash(id, saved, seat) ? saved : input.name;
    const start = procStart(input.pid);
    const ns = procNs(input.pid);
    const rec: SessionRecord = {
      id,
      kind: input.kind,
      pid: input.pid,
      ...(start ? { start } : {}),
      ...(ns ? { ns } : {}),
      cwd: input.cwd,
      started: this.iso(),
      parent: p ? { id: p.id, kind: p.kind, ...(p.name ? { name: p.name } : {}) } : null,
      ...(seat.length ? { groups: seat } : {}),
      ...(input.scope ? { scope: input.scope } : {}),
      ...(name ? { name } : {}),
      ...(input.session ? { session: input.session } : {}),
      ...(input.agent ? { agent: input.agent } : {}),
    };
    fs.mkdirSync(this.p("inbox", id), { recursive: true, mode: 0o700 });
    this.write(this.p("sessions", `${id}.json`), rec);
    // A spawned agent is preassigned an id and the groups to join; this is where that lands.
    const pend = this.takePending(id);
    if (pend?.name && !rec.name) this.setName(id, pend.name);
    for (const ref of pend?.groups ?? []) {
      try {
        this.addToGroup(ref, id);
      } catch {}
    }
    const gone = this.readGone()[id];
    if (gone) for (const gid of this.groupsOf(id)) this.joinEvent(id, gid, "returned");
    // Read the record back for the groups a pending entry added; get() would reap a not-yet-live pid.
    return this.readSession(this.p("sessions", `${id}.json`)) ?? rec;
  }

  update(id: string, patch: Partial<SessionRecord>): SessionRecord {
    this.self(id);
    const file = this.p("sessions", `${id}.json`);
    return this.lock(file, () => {
      const cur = this.readSession(file);
      if (!cur) throw new RelayError(`session ${id} is not registered`);
      const next = { ...cur, ...patch, id: cur.id };
      this.write(file, next);
      return next;
    });
  }

  // An agent names itself after its role ("Planner"); names stay unique among the peers it shares a group with.
  rename(id: string, raw: string): SessionRecord {
    const name = raw.trim();
    // A hex-looking name would shadow id prefixes in match().
    if (!GROUP_NAME_RE.test(name) || GROUP_BAD_RE.test(name) || /^[0-9a-f]{1,5}$/i.test(name)) {
      throw new RelayError(`invalid name "${raw}": 1-32 letters, digits, spaces or . _ + -, not hex-like`);
    }
    if ([...HUMAN_ALIASES, RELAY_ID, ALL].includes(name.toLowerCase())) throw new RelayError(`name "${name}" is reserved`);
    const clash = this.nameClash(id, name, this.groupsOf(id));
    if (clash) throw new RelayError(`name "${name}" is taken by ${describe(clash)} in a shared group`);
    return this.setName(id, name);
  }

  // An empty or blank string clears the description.
  setAbout(id: string, raw: string): SessionRecord {
    const about = flattenAbout(raw);
    this.self(id);
    const file = this.p("sessions", `${id}.json`);
    return this.lock(file, () => {
      const cur = this.readSession(file);
      if (!cur) throw new RelayError(`session ${id} is not registered`);
      const { about: _old, ...rest } = cur;
      const next: SessionRecord = about ? { ...rest, about } : rest;
      this.write(file, next);
      return next;
    });
  }

  protected nameClash(id: string, name: string, gids: string[]): SessionRecord | undefined {
    return this.sessions().find(
      (s) => s.id !== id && s.name?.toLowerCase() === name.toLowerCase() && this.groupsOf(s.id).some((g) => gids.includes(g)),
    );
  }

  // The record dies with the process, so the name also goes into the conversation's pin.
  protected setName(id: string, name: string): SessionRecord {
    const r = this.update(id, { name });
    if (r.session && this.readPin(r.kind, r.session) === id) this.writePin(r.kind, r.session, id, name);
    return r;
  }

  // Merges into agent instead of replacing it, so a hook's busy flag and a watcher's heartbeat
  // land in one record rather than clobbering each other.
  updateAgent(id: string, patch: Record<string, unknown>): SessionRecord {
    this.self(id);
    const file = this.p("sessions", `${id}.json`);
    return this.lock(file, () => {
      const cur = this.readSession(file);
      if (!cur) throw new RelayError(`session ${id} is not registered`);
      const next = { ...cur, agent: { ...cur.agent, ...patch } };
      this.write(file, next);
      return next;
    });
  }

  // Only a state change writes the record, so a hook firing repeatedly stays quiet.
  setBusy(id: string, busy: boolean): void {
    this.self(id);
    const file = this.p("sessions", `${id}.json`);
    this.lock(file, () => {
      const cur = this.readSession(file);
      if (!cur) throw new RelayError(`session ${id} is not registered`);
      if (cur.agent?.busy === busy) return;
      this.write(file, { ...cur, agent: { ...cur.agent, busy, busyAt: this.now().getTime() } });
    });
  }

  unregister(id: string): void {
    const r = this.readSession(this.p("sessions", `${id}.json`));
    if (r) this.forget(r);
  }

  protected forget(r: SessionRecord, reason = "exited"): void {
    // Claim the record first: two readers that both saw it dead must not announce it twice.
    const file = this.p("sessions", `${r.id}.json`);
    const claim = `${file}.claim`;
    try {
      fs.renameSync(file, claim);
    } catch {
      return;
    }
    const seat = r.groups ?? [];
    try {
      dropLive(this.root, r.id);
      for (const gid of seat) this.leaveEvent(r.id, reason, { gid, kind: r.kind, name: r.name });
      this.abandon(r);
      fs.rmSync(this.p("inbox", r.id), { recursive: true, force: true });
      // The outbox ledger and the burst counters outlive the session: a message it sent may still sit
      // in a live peer's inbox, and whoever settles it later must find the row rather than recreate it.
      // A pinned session keeps its seat for /resume; a deleted one does not come back.
      if (!r.session || reason === "deleted") {
        for (const gid of seat) {
          this.dropFromChannels(gid, r.id);
          this.removeMember(gid, r.id);
        }
      }
    } finally {
      fs.rmSync(claim, { force: true });
    }
  }

  protected liveRecord(id: string): SessionRecord | undefined {
    const r = this.readSession(this.p("sessions", `${id}.json`));
    if (!r) return undefined;
    return this.judgeable(r) && this.isAlive(r.pid) && this.sameProcess(r) ? r : undefined;
  }

  // A group may hold dead ids no reader has reaped yet; drop one from every channel in it.
  protected dropFromChannels(gid: string, id: string): void {
    for (const ch of this.channels(gid)) {
      if (ch.name === ALL || !ch.members.includes(id)) continue;
      this.saveChannel({ ...ch, members: ch.members.filter((m) => m !== id) });
    }
  }

  // Mail still queued for a gone session would read "queued" forever, so the senders learn instead.
  protected abandon(r: SessionRecord): void {
    for (const m of this.pending(r.id)) {
      this.advance(this.ledgerFile(m.from.id, m.id), "withheld", { reason: "receiver exited before delivery" });
    }
  }

  // Raw write without liveness checks; forget() calls this while pruning.
  protected setGroups(id: string, gids: string[]): void {
    const file = this.p("sessions", `${id}.json`);
    this.lock(file, () => {
      const r = this.readSession(file);
      if (!r) return;
      this.write(file, { ...r, groups: [...new Set(gids)] });
    });
  }

  // Membership lives in two places, so both move together: the group file and each session's list.
  protected saveGroup(g: Pick<Group, "id" | "members"> & Partial<Group>): void {
    const members = [...new Set(g.members)];
    const prev = this.group(g.id);
    const explicit = (g.explicit ?? prev?.explicit) === true;
    // A link-made group is only a seam between live sessions: with fewer than two it means nothing.
    if (!explicit && members.length < 2) {
      this.dropGroup(g.id);
      for (const m of members) this.setGroups(m, this.groupsOf(m).filter((x) => x !== g.id));
      return;
    }
    const name = g.name ?? prev?.name;
    const emptySince = members.length ? undefined : (prev?.emptySince ?? this.now().getTime());
    this.write(this.groupPath(g.id), {
      id: g.id,
      ...(name ? { name } : {}),
      members,
      created: g.created ?? prev?.created ?? this.now().getTime(),
      createdBy: g.createdBy ?? prev?.createdBy ?? "",
      ...(explicit ? { explicit: true } : {}),
      ...(emptySince !== undefined ? { emptySince } : {}),
    });
    for (const m of members) this.setGroups(m, [...this.groupsOf(m), g.id]);
  }

  // The low-level removal: bans go with the group, so no later group inherits them.
  protected dropGroup(gid: string): void {
    fs.rmSync(this.groupPath(gid), { force: true });
    this.dropBans(gid);
  }

  protected removeMember(gid: string, id: string): void {
    return this.lockGroups(() => {
      const g = this.group(gid);
      if (g) this.saveGroup({ id: gid, members: g.members.filter((m) => m !== id) });
    });
  }

  match(target: string, pool: SessionRecord[]): SessionRecord[] {
    const t = target.trim().toLowerCase();
    if (!t) return [];
    const exact = pool.filter((s) => s.id === t);
    if (exact.length) return exact;
    const byName = pool.filter((s) => s.name?.toLowerCase() === t);
    if (byName.length) return byName;
    return pool.filter((s) => s.id.startsWith(t));
  }

  protected one(target: string, pool: SessionRecord[]): SessionRecord {
    const m = this.match(target, pool);
    if (m.length === 1) return m[0];
    if (m.length === 0) throw new RelayError(`no session matches "${target}"`);
    throw new RelayError(`"${target}" is ambiguous: ${m.map(describe).join(", ")}`);
  }

  protected self(id: string): SessionRecord {
    const r = this.get(id);
    if (!r) throw new RelayError(`session ${id} is not registered`);
    return r;
  }

  // Group membership is read-modify-write over one file, so two joins at once can split a group or
  // drop a member. Every topology change takes this lock first; reentrant inside one process.
  // shortcut: history appends and notices still run inside it; they are single small writes now that
  // the hourly prune stays out, so the section is far below the stale rule. Deferring them is A5 work.
  protected lockGroups<T>(fn: () => T): T {
    if (this.groupDepth) {
      this.groupDepth++;
      try {
        return fn();
      } finally {
        this.groupDepth--;
      }
    }
    return this.lock(this.groupLockPath(), () => {
      this.groupDepth++;
      try {
        return fn();
      } finally {
        this.groupDepth--;
      }
    });
  }

  // Linking never merges groups; it puts one session into one group the other already has.
  link(selfId: string, peer: string, ref?: string): Group {
    const { g, joined } = this.lockGroups(() => {
      const all = this.sessions();
      const me = this.self(selfId);
      const other = this.one(peer, all.filter((s) => s.id !== selfId && s.kind !== "script"));
      const mine = this.groupsOf(me.id);
      const theirs = this.groupsOf(other.id);
      const shared = mine.find((gid) => theirs.includes(gid));
      if (shared) return { g: this.group(shared)!, joined: false };
      let gid = "";
      if (ref?.trim()) {
        gid = this.resolveGroup(ref);
        if (!mine.includes(gid) && !theirs.includes(gid)) {
          throw new RelayError(`${this.groupLabel(gid)} is not a group of yours or of ${describe(other)}`);
        }
      } else if (theirs.length === 1) gid = theirs[0];
      else if (mine.length === 1) gid = mine[0];
      else if (theirs.length > 1) {
        throw new RelayError(
          `"${peer}" is in ${theirs.length} groups: ${this.groupList(theirs)}; pass group to pick one`,
        );
      } else if (mine.length > 1) {
        throw new RelayError(`you are in ${mine.length} groups: ${this.groupList(mine)}; pass group to pick one`);
      }
      if (gid) {
        const cur = this.group(gid);
        if (!cur) throw new RelayError(`no group ${gid}`);
        const joiner = mine.includes(gid) ? other : me;
        // A banned session can be kicked again by a peer, but never link its way back in.
        if (this.isBanned(gid, joiner.id)) throw new RelayError(`${joiner.id} is banned from group ${gid}`);
        const next: Group = { ...cur, members: [...new Set([...cur.members, joiner.id])] };
        this.saveGroup(next);
        this.joinEvent(joiner.id, gid, "linked");
        return { g: next, joined: true };
      }
      const g: Group = {
        id: this.newGid(),
        members: [me.id, other.id],
        created: this.now().getTime(),
        createdBy: me.id,
      };
      this.saveGroup(g);
      for (const id of g.members) this.joinEvent(id, g.id, "linked");
      return { g, joined: true };
    });
    if (joined) this.startWeb(g.id);
    return g;
  }

  // Kept for /relay unlink: it left the single group, which is leaving every group.
  unlink(selfId: string): void {
    return this.leaveGroup(selfId);
  }

  members(selfId: string): SessionRecord[] {
    const all = this.sessions();
    const mine = new Set(this.groupsOf(selfId));
    if (!mine.size) return [];
    const ids = new Set<string>();
    for (const g of this.groups()) if (mine.has(g.id)) for (const m of g.members) ids.add(m);
    return all.filter((s) => ids.has(s.id));
  }

  // Every live session in any of my groups, without me: what a DM target resolves against.
  protected peersOf(me: SessionRecord, all: SessionRecord[]): SessionRecord[] {
    const mine = new Set(me.groups ?? []);
    if (!mine.size) return [];
    const ids = new Set<string>();
    for (const g of this.groups()) if (mine.has(g.id)) for (const m of g.members) ids.add(m);
    ids.delete(me.id);
    return all.filter((s) => ids.has(s.id));
  }

  // An explicit group outlives its members. A human creator is not a member, so the web UI can make
  // a group to spawn into before any agent exists in it.
  createGroup(by: string, name?: string): Group {
    const creator = by.trim();
    if (!creator) throw new RelayError("createGroup needs a creator");
    return this.lockGroups(() => {
      const label = name?.trim() ? Relay.groupName(name) : undefined;
      if (label && this.groupByName(label)) throw new RelayError(`group name "${label}" is already taken`);
      const now = this.now().getTime();
      const human = HUMAN_ALIASES.includes(creator.toLowerCase());
      const g: Group = {
        id: this.newGid(),
        ...(label ? { name: label } : {}),
        members: human ? [] : [creator],
        created: now,
        createdBy: creator,
        explicit: true,
        ...(human ? { emptySince: now } : {}),
      };
      this.write(this.groupPath(g.id), g);
      if (!human) this.setGroups(creator, [...this.groupsOf(creator), g.id]);
      return g;
    });
  }

  renameGroup(ref: string, name: string): Group {
    const label = Relay.groupName(name);
    return this.lockGroups(() => {
      const g = this.group(ref);
      if (!g) throw new RelayError(`no group matches "${ref}"`);
      const taken = this.groupByName(label);
      if (taken && taken.id !== g.id) throw new RelayError(`group name "${label}" is already taken`);
      const next: Group = { ...g, name: label };
      this.write(this.groupPath(g.id), next);
      return next;
    });
  }

  // The user's delete: members are told, their lists are cleared, channels and history stay behind.
  deleteGroup(ref: string): void {
    const g = this.group(ref);
    if (!g) throw new RelayError(`no group matches "${ref}"`);
    return this.lockGroups(() => {
      const cur = this.group(g.id);
      if (!cur) return;
      for (const id of cur.members) {
        const rec = this.liveRecord(id);
        this.setGroups(id, this.groupsOf(id).filter((x) => x !== g.id));
        this.dropFromChannels(g.id, id);
        if (rec) this.leaveEvent(id, "group deleted", { gid: g.id, kind: rec.kind, name: rec.name });
      }
      this.dropGroup(g.id);
    });
  }

  joinGroup(self: string, ref: string): Group {
    const g = this.lockGroups(() => {
      const gid = this.resolveGroup(ref);
      this.self(self);
      if (this.isBanned(gid, self)) throw new RelayError(`you are banned from group ${gid}`);
      const cur = this.group(gid)!;
      if (cur.members.includes(self)) return cur;
      const next: Group = { ...cur, members: [...cur.members, self] };
      this.saveGroup(next);
      this.joinEvent(self, gid, "joined");
      return next;
    });
    this.startWeb(g.id);
    return g;
  }

  // Pull another live agent in: a ban still blocks, and an unknown id is an error, not a no-op.
  addToGroup(ref: string, id: string): Group {
    const target = id.trim();
    const g = this.lockGroups(() => {
      const gid = this.resolveGroup(ref);
      if (!this.liveRecord(target)) throw new RelayError(`no live session ${target}`);
      if (this.isBanned(gid, target)) throw new RelayError(`${target} is banned from group ${gid}`);
      const cur = this.group(gid)!;
      if (cur.members.includes(target)) return cur;
      const next: Group = { ...cur, members: [...cur.members, target] };
      this.saveGroup(next);
      this.joinEvent(target, gid, "added");
      return next;
    });
    this.startWeb(g.id);
    return g;
  }

  // No ref leaves every group; this replaces unlink(), which only knew about one.
  leaveGroup(self: string, ref?: string): void {
    this.lockGroups(() => {
      const me = this.self(self);
      const gids = ref?.trim() ? [this.resolveGroup(ref)] : this.groupsOf(self);
      for (const gid of gids) {
        const g = this.group(gid);
        if (!g || !g.members.includes(self)) continue;
        this.setGroups(self, this.groupsOf(self).filter((x) => x !== gid));
        this.dropFromChannels(gid, self);
        this.saveGroup({ ...g, members: g.members.filter((m) => m !== self) });
        this.leaveEvent(self, "left", { gid, kind: me.kind, name: me.name });
      }
    });
  }


  // ---- channels: stateDir/channels/<gid>/<name>.json, "#all" is implicit ----

  channelDir(gid: string): string {
    return path.join(this.stateDir, "channels", gid);
  }

  channelPath(gid: string, name: string): string {
    return path.join(this.channelDir(gid), `${name}.json`);
  }

  // Names are what the user typed: printable, 1-32 chars, and never shaped like a gid.
  static groupName(raw: string): string {
    const name = raw.trim();
    if (name !== raw) throw new RelayError(`invalid group name "${raw}": no leading or trailing spaces`);
    if (!GROUP_NAME_RE.test(name) || GROUP_BAD_RE.test(name)) {
      throw new RelayError(`invalid group name "${raw}": 1-32 letters, digits, spaces or . _ + -`);
    }
    if (GID_LIKE_RE.test(name)) throw new RelayError(`invalid group name "${raw}": it looks like a group id`);
    return name;
  }

  // "#dev" or "dev" -> "dev"; rejects anything that could escape the channel dir.
  static channelName(raw: string): string {
    const name = raw.trim().replace(/^#/, "").toLowerCase();
    if (name === ALL) return ALL;
    if (!CHANNEL_RE.test(name)) {
      throw new RelayError(`invalid channel name "${raw}": use letters, digits and dashes, up to 32 chars`);
    }
    return name;
  }

  // "#all" is every group member and has no file of its own.
  channel(gid: string, name: string): Channel | undefined {
    const n = Relay.channelName(name);
    if (n === ALL) {
      const g = this.group(gid);
      return g ? { name: ALL, group: gid, members: [...g.members], banned: [], createdBy: "", created: "" } : undefined;
    }
    const ch = this.readJson<Channel>(this.channelPath(gid, n));
    return ch && Array.isArray(ch.members) ? { ...ch, banned: ch.banned ?? [] } : undefined;
  }

  channels(gid: string): Channel[] {
    const out: Channel[] = [];
    const all = this.channel(gid, ALL);
    if (all) out.push(all);
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.channelDir(gid));
    } catch {
      return out;
    }
    for (const f of files.sort()) {
      if (!f.endsWith(".json")) continue;
      const ch = this.channel(gid, f.slice(0, -5));
      if (ch && ch.name !== ALL) out.push(ch);
    }
    return out;
  }

  channelsOf(gid: string, id: string): string[] {
    return this.channels(gid).filter((c) => c.members.includes(id)).map((c) => c.name);
  }

  // Accepts a group ref (id or name) or a session id: a session answers with its first group.
  groupOf(idOrGid: string): string | undefined {
    const asSession = this.readSession(this.p("sessions", `${idOrGid}.json`));
    if (asSession) return this.groupsOf(idOrGid)[0];
    return this.group(idOrGid)?.id;
  }

  protected saveChannel(ch: Channel): void {
    if (ch.name === ALL) throw new RelayError("#all cannot be stored: it is implicit");
    this.write(this.channelPath(ch.group, ch.name), { ...ch, banned: ch.banned ?? [] });
  }

  // Every live session in one group, whatever else it belongs to.
  protected recordsInGroup(gid: string): SessionRecord[] {
    const g = this.group(gid);
    if (!g) return [];
    const ids = new Set(g.members);
    return this.sessions().filter((s) => ids.has(s.id));
  }

  // A group ref creates a channel for every live member (the web UI); a session id adds its creator.
  createChannel(
    gidOrSelf: string,
    raw: string,
    opts: string[] | { members?: string[]; group?: string } = {},
  ): Channel {
    const name = Relay.channelName(raw);
    if (name === ALL) throw new RelayError("#all always exists");
    const o: { members?: string[]; group?: string } = Array.isArray(opts) ? { members: opts } : opts;
    return this.lockGroups(() => {
      const ref = o.group?.trim() ? this.resolveGroup(o.group) : undefined;
      const gid = ref ?? this.groupOf(gidOrSelf);
      if (!gid) throw new RelayError("not linked to any session, use relay_link first");
      if (this.channel(gid, name)) throw new RelayError(`channel #${name} already exists`);
      const byGroup = !!ref || !!this.group(gidOrSelf);
      const live = this.recordsInGroup(gid);
      // The web UI speaks for the group, so it starts everyone in the channel and is nobody's member.
      const initial = byGroup
        ? [...new Set(o.members ?? live.map((s) => s.id))].filter((id) => live.some((s) => s.id === id))
        : [gidOrSelf].filter((id) => this.liveRecord(id));
      const ch: Channel = {
        name,
        group: gid,
        members: initial,
        banned: [],
        createdBy: byGroup ? HUMAN_ID : gidOrSelf,
        created: this.iso(),
      };
      this.saveChannel(ch);
      for (const id of initial) {
        const rec = this.liveRecord(id);
        this.appendEvent(gid, name, { event: "join", id, kind: rec?.kind ?? "human", name: rec?.name, reason: "created" });
      }
      return ch;
    });
  }

  joinChannel(selfId: string, raw: string, ref?: string): Channel {
    const name = Relay.channelName(raw);
    return this.lockGroups(() => {
      const gid = ref?.trim() ? this.resolveGroup(ref) : this.groupOf(selfId);
      const banGid = gid ? this.bannedIn(selfId, gid) : undefined;
      if (banGid) throw new RelayError(`you are banned from group ${banGid}`);
      if (!gid) throw new RelayError("not linked to any session, use relay_link first");
      if (name === ALL) return this.channel(gid, ALL)!;
      const ch = this.channel(gid, name);
      if (!ch) throw new RelayError(`no channel #${name} in group ${gid}`);
      if (ch.banned.includes(selfId)) throw new RelayError(`you are banned from #${name}`);
      if (ch.members.includes(selfId)) return ch;
      const rec = this.liveRecord(selfId);
      const next = { ...ch, members: [...ch.members, selfId] };
      this.saveChannel(next);
      this.appendEvent(gid, name, { event: "join", id: selfId, kind: rec?.kind ?? "human", name: rec?.name, reason: "joined" });
      return next;
    });
  }

  leaveChannel(selfId: string, raw: string, ref?: string): Channel {
    const name = Relay.channelName(raw);
    return this.lockGroups(() => {
      const gid = ref?.trim() ? this.resolveGroup(ref) : this.groupOf(selfId);
      if (!gid) throw new RelayError("not linked to any session, use relay_link first");
      if (name === ALL) throw new RelayError("every group member is in #all and cannot leave it");
      const ch = this.channel(gid, name);
      if (!ch) throw new RelayError(`no channel #${name} in group ${gid}`);
      if (!ch.members.includes(selfId)) return ch;
      const rec = this.liveRecord(selfId);
      const next = { ...ch, members: ch.members.filter((m) => m !== selfId) };
      this.saveChannel(next);
      this.appendEvent(gid, name, { event: "leave", id: selfId, kind: rec?.kind ?? "human", name: rec?.name, reason: "left" });
      return next;
    });
  }

  deleteChannel(ref: string, raw: string): void {
    const name = Relay.channelName(raw);
    if (name === ALL) throw new RelayError("#all cannot be deleted");
    this.lockGroups(() => {
      const gid = this.resolveGroup(ref);
      const ch = this.channel(gid, name);
      if (!ch) throw new RelayError(`no channel #${name} in group ${gid}`);
      for (const m of ch.members) {
        const rec = this.liveRecord(m);
        const gone = rec ? undefined : this.readGone()[m];
        this.appendEvent(gid, name, {
          event: "leave",
          id: m,
          kind: rec?.kind ?? gone?.kind ?? "human",
          name: rec?.name ?? gone?.name,
          reason: "channel deleted",
        });
      }
      fs.rmSync(this.channelPath(gid, name), { force: true });
    });
  }

  // ---- moderation: stateDir/moderation.json, always written under the topology lock ----

  moderationPath(): string {
    return path.join(this.stateDir, "moderation.json");
  }

  moderation(): Moderation {
    const raw = this.readJson<{ paused?: unknown; banned?: unknown }>(this.moderationPath());
    const paused = Array.isArray(raw?.paused) ? raw.paused.filter((x): x is string => typeof x === "string") : [];
    const banned: Record<string, string[]> = {};
    if (raw?.banned && typeof raw.banned === "object" && !Array.isArray(raw.banned)) {
      for (const [gid, ids] of Object.entries(raw.banned as Record<string, unknown>)) {
        if (Array.isArray(ids)) banned[gid] = ids.filter((x): x is string => typeof x === "string");
      }
    }
    return { paused, banned };
  }

  protected saveModeration(m: Moderation): void {
    this.write(this.moderationPath(), { v: 1, paused: [...new Set(m.paused)], banned: m.banned });
  }

  paused(id: string): boolean {
    return this.moderation().paused.includes(id);
  }

  isBanned(gid: string, id: string): boolean {
    return (this.moderation().banned[gid] ?? []).includes(id);
  }

  // With a group, only that group's ban counts: a pruned group must not mute a later one.
  bannedIn(id: string, gid?: string): string | undefined {
    const banned = this.moderation().banned;
    const gids = gid ? [gid] : Object.keys(banned);
    return gids.find((g) => (banned[g] ?? []).includes(id));
  }

  // A pruned group takes its bans with it, so no fresh group inherits them.
  protected dropBans(gid: string): void {
    if (!(gid in this.moderation().banned)) return;
    this.lockGroups(() => {
      const m = this.moderation();
      if (!(gid in m.banned)) return;
      const banned = { ...m.banned };
      delete banned[gid];
      this.saveModeration({ ...m, banned });
    });
  }

  pause(id: string): void {
    this.lockGroups(() => {
      const m = this.moderation();
      if (!m.paused.includes(id)) this.saveModeration({ ...m, paused: [...m.paused, id] });
    });
  }

  resume(id: string): void {
    this.lockGroups(() => {
      const m = this.moderation();
      if (m.paused.includes(id)) this.saveModeration({ ...m, paused: m.paused.filter((p) => p !== id) });
    });
  }

  // No channel: out of the group, and out of every channel in it.
  kick(ref: string, id: string, channel?: string): void {
    this.lockGroups(() => {
      const gid = this.resolveGroup(ref);
      if (channel === undefined) return this.kickGroup(gid, id, "kicked");
      const name = Relay.channelName(channel);
      if (name === ALL) return this.kickGroup(gid, id, "kicked");
      const ch = this.channel(gid, name);
      if (!ch) throw new RelayError(`no channel #${name} in group ${gid}`);
      if (ch.members.includes(id)) this.saveChannel({ ...ch, members: ch.members.filter((m) => m !== id) });
      this.leaveEvent(id, "kicked", { gid, channel: name });
    });
  }

  protected kickGroup(gid: string, id: string, reason: string): void {
    const rec = this.liveRecord(id);
    this.removeMember(gid, id);
    this.setGroups(id, this.groupsOf(id).filter((x) => x !== gid));
    this.dropFromChannels(gid, id);
    this.leaveEvent(id, reason, { gid, kind: rec?.kind, name: rec?.name });
  }

  ban(ref: string, id: string, channel?: string): void {
    this.lockGroups(() => {
      const gid = this.resolveGroup(ref);
      if (channel === undefined || Relay.channelName(channel) === ALL) {
        const m = this.moderation();
        const cur = m.banned[gid] ?? [];
        if (!cur.includes(id)) this.saveModeration({ ...m, banned: { ...m.banned, [gid]: [...cur, id] } });
        return this.kickGroup(gid, id, "banned");
      }
      const name = Relay.channelName(channel);
      const ch = this.channel(gid, name);
      if (!ch) throw new RelayError(`no channel #${name} in group ${gid}`);
      this.saveChannel({
        ...ch,
        members: ch.members.filter((m) => m !== id),
        banned: ch.banned.includes(id) ? ch.banned : [...ch.banned, id],
      });
      this.leaveEvent(id, "banned", { gid, channel: name });
    });
  }

  unban(ref: string, id: string, channel?: string): void {
    this.lockGroups(() => {
      const gid = this.resolveGroup(ref);
      if (channel === undefined || Relay.channelName(channel) === ALL) {
        const m = this.moderation();
        const cur = m.banned[gid] ?? [];
        if (!cur.includes(id)) return;
        this.saveModeration({ ...m, banned: { ...m.banned, [gid]: cur.filter((b) => b !== id) } });
        return;
      }
      const name = Relay.channelName(channel);
      const ch = this.channel(gid, name);
      if (!ch) throw new RelayError(`no channel #${name} in group ${gid}`);
      if (ch.banned.includes(id)) this.saveChannel({ ...ch, banned: ch.banned.filter((b) => b !== id) });
    });
  }

  // Unregister + drop the conversation pin + SIGTERM, so a web-UI delete really ends the agent.
  deleteAgent(id: string, opts: { kill?: boolean } = {}): DeleteResult {
    const r = this.readSession(this.p("sessions", `${id}.json`));
    if (!r) throw new RelayError(`session ${id} is not registered`);
    // Signal only a process whose /proc identity we can verify: a legacy record or an unreadable /proc is not enough.
    let killed = false;
    let reason: string | undefined;
    if (opts.kill) {
      if (!this.isAlive(r.pid)) reason = "not killed: process already gone";
      else if (!this.judgeable(r) || !this.verifiedProcess(r)) reason = "not killed: process identity unverified";
      else {
        try {
          this.kill(r.pid, "SIGTERM");
          killed = true;
        } catch {}
      }
    }
    if (r.session) this.removePin(r.kind, r.session);
    this.forget(r, "deleted");
    // A spawned agent lives in a tmux session of its own; killing the pid alone would strand the pane.
    if (opts.kill) this.killTmux(id);
    return { killed, ...(reason ? { reason } : {}) };
  }

  // spawn.ts names its session ar-<id>; a missing tmux or session is not an error.
  protected killTmux(id: string): void {
    try {
      const child = spawn("tmux", ["-L", "agent-relay", "kill-session", "-t", `ar-${id}`], {
        detached: true,
        stdio: "ignore",
      });
      child.on("error", () => {});
      child.unref();
    } catch {}
  }

  // ---- presence: history lines, member notices, and a day of gone.json ----

  protected leaveEvent(id: string, reason: string, opts: { gid?: string; channel?: string; kind?: Kind; name?: string } = {}): void {
    const gid = opts.gid;
    if (!gid) return;
    const rec = opts.kind ? undefined : this.liveRecord(id);
    const gone = rec ? undefined : this.readGone()[id];
    const kind = opts.kind ?? rec?.kind ?? gone?.kind ?? "human";
    const name = opts.name ?? rec?.name ?? gone?.name;
    if (opts.channel) {
      this.appendEvent(gid, opts.channel, { event: "leave", id, kind, name, reason });
      return;
    }
    this.appendEvent(gid, ALL, { event: "leave", id, kind, name, reason });
    this.rememberGone({ id, kind, ...(name ? { name } : {}), group: gid, reason, at: this.iso() });
    this.notifyMembers(gid, id, { event: "leave", id, kind, name, reason });
  }

  protected joinEvent(id: string, gid: string, reason: string): void {
    const rec = this.liveRecord(id);
    const gone = this.readGone()[id];
    this.appendEvent(gid, ALL, {
      event: "join",
      id,
      kind: rec?.kind ?? gone?.kind ?? "human",
      name: rec?.name ?? gone?.name,
      reason,
    });
    this.forgetGone(id);
  }

  // One queued copy per live member: a presence line, exempt from hop and pair limits.
  protected notifyMembers(gid: string, exceptId: string, ev: MessageEvent): void {
    const g = this.group(gid);
    if (!g) return;
    for (const m of g.members) {
      if (m === exceptId || !this.liveRecord(m)) continue;
      // The notice is a nudge, not a log: one unread copy per peer per join/leave is enough.
      if (this.pending(m).some((q) => q.event?.id === ev.id && q.event.event === ev.event)) continue;
      this.enqueue({
        v: 1,
        id: messageId(this.now()),
        short: this.allocShort(),
        from: { id: RELAY_ID, kind: "human", name: "relay", parent: null },
        to: m,
        group: gid,
        hop: 0,
        ts: this.iso(),
        text: `${ev.kind} ${ev.id}${ev.name ? ` "${ev.name}"` : ""} left the group`,
        state: "queued",
        event: ev,
      });
    }
  }

  gonePath(): string {
    return path.join(this.stateDir, "gone.json");
  }

  // Entries older than a day are dropped on the way out, so nothing else has to sweep them.
  readGone(): Record<string, GoneEntry> {
    const all = this.readJson<Record<string, GoneEntry>>(this.gonePath()) ?? {};
    const cutoff = this.now().getTime() - GONE_MS;
    const out: Record<string, GoneEntry> = {};
    for (const [id, e] of Object.entries(all)) {
      if (e && typeof e.at === "string" && Date.parse(e.at) >= cutoff) out[id] = e;
    }
    return out;
  }

  gone(id: string): GoneEntry | undefined {
    return this.readGone()[id.trim().toLowerCase()];
  }

  goneList(gid?: string): GoneEntry[] {
    return Object.values(this.readGone())
      .filter((e) => !gid || e.group === gid)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  }

  protected rememberGone(e: GoneEntry): void {
    this.lock(this.gonePath(), () => {
      this.write(this.gonePath(), { ...this.readGone(), [e.id]: e });
    });
  }

  protected forgetGone(id: string): void {
    this.lock(this.gonePath(), () => {
      const all = this.readGone();
      if (!(id in all)) return;
      delete all[id];
      this.write(this.gonePath(), all);
    });
  }

  // ---- history: append-only JSONL, one line per logical message ----

  protected historyDir(gid: string): string {
    return path.join(this.stateDir, "history", gid);
  }

  // DM threads are group-independent: one directory holds every dm-*.jsonl, whatever groups live.
  protected historyPath(gid: string, file: string): string {
    if (file.startsWith("dm-")) return path.join(this.stateDir, "history", "dm", file);
    return path.join(this.historyDir(gid), file);
  }

  historyFile(gid: string, opts: HistoryOptions = {}): string {
    if (opts.dm) {
      for (const id of opts.dm) {
        if (id !== HUMAN_ID && !ID_RE.test(id)) throw new RelayError(`invalid dm id "${id}"`);
      }
      return `dm-${[...new Set(opts.dm)].sort().join("-")}.jsonl`;
    }
    const name = opts.channel ? Relay.channelName(opts.channel) : ALL;
    return `ch-${name}.jsonl`;
  }

  protected appendHistory(gid: string, file: string, line: HistoryLine): void {
    const file_ = this.historyPath(gid, file);
    fs.mkdirSync(path.dirname(file_), { recursive: true, mode: 0o700 });
    // The lock pruneHistory rewrites under, so a sweep can never drop a line appended mid-read.
    this.lock(file_, () => {
      // O_APPEND: one line per write, so concurrent senders interleave lines, never bytes.
      fs.appendFileSync(file_, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    });
    // Never sweep the whole history tree while the caller holds the topology lock.
    if (!this.groupDepth) this.maybePruneHistory();
  }

  appendEvent(gid: string, channel: string, ev: PresenceEvent): void {
    this.appendHistory(gid, `ch-${channel}.jsonl`, {
      v: 1,
      event: ev.event,
      id: ev.id,
      kind: ev.kind,
      ...(ev.name ? { name: ev.name } : {}),
      reason: ev.reason ?? "",
      ts: this.iso(),
    });
  }

  // Every line of one history file, oldest first.
  protected readHistoryFile(gid: string, file: string): HistoryLine[] {
    let raw = "";
    try {
      raw = fs.readFileSync(this.historyPath(gid, file), "utf8");
    } catch {
      return [];
    }
    const lines: HistoryLine[] = [];
    for (const l of raw.split("\n")) {
      const line = this.parseLine(l);
      if (line) lines.push(line);
    }
    return lines;
  }

  protected parseLine(l: string): HistoryLine | undefined {
    if (!l.trim()) return undefined;
    try {
      return JSON.parse(l) as HistoryLine;
    } catch {
      return undefined;
    }
  }

  // The newest `limit` lines that match `before`, read backwards from the end of the file: a chat
  // pane polls this, so a 100k-line channel file must not be parsed on every call.
  protected readTail(gid: string, file: string, limit: number, before?: string): HistoryLine[] {
    let fd = 0;
    try {
      fd = fs.openSync(this.historyPath(gid, file), "r");
    } catch {
      return [];
    }
    const out: HistoryLine[] = [];
    try {
      const chunk = 64 * 1024;
      let pos = fs.fstatSync(fd).size;
      let rest = "";
      while (pos > 0 && out.length < limit) {
        const start = Math.max(0, pos - chunk);
        const len = pos - start;
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, start);
        const parts = (buf.toString("utf8") + rest).split("\n");
        // A chunk can cut a line: its head is incomplete, so it waits for the next read.
        rest = start > 0 ? parts.shift()! : "";
        for (let i = parts.length - 1; i >= 0 && out.length < limit; i--) {
          const line = this.parseLine(parts[i]);
          if (line && (!before || line.ts < before)) out.push(line);
        }
        pos = start;
      }
    } finally {
      fs.closeSync(fd);
    }
    return out.reverse();
  }

  // Oldest first, so a chat pane can append. `before` is an ISO timestamp.
  history(gid: string, opts: HistoryOptions = {}): HistoryLine[] {
    const limit = opts.limit && opts.limit > 0 ? Math.min(Math.floor(opts.limit), 1000) : 50;
    return this.readTail(gid, this.historyFile(gid, opts), limit, opts.before);
  }

  // Every DM thread, newest first. The gid is ignored: a thread outlives the groups of its agents.
  threads(_gid?: string): ChatThread[] {
    let files: string[] = [];
    try {
      files = fs.readdirSync(path.join(this.stateDir, "history", "dm"));
    } catch {
      return [];
    }
    const out: ChatThread[] = [];
    for (const file of files) {
      const name = /^dm-(.+)\.jsonl$/.exec(file);
      if (!name) continue;
      const ids = name[1].split("-").filter(Boolean);
      const participants = ids.filter((id) => id !== HUMAN_ID);
      if (!participants.length) continue;
      const lines = this.readHistoryFile("dm", file);
      if (!lines.length) continue;
      const messages = lines as HistoryMessage[];
      const human =
        ids.includes(HUMAN_ID) || messages.some((l) => l.from?.id === HUMAN_ID || (l.targets ?? []).includes(HUMAN_ID));
      const last = lines[lines.length - 1];
      out.push({ participants, human, count: lines.length, last: last.ts, lastId: String(last.id ?? "") || null });
    }
    return out.sort((x, y) => (y.last ?? "").localeCompare(x.last ?? ""));
  }

  pruneHistory(maxAgeMs: number = this.historyDays * 86_400_000): number {
    const cutoff = new Date(this.now().getTime() - maxAgeMs).toISOString();
    let dropped = 0;
    const dir = path.join(this.stateDir, "history");
    let gids: string[] = [];
    try {
      gids = fs.readdirSync(dir);
    } catch {
      return 0;
    }
    for (const gid of gids) {
      let files: string[] = [];
      try {
        files = fs.readdirSync(path.join(dir, gid));
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.endsWith(".jsonl")) continue;
        const file = path.join(dir, gid, f);
        // Read, filter and rewrite under the same lock every append takes.
        dropped += this.lock(file, () => {
          let raw = "";
          try {
            raw = fs.readFileSync(file, "utf8");
          } catch {
            return 0;
          }
          const keep: string[] = [];
          let n = 0;
          for (const l of raw.split("\n")) {
            if (!l.trim()) continue;
            let ts = "";
            try {
              ts = String((JSON.parse(l) as { ts?: unknown }).ts ?? "");
            } catch {}
            if (ts && ts < cutoff) n++;
            else keep.push(l);
          }
          if (!n) return 0;
          if (!keep.length) fs.rmSync(file, { force: true });
          else this.write(file, `${keep.join("\n")}\n`);
          return n;
        });
      }
    }
    return dropped;
  }

  protected maybePruneHistory(): void {
    const now = this.now().getTime();
    if (now - this.lastHistoryPrune < 3600_000) return;
    this.lastHistoryPrune = now;
    try {
      this.pruneHistory();
    } catch {}
  }

  // ---- pending membership: a spawn writes it before the agent exists ----

  pendingPath(id: string): string {
    return path.join(this.stateDir, "pending", `${id}.json`);
  }

  // A spawned agent gets its id and groups before it starts; register() applies them within seconds.
  addPending(id: string, input: { groups?: string[]; name?: string } = {}): void {
    if (!ID_RE.test(id)) throw new RelayError(`invalid session id "${id}"`);
    const groups = (input.groups ?? []).map((ref) => this.resolveGroup(ref));
    const name = input.name?.trim() || undefined;
    const now = this.now().getTime();
    fs.mkdirSync(path.dirname(this.pendingPath(id)), { recursive: true, mode: 0o700 });
    this.write(this.pendingPath(id), {
      v: 1,
      id,
      groups: [...new Set(groups)],
      ...(name ? { name } : {}),
      at: now,
      expires: now + PENDING_MS,
    });
  }

  // A spawn that failed after writing the entry takes it back, so no later register picks it up.
  removePending(id: string): void {
    fs.rmSync(this.pendingPath(id), { force: true });
  }

  // Consumed at most once: the entry is removed whether or not it is still fresh.
  protected takePending(id: string): { groups: string[]; name?: string } | undefined {
    const raw = this.readJson<{ groups?: unknown; name?: unknown; expires?: unknown }>(this.pendingPath(id));
    if (!raw) return undefined;
    fs.rmSync(this.pendingPath(id), { force: true });
    if (typeof raw.expires === "number" && raw.expires < this.now().getTime()) return undefined;
    const groups = Array.isArray(raw.groups) ? raw.groups.filter((g): g is string => typeof g === "string") : [];
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : undefined;
    return { groups, ...(name ? { name } : {}) };
  }

  prunePending(maxAgeMs: number = PENDING_MS): void {
    const dir = path.join(this.stateDir, "pending");
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir);
    } catch {
      return;
    }
    const now = this.now().getTime();
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      const p = path.join(dir, f);
      try {
        const raw = this.readJson<{ expires?: unknown }>(p);
        const expires = typeof raw?.expires === "number" ? raw.expires : fs.statSync(p).mtimeMs + maxAgeMs;
        if (expires < now) fs.rmSync(p, { force: true });
      } catch {}
    }
  }

  // ---- web UI: started by the first link, exits on its own when the group is empty ----

  protected startWeb(gid: string): void {
    if (process.env.AGENT_RELAY_NO_WEB === "1") return;
    // One start per group per minute: a no-op link must not spawn systemctl again.
    const now = Date.now();
    if (now - (this.webStarts.get(gid) ?? 0) < 60_000) return;
    this.webStarts.set(gid, now);
    if (this.webStart) {
      try {
        this.webStart(gid);
      } catch {}
      return;
    }
    try {
      const child = spawn("systemctl", ["--user", "start", "agent-relay-web.service"], {
        detached: true,
        stdio: "ignore",
      });
      child.on("error", () => {});
      child.unref();
    } catch {}
  }

  // ---- pair counters: one file per sender/receiver, so no process overwrites another's counters ----

  protected pairFile(from: string, to: string): string {
    return this.p("pairs", from, `${to}.json`);
  }

  protected readPair(from: string, to: string): PairState {
    return this.readJson<PairState>(this.pairFile(from, to)) ?? { n: 0, lastAt: "", recent: [] };
  }

  protected writePair(from: string, to: string, st: PairState): void {
    const file = this.pairFile(from, to);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.write(file, st);
  }

  // Reserves the next hop for this pair, or says why the message must be withheld.
  protected takePair(from: string, to: string, limits: Limits): { hop: number; reason?: string } {
    const now = this.now().getTime();
    return this.lock(this.pairFile(from, to), () => {
      const p = this.readPair(from, to);
      const idle = p.lastAt ? now - Date.parse(p.lastAt) : Infinity;
      const n = idle > limits.resetMs ? 0 : p.n;
      const recent = (p.recent ?? []).filter((t) => now - t < limits.windowMs);
      if (n >= limits.pairLimit) return { hop: 0, reason: `${n} messages to you not yet delivered` };
      if (recent.length >= limits.rateLimit) {
        return { hop: 0, reason: `${recent.length} messages to you in ${Math.round(limits.windowMs / 1000)}s` };
      }
      this.writePair(from, to, { n: n + 1, lastAt: new Date(now).toISOString(), recent: [...recent, now] });
      return { hop: n + 1 };
    });
  }

  // ---- ledger ----

  protected ledgerFile(from: string, id: string): string {
    return this.p("outbox", from, `${id}.json`);
  }

  protected writeLedger(from: string, row: LedgerRow): void {
    const file = this.ledgerFile(from, row.id);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.write(file, row);
  }

  // All live ledger rows, dropping rows a terminal state left behind a day ago on the way through.
  protected rows(): { from: string; row: LedgerRow }[] {
    const out: { from: string; row: LedgerRow }[] = [];
    const cutoff = this.now().getTime() - LEDGER_MS;
    let dirs: string[] = [];
    try {
      dirs = fs.readdirSync(this.p("outbox"));
    } catch {
      return out;
    }
    const live = this.liveIds();
    for (const from of dirs) {
      let files: string[] = [];
      try {
        files = fs.readdirSync(this.p("outbox", from));
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.endsWith(".json")) continue;
        const file = this.p("outbox", from, f);
        const row = this.readJson<LedgerRow>(file);
        if (!row) continue;
        // Only a terminal row is safe to forget: a queued one may still be delivered and settled.
        if (TERMINAL_STATES.has(row.state) && Date.parse(row.stateAt ?? row.ts) < cutoff) {
          fs.rmSync(file, { force: true });
          continue;
        }
        out.push({ from, row });
      }
      if (!live.has(from)) this.rmdirIfEmpty(this.p("outbox", from));
    }
    this.prunePairs(live);
    return out;
  }

  // Session ids with a record on disk; whatever no longer has one is what the sweep reaps.
  protected liveIds(): Set<string> {
    const ids = new Set<string>();
    try {
      for (const f of fs.readdirSync(this.p("sessions"))) if (f.endsWith(".json")) ids.add(f.slice(0, -5));
    } catch {}
    return ids;
  }

  protected rmdirIfEmpty(dir: string): void {
    try {
      if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
    } catch {}
  }

  // Pair counters outlive the session that wrote them, so a dead pair file is only age-limited garbage.
  protected prunePairs(live: Set<string>): void {
    let froms: string[] = [];
    try {
      froms = fs.readdirSync(this.p("pairs"));
    } catch {
      return;
    }
    for (const from of froms) {
      const dir = this.p("pairs", from);
      let files: string[] = [];
      try {
        files = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.endsWith(".json")) continue;
        // Only a delivery resets a counter, so one whose receiver is gone is dead weight.
        if (live.has(f.slice(0, -5))) continue;
        const file = path.join(dir, f);
        try {
          // Wall clock, because these files outlive the fake clocks tests run with.
          if (Date.now() - fs.statSync(file).mtimeMs < this.limits.resetMs) continue;
          fs.rmSync(file, { force: true });
        } catch {}
      }
      if (!live.has(from)) this.rmdirIfEmpty(dir);
    }
  }

  // Shorts are unique across the whole root, so a short in any header names one message.
  protected allocShort(): string {
    const dir = this.p("shorts");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.pruneShorts(dir);
    const used = new Set(this.rows().map((r) => r.row.short));
    for (let width = 4; width <= 6; width++) {
      for (let i = 0; i < 20; i++) {
        const s = hex(width);
        if (!used.has(s) && this.claimShort(s)) return s;
      }
    }
    for (;;) {
      const s = hex(8);
      if (this.claimShort(s)) return s;
    }
  }

  // O_EXCL on a per-short file: the loser of a race gets EEXIST and draws again.
  protected claimShort(s: string): boolean {
    try {
      fs.closeSync(fs.openSync(this.p("shorts", s), "wx", 0o600));
      return true;
    } catch (e) {
      if ((e as { code?: string }).code === "EEXIST") return false;
      throw e;
    }
  }

  // One claim file per message, so mtime is its age; wall clock, because the files outlive fake clocks.
  protected pruneShorts(dir: string): void {
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir);
    } catch {
      return;
    }
    if (files.length < 4096) return;
    const cutoff = Date.now() - LEDGER_MS;
    for (const f of files) {
      try {
        if (fs.statSync(path.join(dir, f)).mtimeMs < cutoff) fs.rmSync(path.join(dir, f), { force: true });
      } catch {}
    }
  }

  protected ledgerRow(m: Message): LedgerRow {
    return {
      v: 1,
      id: m.id,
      short: m.short!,
      to: m.to,
      ts: m.ts,
      state: m.state ?? "queued",
      h: hashText(m.text),
      ...(m.inReplyTo ? { inReplyTo: m.inReplyTo } : {}),
      ...(m.expectsReply ? { expectsReply: true } : {}),
      len: Buffer.byteLength(m.text, "utf8"),
      ...(m.notice ? { notice: true as const, reason: m.notice.reason } : {}),
    };
  }

  protected setState(m: Message, state: MsgState): void {
    this.advance(this.ledgerFile(m.from.id, m.id), state);
  }

  // One row, one transition: a late ack cannot overwrite read, a racing supersede cannot undo delivered.
  protected advance(file: string, state: MsgState, extra: Partial<LedgerRow> = {}): boolean {
    return this.lock(file, () => {
      const row = this.readJson<LedgerRow>(file);
      if (!row || STATE_RANK[state] <= STATE_RANK[row.state]) return false;
      this.write(file, { ...row, ...extra, state, stateAt: this.iso() });
      return true;
    });
  }

  protected enqueue(m: Message): void {
    const dir = this.p("inbox", m.to);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.write(path.join(dir, `${m.id}.json`), m);
  }

  protected fromRef(s: SessionRecord): Message["from"] {
    return {
      id: s.id,
      kind: s.kind,
      ...(s.name ? { name: s.name } : {}),
      parent: s.parent ?? null,
    };
  }

  // ---- delivery state ----

  pending(id: string): Message[] {
    const dir = this.p("inbox", id);
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    } catch {
      return [];
    }
    const out: Message[] = [];
    for (const f of files) {
      const m = this.readJson<Message>(path.join(dir, f));
      if (m && (m.state ?? "queued") === "queued") out.push(m);
    }
    return out;
  }

  // Handed to the agent's context: leaves the queue and resets the sender's burst for this pair.
  // Returns false when another process already delivered it, so a second consumer cannot count it twice.
  delivered(m: Message): boolean {
    if (!this.claim(m)) return false;
    this.setState(m, "delivered");
    this.owe(m);
    const from = m.from.onBehalfOf?.id ?? m.from.id;
    // A withheld notice is not a hop: refunding the pair there would undo the refusal it reports.
    if (!m.notice && (m.from.kind !== "script" || m.from.onBehalfOf)) {
      this.lock(this.pairFile(from, m.to), () => {
        this.writePair(from, m.to, { ...this.readPair(from, m.to), n: 0 });
      });
    }
    return true;
  }

  // rename is the cross-process test-and-set: exactly one caller can move the file away.
  protected claim(m: Message): boolean {
    const file = this.p("inbox", m.to, `${m.id}.json`);
    const held = `${file}.${process.pid}.claim`;
    try {
      fs.renameSync(file, held);
    } catch {
      return false;
    }
    fs.rmSync(held, { force: true });
    return true;
  }

  read(m: Message): void {
    fs.rmSync(this.p("inbox", m.to, `${m.id}.json`), { force: true });
    this.setState(m, "read");
  }

  drop(m: Message, state: "superseded" | "withheld"): void {
    fs.rmSync(this.p("inbox", m.to, `${m.id}.json`), { force: true });
    this.setState(m, state);
  }

  // ---- owed replies ----

  protected owedFile(id: string, short: string): string {
    return path.join(this.stateDir, "owed", id, `${short}.json`);
  }

  // A handed-over message that asked for an answer is a debt of its receiver; the user owes nothing.
  // The debt is held by the session an answer would reach, so a shell's question outlives the shell.
  protected owe(m: Message): void {
    if (!m.expectsReply || !m.short || m.to === HUMAN_ID) return;
    const from = replyTo(m);
    if (!from) return;
    const row: OwedRow = { id: m.id, short: m.short, from, ts: m.ts, preview: previewOf(m.text) };
    this.write(this.owedFile(m.to, m.short), row);
  }

  // Oldest first. A row is dropped once its sender is gone: the registry's get() reaps a dead pid,
  // so a reminder never nags for an answer the sender could no longer read. The user has no record
  // to go stale, so their rows only age out.
  owed(id: string): OwedRow[] {
    const dir = path.join(this.stateDir, "owed", id);
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir);
    } catch {
      return [];
    }
    const cutoff = this.now().getTime() - this.historyDays * 86_400_000;
    const out: OwedRow[] = [];
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      const file = path.join(dir, f);
      const row = this.readJson<OwedRow>(file);
      if (!row || Date.parse(row.ts) < cutoff || (row.from.id !== HUMAN_ID && !this.get(row.from.id))) {
        fs.rmSync(file, { force: true });
        continue;
      }
      out.push(row);
    }
    this.rmdirIfEmpty(dir);
    return out.sort((a, b) => a.ts.localeCompare(b.ts));
  }

  dismiss(id: string, ref: string): OwedRow {
    const t = ref.trim().toLowerCase();
    const hit = this.owed(id).find((r) => r.short === t || r.id === t);
    if (!hit) throw new RelayError(`no owed reply matches "${ref}"`);
    fs.rmSync(this.owedFile(id, hit.short), { force: true });
    return hit;
  }

  // A reply naming the message settles the debt, but only for a copy that reached the sender: a withheld
  // copy answered nothing. The user is no session, so their row needs a copy addressed to them or a channel line.
  protected settle(id: string, ref: string, to: string[], channel?: string): void {
    const t = ref.trim().toLowerCase();
    const reached = new Set(to);
    for (const r of this.owed(id)) {
      const got = r.from.id === HUMAN_ID ? reached.has(HUMAN_ID) || Boolean(channel) : reached.has(r.from.id);
      if ((r.short === t || r.id === t) && got) fs.rmSync(this.owedFile(id, r.short), { force: true });
    }
  }

  // The receiver's side of the ledger: copies another session handed to this one, newest first.
  received(id: string, limit = 10): ReceivedRow[] {
    const all = this.rows();
    const names = new Map<string, string>();
    for (const s of this.sessions()) if (s.name) names.set(s.id, s.name);
    const answered = new Set(all.filter((r) => r.from === id && r.row.inReplyTo).map((r) => r.row.inReplyTo!));
    return all
      .filter((r) => r.row.to === id && !r.row.notice && (r.row.state === "delivered" || r.row.state === "read"))
      .map((r) => ({
        id: r.row.id,
        short: r.row.short,
        from: r.from,
        ...(names.get(r.from) ? { name: names.get(r.from)! } : {}),
        ts: r.row.ts,
        answered: answered.has(r.row.short),
      }))
      .sort((a, b) => b.ts.localeCompare(a.ts))
      .slice(0, limit);
  }

  unread(id: string): Record<string, number> {
    const out: Record<string, number> = {};
    for (const m of this.pending(id)) {
      const from = m.from.onBehalfOf?.id ?? m.from.id;
      out[from] = (out[from] ?? 0) + 1;
    }
    return out;
  }

  // A human spoke to this session, so every peer's unanswered run against it is over.
  markHuman(id: string): void {
    this.self(id);
    this.resetPairs(id);
  }

  protected resetPairs(id: string): void {
    fs.rmSync(this.p("pairs", id), { recursive: true, force: true });
    for (const from of fs.readdirSync(this.p("pairs"))) {
      fs.rmSync(this.p("pairs", from, `${id}.json`), { force: true });
    }
  }

  // Ledger rows carry no history id: each target's copy is its row nearest the line's ts, since copies are written ms apart.
  // shortcut: ledger rows are pruned a day after settling, so older lines get no receipts; persist them in history if that matters.
  receipts(lines: Pick<HistoryMessage, "from" | "targets" | "ts">[]): Receipt[][] {
    const cache = new Map<string, LedgerRow[]>();
    const rowsOf = (from: string): LedgerRow[] => {
      let rows = cache.get(from);
      if (rows) return rows;
      rows = [];
      try {
        for (const f of fs.readdirSync(this.p("outbox", from))) {
          const row = f.endsWith(".json") ? this.readJson<LedgerRow>(this.p("outbox", from, f)) : undefined;
          if (row && !row.notice) rows.push(row);
        }
      } catch {}
      cache.set(from, rows);
      return rows;
    };
    return lines.map((line) => {
      const t = Date.parse(line.ts);
      return line.targets.flatMap((to) => {
        let best: LedgerRow | undefined;
        let gap = 2000;
        for (const r of rowsOf(line.from.id)) {
          const d = Math.abs(Date.parse(r.ts) - t);
          if (r.to === to && d < gap) [best, gap] = [r, d];
        }
        return best ? [{ id: to, state: best.state, ...(best.stateAt ? { at: best.stateAt } : {}) }] : [];
      });
    });
  }

  status(fromId: string, ref?: string): StatusRow[] {
    const rows = this.rows().filter((r) => r.from === fromId);
    const toRow = (row: LedgerRow): StatusRow => ({
      id: row.id,
      short: row.short,
      to: row.to,
      ts: row.ts,
      state: row.state,
      ...(row.stateAt ? { stateAt: row.stateAt } : {}),
      ...(row.reason ? { reason: row.reason } : {}),
      ...(row.inReplyTo ? { inReplyTo: row.inReplyTo } : {}),
      ...(row.expectsReply ? { expectsReply: true } : {}),
    });
    if (!ref?.trim()) {
      return rows
        .sort((a, b) => Date.parse(b.row.ts) - Date.parse(a.row.ts))
        .slice(0, 10)
        .map((r) => toRow(r.row));
    }
    const t = ref.trim().toLowerCase();
    const pool = rows.map((r) => r.row);
    const pick =
      pool.filter((r) => r.short === t) .length ? pool.filter((r) => r.short === t)
      : pool.filter((r) => r.id === t).length ? pool.filter((r) => r.id === t)
      : pool.filter((r) => r.short.startsWith(t)).length ? pool.filter((r) => r.short.startsWith(t))
      : pool.filter((r) => r.id.startsWith(t));
    if (pick.length === 1) return [toRow(pick[0])];
    if (pick.length === 0) throw new RelayError(`no message matches "${ref}"`);
    throw new RelayError(`"${ref}" is ambiguous: ${pick.map((r) => r.short).join(", ")}`);
  }

  // Refs resolve against the sender's own ledger only; a foreign row must never shadow one of ours.
  protected findRow(fromId: string, ref: string): LedgerRow | undefined {
    const t = ref.trim().toLowerCase();
    if (!t) return undefined;
    const rows = this.rows()
      .filter((r) => r.from === fromId)
      .map((r) => r.row);
    const one = (hit: LedgerRow[]): LedgerRow | undefined => {
      if (hit.length > 1) throw new RelayError(`"${ref}" is ambiguous: ${hit.map((r) => r.short).join(", ")}`);
      return hit[0];
    };
    return (
      one(rows.filter((r) => r.short === t)) ??
      one(rows.filter((r) => r.id === t)) ??
      one(rows.filter((r) => r.short.startsWith(t))) ??
      one(rows.filter((r) => r.id.startsWith(t)))
    );
  }

  // Resolves the refs of one send once, so each copy can claim only the victim sent to its receiver.
  protected resolveRefs(fromId: string, refs: string[]): LedgerRow[] {
    const out: LedgerRow[] = [];
    for (const ref of refs) {
      const row = this.findRow(fromId, ref);
      if (row) out.push(row);
    }
    return out;
  }

  // Drops a still-queued victim from the receiver's inbox; a delivered one only keeps the flag.
  protected supersedeOne(fromId: string, row: LedgerRow): string {
    fs.rmSync(this.p("inbox", row.to, `${row.id}.json`), { force: true });
    // Losing this race to a delivery is fine: the guard keeps whichever happened first.
    this.advance(this.ledgerFile(fromId, row.id), "superseded");
    // A victim that was handed over may still owe a reply; the cold copy takes its debt with it.
    fs.rmSync(this.owedFile(row.to, row.short), { force: true });
    return row.short;
  }

  protected findDuplicate(from: string, to: string, text: string, limits: Limits): LedgerRow | undefined {
    const h = hashText(text);
    const now = this.now().getTime();
    const rows = this.rows()
      .filter((r) => r.from === from && r.row.to === to && r.row.h === h && !r.row.notice)
      .sort((a, b) => Date.parse(b.row.ts) - Date.parse(a.row.ts));
    const last = rows[0]?.row;
    if (!last) return undefined;
    if (last.state === "queued") return last;
    return now - Date.parse(last.ts) <= limits.dedupeMs ? last : undefined;
  }

  // A list names several peers and/or the user; channels and "all" stay single targets.
  protected resolveTargets(
    me: SessionRecord,
    all: SessionRecord[],
    peers: SessionRecord[],
    to: string,
  ): {
    targets: SessionRecord[];
    channel?: string;
    gid?: string;
    failed?: { to: string; reason: string }[];
    rewritten?: boolean;
  } {
    const raw = to.trim();
    if (raw.startsWith("#") || raw.toLowerCase() === ALL) return this.resolveOne(me, all, peers, raw);
    // A session name may hold spaces, so a list only splits when the whole string matches nothing.
    if (!/[,\s]/.test(raw)) return this.asAll(me, all, peers, this.resolveOne(me, all, peers, raw));
    try {
      return this.asAll(me, all, peers, this.resolveOne(me, all, peers, raw));
    } catch {}
    const targets: SessionRecord[] = [];
    const failed: { to: string; reason: string }[] = [];
    const seen = new Set<string>();
    // A comma wins as the separator, so a session name with a space survives in a list.
    const parts = raw.includes(",") ? raw.split(",") : raw.split(/\s+/);
    for (const part of parts.map((p) => p.trim()).filter(Boolean)) {
      if (part.startsWith("#") || part.toLowerCase() === ALL) {
        throw new RelayError(`"${part}" is a channel; a channel send cannot be combined with peers`);
      }
      // Reaching yourself is not a send, and the user is never their own target.
      if (part === me.id || (me.kind === "human" && HUMAN_ALIASES.includes(part.toLowerCase()))) continue;
      try {
        for (const one of this.resolveOne(me, all, peers, part).targets) {
          if (seen.has(one.id)) continue;
          seen.add(one.id);
          targets.push(one);
        }
      } catch (e) {
        failed.push({ to: part, reason: e instanceof RelayError ? e.message : String(e) });
      }
    }
    // Nothing resolved is a failed send, not a silent no-op.
    if (!targets.length) throw new RelayError(failed[0]?.reason ?? "empty target list");
    if (!failed.length) return this.asAll(me, all, peers, { targets });
    return { targets, failed };
  }

  // Targets covering every live member of my only group are that group's #all, not a new DM thread.
  protected asAll<T extends { targets: SessionRecord[]; channel?: string }>(
    me: SessionRecord,
    all: SessionRecord[],
    peers: SessionRecord[],
    r: T,
  ): T | (ReturnType<Relay["resolveOne"]> & { rewritten: true }) {
    if (r.channel !== undefined || me.kind === "human" || me.groups?.length !== 1) return r;
    const members = this.group(me.groups[0])?.members;
    if (!members) return r;
    // Compare with what #all reaches: live sessions in the group, not exited pinned seats.
    const others = all.filter((s) => s.id !== me.id && members.includes(s.id));
    const ids = new Set(others.map((s) => s.id));
    if (others.length && r.targets.length === others.length && r.targets.every((t) => ids.has(t.id))) {
      return { ...this.resolveOne(me, all, peers, `#${ALL}`), rewritten: true };
    }
    return r;
  }

  // "#dev" resolves in my only group; "#dev@team" picks one; two or more groups is an error.
  protected channelGroup(me: SessionRecord, ref: string | undefined, channel: string): string {
    const mine = me.groups ?? [];
    const where = channel === ALL ? "#all" : `#${channel}`;
    if (ref) {
      const gid = this.resolveGroup(ref);
      if (me.kind !== "human" && !mine.includes(gid)) {
        throw new RelayError(`you are not in group ${this.groupLabel(gid)}`);
      }
      return gid;
    }
    if (!mine.length) throw new RelayError("not linked to any session, use relay_link first");
    if (mine.length === 1) return mine[0];
    throw new RelayError(`${where} is in ${mine.length} groups: ${this.groupList(mine)}; use ${where}@<group>`);
  }

  protected resolveOne(
    me: SessionRecord,
    all: SessionRecord[],
    peers: SessionRecord[],
    to: string,
  ): { targets: SessionRecord[]; channel?: string; gid?: string } {
    const raw = to.trim();
    if (raw.startsWith("#") || raw.toLowerCase() === ALL) {
      const { name, ref } = splitChannelRef(raw);
      const gid = this.channelGroup(me, ref, name);
      const ch = name === ALL ? undefined : this.channel(gid, name);
      if (name !== ALL && !ch) throw new RelayError(`no channel #${name} in group ${this.groupLabel(gid)}`);
      // The web UI speaks for the user, who is in every channel of the group.
      if (ch && me.kind !== "human" && !ch.members.includes(me.id)) {
        throw new RelayError(`you are not a member of #${name}; call relay_channel with action join first`);
      }
      const ids = new Set(ch ? ch.members : (this.group(gid)?.members ?? []));
      return { targets: all.filter((s) => s.id !== me.id && ids.has(s.id)), channel: name, gid };
    }
    // A DM thread has no group: the user reads it wherever its agents are.
    if (HUMAN_ALIASES.includes(raw.toLowerCase())) {
      if (me.kind === "human") throw new RelayError('"human" is you, send to a session or a channel');
      const gid = me.groups?.[0];
      if (!gid) throw new RelayError("not linked to any session, use relay_link first");
      return { targets: [this.humanRecord(gid)] };
    }
    const inGroup = this.match(to, peers);
    if (inGroup.length === 1) return { targets: inGroup };
    if (inGroup.length > 1) throw new RelayError(`"${to}" is ambiguous: ${inGroup.map(describe).join(", ")}`);
    const awaiting = all.filter((s) => s.id !== me.id && s.kind === "script" && s.agent?.awaiting === me.id);
    const scripts = this.match(to, awaiting);
    if (scripts.length === 1) return { targets: scripts };
    if (scripts.length > 1) throw new RelayError(`"${to}" is ambiguous: ${scripts.map(describe).join(", ")}`);
    const gone = this.gone(raw);
    if (gone) throw new RelayError(`${gone.id} is gone (${gone.reason} ${clock(gone.at).slice(0, 5)})`);
    if (!peers.length) throw new RelayError("not linked to any session, use relay_link first");
    const outside = this.match(to, all.filter((s) => s.id !== me.id));
    throw new RelayError(
      outside.length ? `"${to}" is not in any of your groups, use relay_link first` : `no session matches "${to}"`,
    );
  }

  send(fromId: string, to: string, text: string, hopLimit?: number, opts: SendOptions = {}): SendResult {
    const me = this.self(fromId);
    if (this.paused(me.id)) throw new RelayError("this session is paused; ask the user to resume it before sending");
    const banGid = (me.groups ?? []).map((gid) => this.bannedIn(me.id, gid)).find((gid) => gid !== undefined);
    if (banGid) throw new RelayError(`you are banned from group ${banGid}`);
    return this.sendAs(me, to, text, hopLimit, opts);
  }

  // The user is not a session: no pid, no pair budget, no inbox, only a group to write history into.
  protected humanRecord(gid: string): SessionRecord {
    return { id: HUMAN_ID, kind: "human", pid: 0, cwd: "", started: this.iso(), groups: [gid], name: "you", parent: null };
  }

  // A DM thread is its agents, sorted; the user observes every thread without joining one.
  protected threadOf(me: SessionRecord, targets: string[]): string[] {
    const ids = new Set<string>();
    if (me.kind !== "human") ids.add(me.id);
    for (const id of targets) if (id !== HUMAN_ID) ids.add(id);
    return [...ids].sort();
  }

  // The web UI speaks as kind "human"; nothing about it is a session except its group.
  sendHuman(ref: string, to: string, text: string, opts: SendOptions = {}): SendResult {
    const gid = this.resolveGroup(ref);
    return this.sendAs(this.humanRecord(gid), to, text, undefined, opts);
  }

  protected sendAs(me: SessionRecord, to: string, text: string, hopLimit?: number, opts: SendOptions = {}): SendResult {
    const all = this.sessions();
    if (me.kind !== "human" && !all.some((s) => s.id === me.id)) throw new RelayError(`session ${me.id} is not registered`);
    const limits = hopLimit ? { ...this.limits, pairLimit: hopLimit } : this.limits;
    const { targets, channel, gid, failed = [], rewritten } = this.resolveTargets(me, all, this.peersOf(me, all), to);
    const capped = capText(text);
    // Refs are resolved before any copy is written, and a send that replaces something is never a duplicate.
    const victims = opts.supersedes?.length ? this.resolveRefs(me.id, opts.supersedes) : [];
    const revoked = opts.cancels?.length ? this.resolveRefs(me.id, opts.cancels) : [];
    const carriesRefs = victims.length > 0 || revoked.length > 0 || Boolean(opts.inReplyTo);
    const result: SendResult = { targets: [], msgs: [] };
    // A target that did not resolve (gone, unknown) is reported like a withheld one.
    const withheld: { to: string; reason: string }[] = [...failed];

    // A user post names the thread its agents form; an agent's own DM header stays as it was.
    const thread = me.kind === "human" && !channel ? this.threadOf(me, targets.map((t) => t.id)) : undefined;
    const sent: Message[] = [];
    for (const t of targets) {
      // The user owns no process: no inbox, no pair budget, no duplicate run; the history line is delivery.
      if (t.kind === "human") {
        const msg = this.compose(me, t, capped, 0, opts, victims, revoked, channel, thread);
        msg.state = "delivered";
        this.writeLedger(me.id, { ...this.ledgerRow(msg), stateAt: msg.ts });
        sent.push(msg);
        result.targets.push(t.id);
        result.msgs.push({ to: t.id, id: msg.id, short: msg.short! });
        continue;
      }
      const dup = carriesRefs || me.kind === "human" ? undefined : this.findDuplicate(me.id, t.id, capped, limits);
      if (dup) {
        result.deduped = { to: t.id, id: dup.id, short: dup.short };
        continue;
      }
      const taken = me.kind === "human" ? { hop: 0 } : this.takePair(me.id, t.id, limits);
      if (taken.reason) {
        withheld.push({ to: t.id, reason: taken.reason });
        this.withhold(me, t, capped, taken.reason, limits);
        continue;
      }
      const msg = this.compose(me, t, capped, taken.hop, opts, victims, revoked, channel, thread);
      // Row first: the receiver may settle the message the moment it lands.
      this.writeLedger(me.id, this.ledgerRow(msg));
      this.enqueue(msg);
      sent.push(msg);
      result.targets.push(t.id);
      result.msgs.push({ to: t.id, id: msg.id, short: msg.short! });
    }

    if (sent.length) this.recordSend(me, rewritten ? ALL : to, channel, capped, sent, gid);
    if (sent.length && opts.inReplyTo) this.settle(me.id, opts.inReplyTo, sent.map((m) => m.to), channel);
    // Like markHuman: a person spoke, so every peer's unanswered run against the receivers is over.
    if (me.kind === "human") for (const m of sent) this.resetPairs(m.to);

    if (withheld.length) {
      result.withheld = withheld;
      if (!result.msgs.length && !result.deduped) {
        throw new RelayError(`message withheld: ${withheld[0].reason}. Ask the user before continuing`);
      }
    }
    return result;
  }

  // One history line per logical send (targets[]), in the one file its agents name.
  protected recordSend(
    me: SessionRecord,
    to: string,
    channel: string | undefined,
    text: string,
    sent: Message[],
    gid?: string,
  ): void {
    const group = gid ?? me.groups?.[0];
    if (!group) return;
    const head = sent[0];
    const line: HistoryMessage = {
      v: 1,
      id: head.id,
      short: head.short!,
      from: { id: me.id, kind: me.kind, ...(me.name ? { name: me.name } : {}) },
      to,
      targets: sent.map((m) => m.to),
      hop: Math.max(...sent.map((m) => m.hop)),
      ts: head.ts,
      text,
      ...(channel ? { channel } : {}),
      ...(head.inReplyTo ? { inReplyTo: head.inReplyTo } : {}),
      ...(head.expectsReply ? { expectsReply: true } : {}),
      ...(head.supersedes?.length ? { supersedes: head.supersedes } : {}),
      ...(head.cancels?.length ? { cancels: head.cancels } : {}),
    };
    if (channel) {
      this.appendHistory(group, `ch-${channel}.jsonl`, line);
      return;
    }
    // One agent and the user share a pair file; two or more agents name their own thread.
    const agents = this.threadOf(me, line.targets);
    if (!agents.length) return;
    const ids = agents.length === 1 ? [agents[0], HUMAN_ID] : agents;
    this.appendHistory(group, this.historyFile(group, { dm: ids }), line);
  }

  protected compose(
    me: SessionRecord,
    t: SessionRecord,
    text: string,
    hop: number,
    opts: SendOptions,
    victims: LedgerRow[],
    revoked: LedgerRow[],
    channel?: string,
    thread?: string[],
  ): Message {
    // One copy per receiver: only the one whose receiver holds the victim may claim the replacement.
    const supersedes = victims.filter((r) => r.to === t.id).map((r) => this.supersedeOne(me.id, r));
    const cancels = revoked.filter((r) => r.to === t.id).map((r) => this.supersedeOne(me.id, r));
    return {
      v: 1,
      id: messageId(this.now()),
      short: this.allocShort(),
      from: this.fromRef(me),
      to: t.id,
      ...(me.groups?.length ? { group: me.groups[0] } : {}),
      hop,
      ts: this.iso(),
      text,
      state: "queued",
      ...(channel ? { channel } : {}),
      ...(thread?.length ? { thread } : {}),
      ...(opts.inReplyTo ? { inReplyTo: opts.inReplyTo } : {}),
      ...(opts.expectsReply ? { expectsReply: true } : {}),
      ...(supersedes.length ? { supersedes } : {}),
      ...(cancels.length ? { cancels } : {}),
    };
  }

  // The sender is refused, but the receiver still learns a message was dropped.
  protected withhold(me: SessionRecord, t: SessionRecord, text: string, reason: string, limits: Limits): void {
    const now = this.now().getTime();
    const recent = this.rows().some(
      (r) => r.from === me.id && r.row.to === t.id && r.row.notice && now - Date.parse(r.row.ts) < limits.windowMs,
    );
    const refused: Message = {
      v: 1,
      id: messageId(this.now()),
      short: this.allocShort(),
      from: this.fromRef(me),
      to: t.id,
      hop: 0,
      ts: this.iso(),
      text: capText(text),
      state: "withheld",
    };
    this.writeLedger(me.id, { ...this.ledgerRow(refused), reason });
    if (recent) return;
    const notice: Message = {
      v: 1,
      id: messageId(this.now()),
      short: this.allocShort(),
      from: this.fromRef(me),
      to: t.id,
      hop: 0,
      ts: this.iso(),
      text: `message withheld: ${reason}. Ask the user before continuing.`,
      state: "queued",
      notice: { reason, preview: refused.text.slice(0, 120), bytes: Buffer.byteLength(refused.text, "utf8") },
    };
    this.writeLedger(me.id, this.ledgerRow(notice));
    this.enqueue(notice);
  }

  sendScript(
    to: string,
    text: string,
    opts?: { fromId?: string; name?: string; reply?: boolean; onBehalfOf?: string; expectsReply?: boolean },
  ): Message {
    const all = this.sessions();
    const liveAgents = all.filter((s) => s.kind !== "script");
    const matched = this.match(to, liveAgents);
    if (matched.length === 0) throw new RelayError(`no session matches "${to}"`);
    if (matched.length > 1) throw new RelayError(`"${to}" is ambiguous: ${matched.map(describe).join(", ")}`);
    const target = matched[0];
    const behalf = opts?.onBehalfOf ? this.get(opts.onBehalfOf) : undefined;
    // A script is that agent's shell: it may not deliver what the agent's own relay_send cannot.
    if (behalf) {
      if (this.paused(behalf.id)) throw new RelayError("this session is paused; ask the user to resume it before sending");
      const banGid = this.bannedIn(behalf.id);
      if (banGid) throw new RelayError(`you are banned from group ${banGid}`);
    }
    // A script acting for an agent shares that agent's pair budget.
    const hop = behalf ? this.takePair(behalf.id, target.id, this.limits) : { hop: 0 };
    if (hop.reason) {
      if (behalf) this.withhold(behalf, target, text, hop.reason, this.limits);
      throw new RelayError(`message withheld: ${hop.reason}. Ask the user before continuing`);
    }
    const msg: Message = {
      v: 1,
      id: messageId(this.now()),
      short: this.allocShort(),
      from: {
        id: opts?.fromId ?? hex(5),
        kind: "script",
        ...(opts?.name ? { name: opts.name } : {}),
        ...(behalf ? { onBehalfOf: { id: behalf.id, kind: behalf.kind, ...(behalf.name ? { name: behalf.name } : {}) } } : {}),
      },
      to: target.id,
      hop: hop.hop,
      ts: this.iso(),
      text: capText(text),
      state: "queued",
      ...(opts?.reply ? { reply: true } : {}),
      ...(opts?.expectsReply ? { expectsReply: true } : {}),
    };
    this.writeLedger(msg.from.id, this.ledgerRow(msg));
    this.enqueue(msg);
    return msg;
  }

  // deliver returns false to keep the message and stop until the next event or poll.
  watch(id: string, deliver: (m: Message) => boolean | Promise<boolean>, pollMs = 3000): Watcher {
    const dir = this.p("inbox", id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let running: Promise<void> | undefined;
    let again = false;
    let closed = false;

    const pass = async (): Promise<void> => {
      // Paused by the user: hold everything until resume, then the poll tick picks it up.
      if (this.paused(id)) return;
      do {
        again = false;
        let files: string[];
        try {
          files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
        } catch {
          return;
        }
        for (const f of files) {
          if (closed) return;
          const file = path.join(dir, f);
          const msg = this.readJson<Message>(file);
          if (!msg) {
            fs.rmSync(file, { force: true });
            continue;
          }
          let ok = false;
          try {
            ok = await deliver(msg);
          } catch {
            ok = false;
          }
          if (!ok) return;
          this.delivered(msg);
        }
      } while (again && !closed);
    };

    const drain = (): Promise<void> => {
      if (running) {
        again = true;
        return running;
      }
      running = pass().finally(() => {
        running = undefined;
      });
      return running;
    };

    const fsw = fs.watch(dir, () => void drain());
    const timer = setInterval(() => void drain(), pollMs);
    timer.unref?.();
    return {
      close() {
        closed = true;
        fsw.close();
        clearInterval(timer);
      },
      drain,
    };
  }
}