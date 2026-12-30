import { RELAY_PREFIX, Relay, ancestors, formatMessage, pidAlive, type Message, type SessionRecord } from "./core.ts";
import { agyApi } from "./agy-api.ts";

const net = process.getBuiltinModule("node:net") as typeof import("node:net");

export type PasteResult = "ok" | "dirty" | "error";
export type Paste = (text: string) => Promise<PasteResult>;
export interface PtyStatus {
  idle: boolean;
  dirty: boolean;
  silentMs?: number;
  // agy's own OSC 7501 state; absent until it reports one.
  state?: string;
}
// The pty answers whether agy is quiet, because a turn can end without its Stop hook.
export interface Pty {
  paste: Paste;
  status: () => Promise<PtyStatus>;
  // agy's own API; undefined when it cannot be reached, and then the paste is the way in.
  send?: (rec: SessionRecord) => ((text: string) => Promise<boolean>) | undefined;
}

// The turn is over, even when its Stop hook never ran (Esc runs none on 1.6.2).
const ENDED = new Set(["idle", "done", "error"]);
// Without such a state the silence decides. A turn whose Stop hook never ran (abort, crash, hook timeout) leaves busy set.
// Past this age the hook is no longer trusted alone, but a long build can leave it stale while agy works.
export const BUSY_SETTLE_MS = 60_000;
// Measured on agy 1.5.6 (run2/run3): a paste into a busy agy aborts its turn, and a working turn
// redraws ~14x/s with a worst silence of 3.1s, so only a pty quiet for 30s counts as orphaned.
export const PTY_QUIET_MS = 30_000;
// A finished turn leaves agy at its prompt, which then sits quiet for seconds (10s measured); 3s is
// above the busy 2.45s and lets the end-of-turn redraw settle before the batch becomes a new prompt.
export const PROMPT_QUIET_MS = 3_000;
// agy-stop asks agy to continue; with no PreInvocation the continuation never started.
export const PENDING_LEASE_MS = 60_000;

const aged = (at: unknown, ms: number, now: Date): boolean =>
  typeof at !== "number" || now.getTime() - at > ms;

// agy registers from its own hooks, so its pid is the launched pid or one of its descendants.
export function findAgy(relay: Relay, agyPid: number, chain: (pid: number) => number[] = ancestors): SessionRecord | undefined {
  return relay.sessions().find((s) => s.kind === "agy" && chain(s.pid).includes(agyPid));
}

export function makeDeliver(
  relay: Relay,
  id: string,
  pty: Pty,
  now: () => Date = () => new Date(),
  watcherPid: number = process.pid,
): (m: Message) => Promise<boolean> {
  return async (m) => {
    const rec = relay.get(id);
    if (!rec) return false;
    const agent = { ...(rec.agent ?? {}) };
    // agy-stop leaves the batch alone while a live watcher is registered here.
    if (agent.watcher !== watcherPid) {
      relay.updateAgent(id, { watcher: watcherPid });
      agent.watcher = watcherPid;
    }
    const pending = agent.pendingIds as string[] | undefined;
    if (pending?.length && !aged(agent.pendingAt, PENDING_LEASE_MS, now())) return false;
    const st = await pty.status().catch(() => undefined);
    const silent = st?.silentMs ?? 0;
    const ended = ENDED.has(st?.state ?? "");
    // A live turn takes its mail from the PreInvocation hook, before the next model step.
    if (agent.busy && !ended && !aged(agent.busyAt, BUSY_SETTLE_MS, now())) return false;
    const batch = relay.pending(id);
    if (!batch.some((b) => b.id === m.id)) return false;
    const text =
      batch.length > 1
        ? `${RELAY_PREFIX.trim()} agent-relay, batch of ${batch.length} while you were busy, newest last]\n\n${batch.map(formatMessage).join("\n\n")}`
        : formatMessage(m);
    const send = pty.send?.(rec);
    let sent = false;
    if (send) {
      // The hook runs before send returns and cannot see this text, so tell it what is on its way.
      relay.updateAgent(id, { wakeIds: batch.map((b) => b.id), wakeAt: now().getTime() });
      sent = await send(text);
      if (!sent) relay.updateAgent(id, { wakeIds: [] });
    }
    if (!sent) {
      // agy must be back at its prompt before a paste can become a new user turn.
      // "blocked" is an open dialog, which would take the paste as its answer.
      if (silent < PROMPT_QUIET_MS || st?.state === "blocked") return false;
      if (agent.busy) {
        // "working" also covers background tasks, so it needs a long silence.
        if (!ended && silent < PTY_QUIET_MS) return false;
        relay.updateAgent(id, { busy: false, busyAt: now().getTime() });
      }
      if ((await pty.paste(text)) !== "ok") return false;
    }
    const seen = batch.map((b) => ({ ...b, text: "" }));
    // The delivery took time, so read the list fresh: a hook may have changed it meanwhile.
    const prev = (relay.get(id)?.agent?.awaitingRead as Message[] | undefined) ?? [];
    // Delivered here, read once the next Stop proves the turn that saw them ended.
    relay.updateAgent(id, { busy: true, busyAt: now().getTime(), awaitingRead: [...prev, ...seen] });
    for (const b of batch) relay.delivered(b);
    return true;
  };
}

