import { createContext, useSyncExternalStore } from "react";
import type { GroupInfo, Member, NotifyMode, NotifyTrigger, ThemeMode, WebConfig } from "./api";

export function liveCount(g: GroupInfo): number {
  return g.members.filter((m) => m.alive && m.kind !== "human").length;
}

// A group someone created stays listed even when it is empty: the user needs it to add an agent to.
export function isListed(g: GroupInfo, openGid?: string): boolean {
  return liveCount(g) > 0 || g.explicit || g.id === openGid;
}

export function baseName(p: string | null): string {
  if (!p) return "";
  const parts = p.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || "/";
}

export function clock(ts?: string): string {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

// Core names a dm file by its sorted ids, so the thread key and the query agree.
export function threadKey(gid: string, ids: string[]): string {
  return `${gid}:${[...ids].sort().join("-")}`;
}

// The user shares a pair file with a lone agent; two or more agents name their own thread.
export function dmQuery(humanId: string, ids: string[]): string[] {
  return ids.length === 1 ? [humanId, ids[0]] : [...ids].sort();
}

export function channelKey(gid: string, name: string): string {
  return `${gid}#${name}`;
}

// Tab icon: a chat bubble, with a red count badge while something is unread.
export function favicon(unread: number): string {
  const badge = unread
    ? `<circle cx="21" cy="21" r="11" fill="#f23f43"/><text x="21" y="26.5" text-anchor="middle" font-family="sans-serif" font-weight="700" font-size="${unread > 9 ? 12 : 16}" fill="#fff">${unread > 9 ? "9+" : unread}</text>`
    : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path d="M7 3h18a5 5 0 0 1 5 5v11a5 5 0 0 1-5 5H14l-7 6v-6a5 5 0 0 1-5-5V8a5 5 0 0 1 5-5z" fill="#5865f2"/>${badge}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

// An attachment rides in the message text as one line holding its absolute path, so agents read it directly.
const ATTACH_RE = /^\[(image|file): (\/.*\/uploads\/([0-9a-f]{16})\/([^/\]]+))\]$/;

export function attachLine(kind: "image" | "file", path: string): string {
  return `[${kind}: ${path}]`;
}

export type TextPart = { text: string } | { image: boolean; name: string; url: string };

export function splitAttachments(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let buf: string[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(ATTACH_RE);
    if (!m) {
      buf.push(line);
      continue;
    }
    if (buf.join("\n").trim()) parts.push({ text: buf.join("\n").trim() });
    buf = [];
    parts.push({ image: m[1] === "image", name: m[4], url: `/api/uploads/${m[3]}/${encodeURIComponent(m[4])}` });
  }
  if (buf.join("\n").trim()) parts.push({ text: buf.join("\n").trim() });
  return parts;
}

export type CardSendResult = {
  ok: boolean;
  error?: string;
  withheld?: { to: string; reason: string }[];
};

export interface CardContextValue {
  openId: string | null;
  opener: string | null;
  open: (id: string, opener: string) => void;
  close: () => void;
  channel: string | null;
  groupId: string | null;
  memberOf: (id: string) => Member;
  onAction: (member: Member, action: "pause" | "resume" | "kick" | "ban" | "unban") => void;
  onDelete: (member: Member) => void;
  sendCard: (agentId: string, text: string) => Promise<CardSendResult>;
  // A1 mute fields, supplied by App's cardEnv.
  mutedAgents: MuteMap;
  now: number;
  muteChoices: MuteChoice[];
  onMuteAgent: (id: string, until: number | null) => void;
  onUnmuteAgent: (id: string) => void;
}

// Working/idle come from busy; a missing value is unknown, shown like today's live dot.
export function memberStatus(member: Member): "working" | "idle" | "unknown" | "paused" | "gone" {
  if (!member.alive) return "gone";
  if (member.paused) return "paused";
  if (member.busy === true) return "working";
  if (member.busy === false) return "idle";
  return "unknown";
}

// Provided by App so any Pin can open the one shared card popover and its actions.
export const CardContext = createContext<CardContextValue | null>(null);

// ---------------------------------------------------------------------------
// Layout mode (S3)

export type LayoutMode = "phone" | "tablet" | "desktop";

const TABLET_QUERY = "(min-width: 768px)";
const DESKTOP_QUERY = "(min-width: 1200px)";

function readLayoutMode(): LayoutMode {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return "desktop";
  if (window.matchMedia(DESKTOP_QUERY).matches) return "desktop";
  if (window.matchMedia(TABLET_QUERY).matches) return "tablet";
  return "phone";
}

function subscribeLayoutMode(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const queries = [window.matchMedia(TABLET_QUERY), window.matchMedia(DESKTOP_QUERY)];
  for (const q of queries) q.addEventListener("change", onChange);
  return () => {
    for (const q of queries) q.removeEventListener("change", onChange);
  };
}

export function useLayoutMode(): LayoutMode {
  return useSyncExternalStore(subscribeLayoutMode, readLayoutMode, () => "desktop");
}

// ---------------------------------------------------------------------------
// Preferences store (S3; localStorage per browser, config supplies defaults)

export type MuteMap = Record<string, number | null>;

export interface Prefs {
  themeMode?: ThemeMode;
  notifyMode?: NotifyMode;
  notifyTrigger?: NotifyTrigger;
  muted?: boolean;
  mutedViews: MuteMap; // key = viewKey (channelKey / threadKey)
  mutedAgents: MuteMap; // key = agent id
  viewNotify: Record<string, "all" | "direct" | "none">; // key = viewKey; absent = Settings value
}

export const PREFS_KEY = "agent-relay.web.prefs.v1";

export const DEFAULT_WEB_CONFIG: WebConfig = {
  theme: "system",
  muteDurations: ["5m", "15m", "1h", "8h", "1d", "1w", "forever"],
  notifications: { mode: "system", trigger: "any", muted: false },
};

function isThemeMode(v: unknown): v is ThemeMode {
  return v === "system" || v === "dark" || v === "light";
}
function isNotifyMode(v: unknown): v is NotifyMode {
  return v === "system" || v === "sound" || v === "both" || v === "none";
}
function isNotifyTrigger(v: unknown): v is NotifyTrigger {
  return v === "any" || v === "direct";
}

function cleanMuteMap(raw: unknown): MuteMap {
  const out: MuteMap = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || (typeof value === "number" && Number.isFinite(value))) out[key] = value;
  }
  return out;
}

