import { useEffect, useRef } from "react";
import { api, type GroupsResponse, type HistoryResponse, type MessageItem, type WebConfig } from "./api";
import { channelKey, dmQuery, isMuted, resolveNotify, threadKey, type Prefs } from "./lib";
import type { View } from "./App";

export type NotificationPermissionState = NotificationPermission | "unsupported";

export function notificationPermission(): NotificationPermissionState {
  if (typeof window === "undefined" || typeof Notification === "undefined" || !window.isSecureContext) {
    return "unsupported";
  }
  return Notification.permission;
}

export async function requestNotificationPermission(): Promise<NotificationPermissionState> {
  if (notificationPermission() === "unsupported") return "unsupported";
  try {
    return await Notification.requestPermission();
  } catch {
    return notificationPermission();
  }
}

let audio: AudioContext | null = null;

function ensureAudio(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    if (!audio) audio = new Ctor();
    if (audio.state === "suspended") void audio.resume().catch(() => {});
    return audio;
  } catch {
    return null;
  }
}

export function unlockAudio(): void {
  const ctx = ensureAudio();
  if (!ctx) return;
  try {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    gain.gain.value = 0.0001;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.01);
  } catch {}
}

function playSound(key: string): void {
  console.info("[notify] sound", key);
  const ctx = ensureAudio();
  if (!ctx) return;
  try {
    const now = ctx.currentTime;
    for (const [i, hz] of [660, 880].entries()) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = hz;
      const start = now + i * 0.12;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.18, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.16);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.18);
    }
  } catch {}
}

// Strips attachment paths and brackets so the notification body never leaks a filesystem path.
function cleanBody(text: string): string {
  return text
    .replace(/\[(image|file):\s*[^\]]*\]/gi, "$1")
    .replace(/\S*\/uploads\/\S*/g, "[attachment]")
    .replace(/\s+/g, " ")
    .trim();
}

function isHuman(item: MessageItem, humanId: string): boolean {
  return item.from.id === humanId || item.from.kind === "human";
}

const SHORT_LIMIT = 160;

interface Snapshot {
  data: GroupsResponse | null;
  view: View | null;
  viewKey: string | null;
  atBottom: boolean;
  active: boolean;
  prefs: Prefs;
  config: WebConfig;
  humanId: string;
  onOpenView: (v: View) => void;
}

export function useNotifier(opts: Snapshot): void {
  const latest = useRef(opts);
  latest.current = opts;
  const seen = useRef<Map<string, string>>(new Map());
  const generation = useRef<Map<string, number>>(new Map());

  const inspect = async (
    key: string,
    view: View,
    oldMarker: string,
    newMarker: string,
    kind: "channel" | "thread",
    title: string,
    directView: boolean,
    byId: boolean,
  ) => {
    const gen = (generation.current.get(key) ?? 0) + 1;
    generation.current.set(key, gen);
    const humanId = latest.current.humanId;
    const query =
      view.kind === "channel"
        ? `group=${encodeURIComponent(view.gid)}&channel=${encodeURIComponent(view.name)}`
        : `group=${encodeURIComponent(view.gid)}&dm=${dmQuery(humanId, view.ids).map(encodeURIComponent).join(",")}`;
    let res: HistoryResponse;
    try {
      res = await api<HistoryResponse>(`/api/history?${query}&limit=20`);
    } catch {
      return;
    }
    if (generation.current.get(key) !== gen) return;
    // Only advance the marker after a successful fetch; a failed inspect keeps the
    // old marker so the next change retries the missed messages.
    seen.current.set(key, newMarker);
    const o2 = latest.current;
    const messages = res.items.filter((i): i is MessageItem => i.type === "message");
    let fresh: MessageItem[];
    if (kind === "channel" || byId) {
      const idx = messages.findIndex((m) => m.id === oldMarker);
      fresh = idx >= 0 ? messages.slice(idx + 1) : messages;
    } else {
      fresh = messages.filter((m) => (m.ts ?? "") > oldMarker);
    }
    fresh = fresh.filter((m) => !isHuman(m, o2.humanId));
    if (!fresh.length) return;
    const resolved = resolveNotify(o2.prefs, o2.config);
    if (resolved.muted || resolved.mode === "none") return;
    if (isMuted(o2.prefs.mutedViews, key, Date.now())) return;
    const override = o2.prefs.viewNotify?.[key];
    if (override === "none") return;
    const trigger = override === "all" ? "any" : override === "direct" ? "direct" : resolved.trigger;
    const qualifying = fresh.filter((m) => {
      if (isMuted(o2.prefs.mutedAgents, m.from.id, Date.now())) return false;
      if (trigger === "any") return true;
      return directView || m.to === o2.humanId || m.targets?.includes(o2.humanId) === true || m.expectsReply === true;
    });
    if (!qualifying.length) return;
    // Only suppress when the user is looking at this view, at the bottom, and present.
    if (o2.viewKey === key && o2.active && o2.atBottom) return;
    const first = qualifying[qualifying.length - 1];
    const fromName = first.from.name || first.from.id;
    const body = cleanBody(first.text).slice(0, SHORT_LIMIT) || "(no text)";
    const notifTitle = kind === "channel" ? `${fromName} in ${title}` : `${fromName}`;
    const wantSystem = resolved.mode === "system" || resolved.mode === "both";
    const wantSound = resolved.mode === "sound" || resolved.mode === "both";
    let sent = false;
    if (wantSystem && notificationPermission() === "granted" && typeof Notification !== "undefined") {
      try {
        const n = new Notification(notifTitle, { body, tag: key });
        sent = true;
        console.info("[notify] system", key);
        n.onclick = () => {
          try {
            window.focus();
          } catch {}
          latest.current.onOpenView(view);
          try {
            n.close();
          } catch {}
        };
      } catch {
        sent = false;
      }
    }
    if (wantSound || (wantSystem && !sent)) playSound(key);
  };

  // App refetches /api/groups on every live revision, so the notifier diffs the
  // group list it already holds instead of issuing a second polling request.
  useEffect(() => {
    const data = opts.data;
    if (!data) return;
    const current = new Map<string, string>();
    for (const g of data.groups) {
      for (const c of g.channels) {
        const key = channelKey(g.id, c.name);
        const marker = c.last?.id ?? "";
        if (!marker) continue;
        current.set(key, marker);
        const prev = seen.current.get(key);
        if (prev === undefined) {
          seen.current.set(key, marker);
        } else if (prev !== marker) {
          void inspect(key, { gid: g.id, kind: "channel", name: c.name }, prev, marker, "channel", `#${c.name}`, false, true);
        }
      }
      for (const t of g.threads) {
        const key = threadKey(g.id, t.participants);
        const marker = t.lastId ?? String(t.last ?? "");
        if (!marker) continue;
        current.set(key, marker);
        const prev = seen.current.get(key);
        if (prev === undefined) {
          seen.current.set(key, marker);
        } else if (prev !== marker) {
          const view: View = { gid: g.id, kind: "dm", ids: t.participants };
          void inspect(key, view, prev, marker, "thread", t.participants.join(", "), t.human, t.lastId != null);
        }
      }
    }
    for (const key of [...seen.current.keys()]) {
      if (!current.has(key)) seen.current.delete(key);
    }
    for (const key of [...generation.current.keys()]) {
      if (!current.has(key)) generation.current.delete(key);
    }
  }, [opts.data]);
}