function ask(sockPath: string, req: unknown): Promise<string> {
  return new Promise((resolve) => {
    let buf = "";
    const c = net.createConnection(sockPath);
    c.setTimeout(5000, () => c.destroy());
    c.on("connect", () => c.write(JSON.stringify(req) + "\n"));
    c.on("data", (d) => (buf += d));
    c.on("error", () => {});
    c.on("close", () => resolve(buf.trim()));
  });
}

// agy_pty.py measures the pty silence and sends it with the status. Dropping the field here made every
// paste decision read silentMs 0, so a watcher never delivered for as long as it lived.
export function parsePtyStatus(raw: string): PtyStatus | undefined {
  let r: Partial<PtyStatus> | undefined;
  try {
    r = JSON.parse(raw) as Partial<PtyStatus>;
  } catch {
    return undefined;
  }
  if (!r || typeof r !== "object") return undefined;
  return {
    idle: r.idle === true,
    dirty: r.dirty === true,
    silentMs: typeof r.silentMs === "number" && Number.isFinite(r.silentMs) ? r.silentMs : undefined,
    state: typeof r.state === "string" ? r.state : undefined,
  };
}

export function socketPty(sockPath: string): Pty {
  return {
    async paste(text) {
      const r = await ask(sockPath, { paste: text });
      return r === "ok" || r === "dirty" ? r : "error";
    },
    async status() {
      return parsePtyStatus(await ask(sockPath, { status: true })) ?? { idle: false, dirty: false };
    },
  };
}

async function main(agyPid: number, sockPath: string): Promise<void> {
  const relay = new Relay();
  let rec = findAgy(relay, agyPid);
  while (!rec) {
    if (!pidAlive(agyPid)) return;
    await new Promise((r) => setTimeout(r, 1000));
    rec = findAgy(relay, agyPid);
  }
  const pty: Pty = { ...socketPty(sockPath), send: agyApi(process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN) };
  let id = rec.id;
  relay.updateAgent(id, { watcher: process.pid });
  let watcher = relay.watch(id, makeDeliver(relay, id, pty), 1000);
  setInterval(() => {
    if (!pidAlive(agyPid)) process.exit(0);
    // A conversation switch gives agy another relay ID; follow it.
    const cur = findAgy(relay, agyPid);
    if (!cur || cur.id === id) return;
    id = cur.id;
    watcher.close();
    relay.updateAgent(id, { watcher: process.pid });
    watcher = relay.watch(id, makeDeliver(relay, id, pty), 1000);
  }, 2000);
}

if (import.meta.main) {
  const [pid, sock] = process.argv.slice(2);
  if (!Number(pid) || !sock) {
    process.stderr.write("usage: agent-relay-agy-watch <agy-pid> <socket>\n");
    process.exit(2);
  }
  void main(Number(pid), sock);
}