function normalizePrefs(raw: unknown, now: number = Date.now()): Prefs {
  const out: Prefs = { mutedViews: {}, mutedAgents: {}, viewNotify: {} };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const r = raw as Record<string, unknown>;
  if (isThemeMode(r.themeMode)) out.themeMode = r.themeMode;
  if (isNotifyMode(r.notifyMode)) out.notifyMode = r.notifyMode;
  if (isNotifyTrigger(r.notifyTrigger)) out.notifyTrigger = r.notifyTrigger;
  if (typeof r.muted === "boolean") out.muted = r.muted;
  out.mutedViews = pruneMuted(cleanMuteMap(r.mutedViews), now);
  out.mutedAgents = pruneMuted(cleanMuteMap(r.mutedAgents), now);
  if (r.viewNotify && typeof r.viewNotify === "object" && !Array.isArray(r.viewNotify)) {
    for (const [key, value] of Object.entries(r.viewNotify as Record<string, unknown>)) {
      if (value === "all" || value === "direct" || value === "none") out.viewNotify[key] = value;
    }
  }
  return out;
}

let prefsCache: Prefs | null = null;
const prefsListeners = new Set<() => void>();

function readStoredPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    return raw ? normalizePrefs(JSON.parse(raw)) : normalizePrefs(null);
  } catch {
    return normalizePrefs(null);
  }
}

export function getPrefs(): Prefs {
  if (!prefsCache) prefsCache = readStoredPrefs();
  return prefsCache;
}

function emitPrefs(): void {
  for (const fn of [...prefsListeners]) fn();
}

function storePrefs(next: Prefs): void {
  prefsCache = next;
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(next));
  } catch {}
  emitPrefs();
}

export function updatePrefs(patch: Partial<Prefs>): void {
  const cur = getPrefs();
  const now = Date.now();
  const next: Prefs = {
    mutedViews: pruneMuted(cur.mutedViews, now),
    mutedAgents: pruneMuted(cur.mutedAgents, now),
    viewNotify: { ...cur.viewNotify },
  };
  if (cur.themeMode !== undefined) next.themeMode = cur.themeMode;
  if (cur.notifyMode !== undefined) next.notifyMode = cur.notifyMode;
  if (cur.notifyTrigger !== undefined) next.notifyTrigger = cur.notifyTrigger;
  if (cur.muted !== undefined) next.muted = cur.muted;
  if (patch.themeMode !== undefined) next.themeMode = patch.themeMode;
  if (patch.notifyMode !== undefined) next.notifyMode = patch.notifyMode;
  if (patch.notifyTrigger !== undefined) next.notifyTrigger = patch.notifyTrigger;
  if (patch.muted !== undefined) next.muted = patch.muted;
  if (patch.mutedViews !== undefined) next.mutedViews = pruneMuted(patch.mutedViews, now);
  if (patch.mutedAgents !== undefined) next.mutedAgents = pruneMuted(patch.mutedAgents, now);
  if (patch.viewNotify !== undefined) next.viewNotify = { ...patch.viewNotify };
  storePrefs(next);
}

