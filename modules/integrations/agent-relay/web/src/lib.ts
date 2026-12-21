import { createContext } from "react";
import type { GroupInfo, Member } from "./api";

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
