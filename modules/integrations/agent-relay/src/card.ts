import { ID_RE, ancestors, type Relay, type SessionRecord } from "./core.ts";
import { readLive, readTool, type LiveRecord } from "./live.ts";
import { SPAWN_SOCKET } from "./spawn.ts";

const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");
const { execFile } = process.getBuiltinModule("node:child_process") as typeof import("node:child_process");

export type AgentStatus = "gone" | "paused" | "working" | "idle" | "unknown";

export interface AgentCard {
  id: string;
  kind: string;
  name: string | null;
  about: string | null;
  status: AgentStatus;
  started: string | null;
  cwd: string | null;
  branch: string | null;
  groups: { id: string; name: string | null }[];
  parent: { id: string; kind: string; name: string | null; known: boolean } | null;
  tool: { name: string; detail: string | null; startedAt: number } | null;
  waiting: { unread: number; owed: number };
  model: string | null;
  effort: string | null;
  contextPct: number | null;
  limits: {
    provider: string;
    account: string;
    windows: { label: string; util: number; resetsAt: number | null; exhaustsAt: number | null; stale: boolean }[];
  } | null;
  attach: string | null;
  gone: { reason: string; at: string } | null;
}

// Pi provider ids -> alimit providers, copied from integrations/alimit/pi-agent.ts.
const PROVIDERS: Record<string, string> = {
  anthropic: "claude",
  "google-antigravity": "antigravity",
  "opencode-go": "opencode-go",
  ollama: "ollama",
  openrouter: "openrouter",
};

const MULTI_PROVIDER_AGENTS = new Set(["pi-agent", "opencode"]);

export function gitBranch(cwd: string): string | null {
  try {
    let dir = path.resolve(cwd);
    while (true) {
      const dot = path.join(dir, ".git");
      let st: ReturnType<typeof fs.statSync> | undefined;
      try {
        st = fs.statSync(dot);
      } catch {}
      if (st) {
        let gitDir = dot;
        if (st.isFile()) {
          const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dot, "utf8"));
          if (!m) return null;
          gitDir = path.resolve(dir, m[1].trim());
        } else if (!st.isDirectory()) {
          return null;
        }
        const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
        const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
        if (ref) return ref[1].trim() || null;
        if (/^[0-9a-f]{40}$/i.test(head)) return head.slice(0, 8).toLowerCase();
        return null;
      }
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  } catch {
    return null;
  }
}

function providerFor(rec: SessionRecord, live: LiveRecord | undefined): string | null {
  if (rec.kind === "claude") return "claude";
  if (rec.kind === "agy") return "antigravity";
  if (rec.kind === "pi" || rec.kind === "opencode") {
    const mapped = live && typeof live.provider === "string" ? PROVIDERS[live.provider] : undefined;
    return mapped ?? null;
  }
  return null;
}

function accountName(tag: string): string {
  const dot = tag.indexOf(".");
  if (dot > 0 && MULTI_PROVIDER_AGENTS.has(tag.slice(0, dot))) return tag.slice(dot + 1) || tag;
  return tag;
}

// Keys look like "seven_day", "antigravity/gemini-5h", "claude@work/five_hour" or "ollama@home/weekly".
function windowOwner(key: string): { provider: string; tag: string } {
  const slash = key.indexOf("/");
  if (slash < 0) return { provider: "claude", tag: "default" };
  const head = key.slice(0, slash);
  const at = head.indexOf("@");
  if (at < 0) return { provider: head, tag: "default" };
  return { provider: head.slice(0, at), tag: head.slice(at + 1) || "default" };
}