export function resetPrefs(): void {
  prefsCache = normalizePrefs(null);
  try {
    localStorage.removeItem(PREFS_KEY);
  } catch {}
  emitPrefs();
}

export function subscribePrefs(fn: () => void): () => void {
  prefsListeners.add(fn);
  return () => {
    prefsListeners.delete(fn);
  };
}

export function usePrefs(): Prefs {
  return useSyncExternalStore(subscribePrefs, getPrefs, getPrefs);
}

// Another tab changed the prefs: drop the cache, re-read, and notify this tab's subscribers.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event: StorageEvent) => {
    if (event.key !== null && event.key !== PREFS_KEY) return;
    prefsCache = null;
    getPrefs();
    emitPrefs();
  });
}

export function resolveThemeMode(prefs: Prefs, config: WebConfig): ThemeMode {
  return prefs.themeMode ?? config.theme;
}

export function resolveNotify(
  prefs: Prefs,
  config: WebConfig,
): { mode: NotifyMode; trigger: NotifyTrigger; muted: boolean } {
  return {
    mode: prefs.notifyMode ?? config.notifications.mode,
    trigger: prefs.notifyTrigger ?? config.notifications.trigger,
    muted: prefs.muted ?? config.notifications.muted,
  };
}

// ---------------------------------------------------------------------------
// Mutes (S3)

export function pruneMuted(map: MuteMap, now: number = Date.now()): MuteMap {
  const out: MuteMap = {};
  if (!map) return out;
  for (const [key, until] of Object.entries(map)) {
    if (until === null || (typeof until === "number" && Number.isFinite(until) && until > now)) out[key] = until;
  }
  return out;
}

export function isMuted(map: MuteMap, key: string, now: number = Date.now()): boolean {
  if (!map || !Object.prototype.hasOwnProperty.call(map, key)) return false;
  const until = map[key];
  return until === null || (typeof until === "number" && until > now);
}

export function setMuted(map: MuteMap, key: string, until: number | null, now: number = Date.now()): MuteMap {
  return { ...pruneMuted(map ?? {}, now), [key]: until };
}

export function clearMuted(map: MuteMap, key: string): MuteMap {
  const next: MuteMap = { ...(map ?? {}) };
  delete next[key];
  return next;
}

const MUTE_UNITS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

export function parseMuteDuration(token: string, now: number = Date.now()): number | null | undefined {
  if (typeof token !== "string") return undefined;
  const trimmed = token.trim();
  if (trimmed === "forever") return null;
  const m = /^([1-9]\d*)([mhdw])$/.exec(trimmed);
  if (!m) return undefined;
  return now + Number(m[1]) * MUTE_UNITS[m[2]];
}

const MUTE_WORDS: Record<string, [one: string, many: string]> = {
  m: ["minute", "minutes"],
  h: ["hour", "hours"],
  d: ["day", "days"],
  w: ["week", "weeks"],
};

export interface MuteChoice {
  token: string;
  label: string;
  until: number | null;
}

function muteLabel(token: string): string {
  if (token.trim() === "forever") return "Until I unmute";
  const m = /^([1-9]\d*)([mhdw])$/.exec(token.trim());
  if (!m) return token;
  const n = Number(m[1]);
  const [one, many] = MUTE_WORDS[m[2]];
  return `${n} ${n === 1 ? one : many}`;
}

export function muteChoices(durations: string[], now: number = Date.now()): MuteChoice[] {
  const out: MuteChoice[] = [];
  for (const token of durations ?? []) {
    const until = parseMuteDuration(token, now);
    if (until === undefined) continue;
    out.push({ token, label: muteLabel(token), until });
  }
  return out;
}

export function formatRemaining(until: number | null, now: number): string {
  if (until === null) return "Until you unmute";
  const left = until - now;
  if (left <= 0) return "0m left";
  const minutes = Math.ceil(left / 60_000);
  if (minutes < 60) return `${minutes}m left`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h left`;
  return `${Math.floor(hours / 24)}d left`;
}
