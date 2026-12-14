export interface Member {
  id: string;
  kind: string;
  name: string | null;
  cwd: string | null;
  paused: boolean;
  banned: boolean;
  alive: boolean;
  started: string | null;
  reason: string | null;
}

export interface ChannelInfo {
  name: string;
  group: string;
  members: string[];
  banned: string[];
  // Messages in the channel (capped at 1000); missing for the synthesized #all of an empty group.
  count?: number;
}

export interface GoneInfo {
  id: string;
  kind?: string;
  name?: string;
  reason?: string;
  at?: string;
  banned?: boolean;
}

export interface ThreadInfo {
  participants: string[];
  human: boolean;
  count: number;
  last: string;
}

export interface RosterEntry {
  id: string;
  kind: string;
  name: string | null;
  cwd: string;
  groups: string[];
  paused: boolean;
}

export interface GroupInfo {
  id: string;
  name: string | null;
  created: number | null;
  createdBy: string | null;
  // Only a group someone created survives being empty.
  explicit: boolean;
  emptySince: number | null;
  members: Member[];
  channels: ChannelInfo[];
  gone: GoneInfo[];
  threads: ThreadInfo[];
}

export interface ServerInfo {
  pid: number;
  port: number;
  humanId: string;
  dist: string | null;
  pending: string[];
  startedAt: string;
  graceMs: number;
  exitWhenIdle: boolean;
}

export interface GroupsResponse {
  groups: GroupInfo[];
  roster: RosterEntry[];
  server: ServerInfo;
}

export interface SpawnOptionsResponse {
  agents: { id: string; label: string }[];
  cwd: string;
}

export interface SpawnResponse {
  ok: true;
  id: string;
  session: string;
  attach: string;
  agent: string;
  cwd: string;
  argv: string[];
}

export interface GroupResponse {
  ok: true;
  group: { id: string; name?: string | null } | null;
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
  // The sender asked for an answer; a human post with this becomes a debt for its receivers.
  expectsReply?: boolean;
  state?: string;
  // Per recipient, from the sender's ledger; missing once the ledger forgets the message.
  receipts?: { id: string; state: "queued" | "delivered" | "read" | "superseded" | "withheld"; at?: string }[];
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

export type Item = MessageItem | EventItem;

export interface HistoryResponse {
  group: string;
  channel: string | null;
  dm: string[] | null;
  items: Item[];
  source: string;
}

export interface SendResponse {
  ok: true;
  targets: string[];
  msgs: { to: string; id: string; short: string }[];
  deduped?: { to: string; id: string; short: string };
  withheld?: { to: string; reason: string }[];
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`${res.status} ${res.statusText}`);
  }
  if (!res.ok) {
    const message = (data as { error?: string }).error ?? `${res.status} ${res.statusText}`;
    throw new Error(message);
  }
  return data as T;
}

export function post<T>(path: string, body: unknown): Promise<T> {
  return api<T>(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function patch<T>(path: string, body: unknown): Promise<T> {
  return api<T>(path, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

// A delete still needs the JSON content-type: the server refuses a write without it.
export function del<T>(path: string): Promise<T> {
  return api<T>(path, { method: "DELETE", headers: { "content-type": "application/json" } });
}