export function limitsFor(rec: SessionRecord, live: LiveRecord | undefined, status: unknown): AgentCard["limits"] {
  const provider = providerFor(rec, live);
  if (!provider) return null;
  const rawAccounts = rec.agent?.accounts;
  const accounts =
    rawAccounts && typeof rawAccounts === "object" && !Array.isArray(rawAccounts)
      ? (rawAccounts as Record<string, unknown>)
      : undefined;
  if (rec.kind === "opencode" && (!accounts || Object.keys(accounts).length === 0)) return null;
  const rawTag = accounts && typeof accounts[provider] === "string" ? (accounts[provider] as string).trim() : "";
  const tag = rawTag || "default";
  if (!status || typeof status !== "object" || Array.isArray(status)) return null;
  const list = (status as Record<string, unknown>).windows;
  if (!Array.isArray(list)) return null;
  const windows: NonNullable<AgentCard["limits"]>["windows"] = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const w = item as Record<string, unknown>;
    if (typeof w.window !== "string") continue;
    const owner = windowOwner(w.window);
    if (owner.provider !== provider || owner.tag !== tag) continue;
    if (typeof w.label !== "string" || typeof w.util !== "number" || !Number.isFinite(w.util)) continue;
    const resetsAt = typeof w.reset_ts === "number" && Number.isFinite(w.reset_ts) ? w.reset_ts : null;
    const exhaustsAt =
      w.will_exhaust_before_reset === true && typeof w.exhaust_ts === "number" && Number.isFinite(w.exhaust_ts)
        ? w.exhaust_ts
        : null;
    windows.push({ label: w.label, util: w.util, resetsAt, exhaustsAt, stale: w.stale === true });
  }
  if (!windows.length) return null;
  return { provider, account: accountName(tag), windows };
}

function cleanDetail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const one = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  if (!one) return null;
  return one.slice(0, 80).trim() || null;
}

export function buildCard(
  relay: Relay,
  id: string,
  sources: { limits: unknown; panes: Pane[] },
): AgentCard | undefined {
  if (!ID_RE.test(id)) return undefined;
  const rec = relay.get(id);
  if (!rec) {
    const gone = relay.gone(id);
    if (!gone) return undefined;
    return {
      id: gone.id,
      kind: gone.kind,
      name: gone.name ?? null,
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
      gone: { reason: gone.reason || "exited", at: gone.at },
    };
  }

  const paused = relay.paused(id);
  const busy = rec.agent?.busy;
  const status: AgentStatus = paused
    ? "paused"
    : busy === true
      ? "working"
      : busy === false
        ? "idle"
        : "unknown";

  const live = readLive(relay.root, id);
  const livePct =
    live && typeof live.contextPct === "number" && Number.isFinite(live.contextPct) ? Math.round(live.contextPct) : null;

  let tool: AgentCard["tool"] = null;
  const rawTool = status === "idle" || !rec.session ? undefined : readTool(rec.session);
  if (rawTool && typeof rawTool.tool === "string" && rawTool.tool) {
    const startedAt = Math.round(rawTool.start_ts * 1000);
    if (Number.isFinite(startedAt)) {
      tool = { name: rawTool.tool, detail: cleanDetail(rawTool.detail), startedAt };
    }
  }

  const pending = relay.pending(id);
  const unread = pending.reduce((n, m) => n + (m.event ? 0 : 1), 0);
  const owed = relay.owed(id).length;

  const p = rec.parent ?? null;
  let parent: AgentCard["parent"] = null;
  if (p) {
    const liveParent = relay.get(p.id);
    const known = Boolean(liveParent) || relay.goneList().some((g) => g.id === p.id);
    parent = { id: p.id, kind: p.kind, name: p.name ?? null, known };
  }

  const groups = relay.groupsOf(id).map((gid) => ({ id: gid, name: relay.group(gid)?.name ?? null }));

  let attach: string | null = null;
  const panes = Array.isArray(sources.panes) ? sources.panes : [];
  for (const pid of ancestors(rec.pid)) {
    const pane = panes.find((x) => x && x.pid === pid && typeof x.session === "string" && x.session);
    if (pane) {
      attach = `tmux ${pane.socket ?? `-L ${SPAWN_SOCKET}`} attach -t ${shellArg(pane.session)}`;
      break;
    }
  }

  return {
    id: rec.id,
    kind: rec.kind,
    name: rec.name ?? null,
    about: typeof rec.about === "string" && rec.about ? rec.about : null,
    status,
    started: rec.started ?? null,
    cwd: rec.cwd,
    branch: gitBranch(rec.cwd),
    groups,
    parent,
    tool,
    waiting: { unread, owed },
    model: typeof live?.model === "string" && live.model ? live.model : null,
    effort: typeof live?.effort === "string" && live.effort ? live.effort.slice(0, 20) : null,
    contextPct: livePct,
    limits: limitsFor(rec, live, sources.limits),
    attach,
    gone: null,
  };
}

export type Pane = { pid: number; session: string; socket?: string };

const shellArg = (s: string) => (/^[\w.@%:+=,/-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

// An agent started inside any tmux server carries TMUX=<socket>,<pid>,<session> in its environment.
export function tmuxSocketOf(pid: number, env: NodeJS.ProcessEnv = process.env): string | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
  } catch {
    return undefined;
  }
  const value = raw.split("\0").find((v) => v.startsWith("TMUX="));
  const socket = value?.slice(5).split(",")[0];
  if (!socket || !path.isAbsolute(socket)) return undefined;
  const defaultDir = path.join(env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid?.() ?? 0}`);
  return path.dirname(socket) === defaultDir ? `-L ${shellArg(path.basename(socket))}` : `-S ${shellArg(socket)}`;
}

const ALIMIT_TTL_MS = 30_000;
const TMUX_TTL_MS = 5_000;

interface AlimitState {
  at: number;
  value: unknown;
  inflight: Promise<void> | null;
}

const alimitStates = new Map<string, AlimitState>();
const paneCaches = new Map<string, { at: number; panes: Pane[] }>();
const paneInflight = new Map<string, Promise<Pane[]>>();

// Cold or expired returns the last value (undefined when cold) and refreshes in the background.
function peekAlimit(bin: string | undefined): unknown {
  if (!bin) return null;
  let st = alimitStates.get(bin);
  if (!st) {
    st = { at: 0, value: undefined, inflight: null };
    alimitStates.set(bin, st);
  }
  if (Date.now() - st.at < ALIMIT_TTL_MS) return st.value;
  if (!st.inflight) {
    const state = st;
    state.inflight = new Promise<void>((resolve) => {
      const done = (value: unknown) => {
        state.at = Date.now();
        state.value = value;
        state.inflight = null;
        resolve();
      };
      try {
        execFile(bin, ["status", "--json"], { timeout: 5000 }, (err, stdout) => {
          if (err) return done(null);
          try {
            done(JSON.parse(stdout));
          } catch {
            done(null);
          }
        });
      } catch {
        queueMicrotask(() => done(null));
      }
    });
  }
  return st.value;
}

function parsePanes(stdout: string, socket: string): Pane[] {
  const out: Pane[] = [];
  for (const line of stdout.split("\n")) {
    const text = line.trim();
    if (!text) continue;
    const space = text.indexOf(" ");
    if (space <= 0) continue;
    const pid = Number(text.slice(0, space));
    const session = text.slice(space + 1).trim();
    if (Number.isInteger(pid) && pid > 0 && session) out.push({ pid, session, socket });
  }
  return out;
}

function paneList(bin: string | undefined, socket: string): Promise<Pane[]> {
  const tmux = bin || "tmux";
  const key = `${tmux} ${socket}`;
  const cached = paneCaches.get(key);
  if (cached && Date.now() - cached.at < TMUX_TTL_MS) return Promise.resolve(cached.panes);
  const running = paneInflight.get(key);
  if (running) return running;
  const pending = new Promise<Pane[]>((resolve) => {
    const done = (panes: Pane[]) => {
      paneInflight.delete(key);
      paneCaches.set(key, { at: Date.now(), panes });
      resolve(panes);
    };
    try {
      execFile(
        tmux,
        [socket.slice(0, 2), unquote(socket.slice(3)), "list-panes", "-a", "-F", "#{pane_pid} #{session_name}"],
        { timeout: 1000 },
        (err, stdout) => done(err ? (cached?.panes ?? []) : parsePanes(stdout, socket)),
      );
    } catch {
      queueMicrotask(() => done(cached?.panes ?? []));
    }
  });
  paneInflight.set(key, pending);
  return pending;
}

const unquote = (s: string) => (s.startsWith("'") ? s.slice(1, -1).replace(/'\\''/g, "'") : s);

// Spawned agents live on the relay's socket; others on whatever tmux server they were started in.
export async function cardSources(pid?: number): Promise<{ limits: unknown; panes: Pane[] }> {
  const limits = peekAlimit(process.env.AGENT_RELAY_ALIMIT);
  const sockets = new Set([`-L ${SPAWN_SOCKET}`]);
  const own = pid ? tmuxSocketOf(pid) : undefined;
  if (own) sockets.add(own);
  const lists = await Promise.all([...sockets].map((socket) => paneList(process.env.AGENT_RELAY_TMUX, socket)));
  return { limits, panes: lists.flat() };
}
