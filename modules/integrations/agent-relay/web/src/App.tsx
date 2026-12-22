import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Drawer, Toast, Typography, toast } from "@heroui/react";
import { Bars, BellSlash, Ellipsis, PersonPlus, Persons } from "@gravity-ui/icons";
import {
  api,
  del,
  patch,
  post,
  setUnauthorizedHandler,
  HttpError,
  type GroupsResponse,
  type GroupInfo,
  type HistoryResponse,
  type Item,
  type Member,
  type SendResponse,
  type SpawnOptionsResponse,
  type SpawnResponse,
  type WebConfig,
} from "./api";
import Sidebar, { ActionMenu, type MenuItemDef } from "./components/Sidebar";
import Rail from "./components/Rail";
import MessagePane from "./components/MessagePane";
import MemberList from "./components/MemberList";
import Composer from "./components/Composer";
import Login from "./components/Login";
import { Pin } from "./components/Pin";
import Gallery, { imagesOf } from "./components/Gallery";
import { AddAgentDialog, ConfirmDialog, NewChannelDialog, NewGroupDialog, RenameGroupDialog } from "./components/dialogs";
import SettingsDialog, { type SettingsNameLookup } from "./components/SettingsDialog";
import {
  CardContext,
  channelKey,
  clearMuted,
  DEFAULT_WEB_CONFIG,
  dmQuery,
  favicon,
  formatRemaining,
  getPrefs,
  isListed,
  resetPrefs,
  isMuted,
  muteChoices as buildMuteChoices,
  setMuted,
  threadKey,
  updatePrefs,
  useLayoutMode,
  usePrefs,
  type CardContextValue,
  type CardSendResult,
} from "./lib";
import { useTheme } from "./theme";
import {
  notificationPermission,
  requestNotificationPermission,
  unlockAudio,
  useNotifier,
  type NotificationPermissionState,
} from "./notify";

export type View =
  | { gid: string; kind: "channel"; name: string }
  | { gid: string; kind: "dm"; ids: string[] };

const SEEN_KEY = "agent-relay.web.seen.v2";
const IDLE_MS = 60_000;
const ATTACH_KEY = "agent-relay.web.attach";
const KNOWN_MUTES = new Set(["5m", "15m", "1h", "8h", "1d", "1w", "forever"]);

function validateConfig(raw: Partial<WebConfig> | null | undefined): WebConfig {
  const theme = raw?.theme === "dark" || raw?.theme === "light" || raw?.theme === "system" ? raw.theme : DEFAULT_WEB_CONFIG.theme;
  const mode =
    raw?.notifications?.mode === "sound" ||
    raw?.notifications?.mode === "both" ||
    raw?.notifications?.mode === "none" ||
    raw?.notifications?.mode === "system"
      ? raw.notifications.mode
      : DEFAULT_WEB_CONFIG.notifications.mode;
  const trigger =
    raw?.notifications?.trigger === "direct" || raw?.notifications?.trigger === "any"
      ? raw.notifications.trigger
      : DEFAULT_WEB_CONFIG.notifications.trigger;
  const muted = typeof raw?.notifications?.muted === "boolean" ? raw.notifications.muted : DEFAULT_WEB_CONFIG.notifications.muted;
  const durations = Array.isArray(raw?.muteDurations)
    ? raw.muteDurations.filter((d): d is string => typeof d === "string" && KNOWN_MUTES.has(d))
    : [];
  return {
    theme,
    muteDurations: durations.length ? durations : DEFAULT_WEB_CONFIG.muteDurations,
    notifications: { mode, trigger, muted },
  };
}

function readAttach(): Record<string, string> {
  try {
    const raw = JSON.parse(localStorage.getItem(ATTACH_KEY) ?? "{}");
    return raw && typeof raw === "object" ? (raw as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function readSeen(): Record<string, number> | null {
  try {
    const raw = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "null");
    return raw && typeof raw === "object" ? (raw as Record<string, number>) : null;
  } catch {
    return null;
  }
}

function saveSeen(seen: Record<string, number>): void {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
  } catch {}
}

function useActive(): boolean {
  const focused = () => document.hasFocus();
  const here = () => document.visibilityState === "visible" && focused();
  const [active, setActive] = useState(here);
  useEffect(() => {
    let timer: number | undefined;
    const away = () => {
      window.clearTimeout(timer);
      setActive(false);
    };
    const poke = () => {
      if (!here()) return away();
      setActive(true);
      window.clearTimeout(timer);
      timer = window.setTimeout(away, IDLE_MS);
    };
    const events = ["pointermove", "pointerdown", "keydown", "wheel", "touchstart", "focus"];
    for (const e of events) window.addEventListener(e, poke, { passive: true });
    window.addEventListener("blur", away);
    document.addEventListener("visibilitychange", poke);
    poke();
    return () => {
      window.clearTimeout(timer);
      for (const e of events) window.removeEventListener(e, poke);
      window.removeEventListener("blur", away);
      document.removeEventListener("visibilitychange", poke);
    };
  }, []);
  return active;
}

function counts(data: GroupsResponse): Record<string, number> {
  const out: Record<string, number> = {};
  for (const g of data.groups) {
    for (const t of g.threads) out[threadKey(g.id, t.participants)] = t.count;
    for (const c of g.channels) if (c.count !== undefined) out[channelKey(g.id, c.name)] = c.count;
  }
  return out;
}

function useLive(onUnauthorized: () => void): { rev: number; connected: boolean; bump: () => void } {
  const [rev, setRev] = useState(0);
  const [connected, setConnected] = useState(false);
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;

  useEffect(() => {
    let probing = false;
    let probed = false;
    const source = new EventSource("/api/events");
    const onChange = () => setRev((r) => r + 1);
    source.addEventListener("change", onChange);
    source.addEventListener("hello", () => setConnected(true));
    source.onopen = () => {
      setConnected(true);
      probing = false;
      probed = false;
    };
    source.onerror = () => {
      setConnected(false);
      if (probing || probed) return;
      probing = true;
      // EventSource hides the HTTP status, so probe once per error until a 401 is seen.
      void fetch("/api/health", { cache: "no-store" })
        .then((res) => {
          if (res.status === 401) {
            probed = true;
            unauthorized.current();
          }
        })
        .catch(() => {})
        .finally(() => {
          probing = false;
        });
    };
    return () => {
      source.removeEventListener("change", onChange);
      source.close();
    };
  }, []);
  return { rev, connected, bump: () => setRev((r) => r + 1) };
}

function agentMember(id: string, group: GroupsResponse["groups"][number] | undefined): Member {
  const known = group?.members.find((m) => m.id === id);
  if (known) return known;
  return {
    id,
    kind: "unknown",
    name: null,
    about: null,
    busy: null,
    cwd: null,
    paused: false,
    alive: false,
    started: null,
    reason: "gone",
    banned: false,
  };
}

const withheldText = (list: { to: string; reason: string }[]) =>
  `withheld for ${list.map((w) => w.to).join(", ")}: ${list[0].reason}`;

export default function App() {
  const mode = useLayoutMode();
  const prefs = usePrefs();
  const [config, setConfig] = useState<WebConfig>(DEFAULT_WEB_CONFIG);
  const theme = useTheme(config);
  const [data, setData] = useState<GroupsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [auth, setAuth] = useState<"checking" | "ok" | "login">("checking");
  const showLogin = useCallback(() => {
    setAuth("login");
    setError(null);
  }, []);
  const showError = useCallback((e: unknown) => {
    if (e instanceof HttpError && e.status === 401) return;
    toast.danger((e as Error).message);
  }, []);
  const { rev, connected, bump } = useLive(showLogin);
  const [history, setHistory] = useState<Item[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [sent, setSent] = useState<Item[]>([]);
  const [view, setView] = useState<View | null>(null);
  const [leftOpen, setLeftOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [notifyPermission, setNotifyPermission] = useState<NotificationPermissionState>(() => notificationPermission());
  const [now, setNow] = useState(() => Date.now());
  const [newChannelFor, setNewChannelFor] = useState<string | null>(null);
  const [newGroupOpen, setNewGroupOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<GroupInfo | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<GroupInfo | null>(null);
  const [channelDelete, setChannelDelete] = useState<{ gid: string; name: string } | null>(null);
  const [addFor, setAddFor] = useState<string | null>(null);
  const [spawnOptions, setSpawnOptions] = useState<SpawnOptionsResponse | null>(null);
  const [attaches, setAttaches] = useState<Record<string, string>>(readAttach);
  const [seen, setSeen] = useState<Record<string, number> | null>(readSeen);
  const [bottomKey, setBottomKey] = useState<string | null>(null);
  const [galleryAt, setGalleryAt] = useState<number | null>(null);
  const [card, setCard] = useState<{ id: string; opener: string } | null>(null);
  const [headerMenu, setHeaderMenu] = useState<{ x: number; y: number; portal: Element | null } | null>(null);
  const [titleCtx, setTitleCtx] = useState<{ x: number; y: number; key: string; view: View; portal: Element | null } | null>(null);
  const active = useActive();
  const headerActions = useRef<HTMLButtonElement>(null);
  const historyTokens = useRef<{ left?: string; right?: string }>({});
  const tokenSeq = useRef(0);

  // Register the auth gate with api() so any 401 from api/post/patch/del opens Login.
  useEffect(() => {
    setUnauthorizedHandler(showLogin);
    return () => setUnauthorizedHandler(undefined);
  }, [showLogin]);

  useEffect(() => {
    let stale = false;
    api<WebConfig>("/api/config")
      .then((c) => !stale && setConfig(validateConfig(c)))
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, []);

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, []);

  useEffect(() => {
    const unlock = () => {
      unlockAudio();
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
    };
    window.addEventListener("pointerdown", unlock, { once: true });
    window.addEventListener("keydown", unlock, { once: true });
    return () => {
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
    };
  }, []);

  useEffect(() => {
    let stale = false;
    api<GroupsResponse>("/api/groups")
      .then((next) => {
        if (stale) return;
        setData(next);
        setSeen((prev) => {
          if (prev) return prev;
          const base = counts(next);
          saveSeen(base);
          return base;
        });
        setError(null);
        setAuth("ok");
      })
      .catch((e: Error) => {
        if (stale) return;
        if (e instanceof HttpError && e.status === 401) return;
        setError(e.message);
        setAuth("ok");
      });
    return () => {
      stale = true;
    };
  }, [rev]);

  useEffect(() => {
    if (!data) return;
    setView((current) => {
      if (current && data.groups.some((g) => g.id === current.gid)) return current;
      const first =
        data.groups.find((g) => g.members.some((m) => m.alive && m.kind !== "human")) ??
        data.groups.find((g) => g.explicit);
      return first ? { gid: first.id, kind: "channel", name: "all" } : null;
    });
  }, [data]);

  useEffect(() => {
    if (!data) return;
    const live = new Set(data.groups.flatMap((g) => g.members.filter((m) => m.alive).map((m) => m.id)));
    setAttaches((prev) => {
      const next = Object.fromEntries(Object.entries(prev).filter(([id]) => live.has(id)));
      if (Object.keys(next).length === Object.keys(prev).length) return prev;
      try {
        localStorage.setItem(ATTACH_KEY, JSON.stringify(next));
      } catch {}
      return next;
    });
  }, [data]);

  useEffect(() => {
    if (!data || !view) {
      setHistory([]);
      setHistoryLoading(false);
      return;
    }
    const query =
      view.kind === "channel"
        ? `group=${encodeURIComponent(view.gid)}&channel=${encodeURIComponent(view.name)}`
        : `group=${encodeURIComponent(view.gid)}&dm=${dmQuery(data.server.humanId, view.ids).map(encodeURIComponent).join(",")}`;
    let stale = false;
    setHistoryLoading(true);
    api<HistoryResponse>(`/api/history?${query}&limit=300`)
      .then((res) => {
        if (stale) return;
        setHistory(res.items);
        setSent((prev) => prev.filter((item) => !res.items.some((h) => h.id === item.id)));
        setHistoryLoading(false);
      })
      .catch((e: Error) => {
        if (stale) return;
        setHistoryLoading(false);
        showError(e);
      });
    return () => {
      stale = true;
    };
  }, [data, view, rev, showError]);

  const all = useMemo(() => (data ? counts(data) : {}), [data]);
  const viewKey = !view ? null : view.kind === "channel" ? channelKey(view.gid, view.name) : threadKey(view.gid, view.ids);
  const atBottom = bottomKey !== null && bottomKey === viewKey;

  useEffect(() => setGalleryAt(null), [viewKey]);

  useEffect(() => {
    if (!data || seen) return;
    const base = counts(data);
    setSeen(base);
    saveSeen(base);
  }, [data, seen]);

  useEffect(() => {
    if (!seen || !viewKey || !active || !atBottom) return;
    const n = all[viewKey] ?? 0;
    if (seen[viewKey] === n) return;
    const next = { ...seen, [viewKey]: n };
    setSeen(next);
    saveSeen(next);
  }, [seen, viewKey, active, atBottom, all]);

  const unread = useMemo(() => {
    const out = new Map<string, number>();
    if (!seen) return out;
    for (const [key, n] of Object.entries(all)) {
      const u = n - (seen[key] ?? 0);
      if (u > 0) out.set(key, u);
    }
    return out;
  }, [all, seen]);

  const group = useMemo(() => data?.groups.find((g) => g.id === view?.gid), [data, view]);
  const muteOptions = useMemo(() => buildMuteChoices(config.muteDurations, now), [config.muteDurations, now]);
  const nameLookup = useMemo<SettingsNameLookup>(() => {
    const groups = data?.groups ?? [];
    const agentIn = (g: GroupInfo, id: string) => {
      const member = g.members.find((m) => m.id === id) ?? g.gone.find((m) => m.id === id);
      return member ? { label: member.name || id, group: g.name || g.id } : null;
    };
    return {
      agent: (id) => {
        for (const g of groups) {
          const found = agentIn(g, id);
          if (found) return found;
        }
        return null;
      },
      view: (key) => {
        for (const g of groups) {
          if (key.startsWith(`${g.id}#`)) {
            return { label: `#${key.slice(g.id.length + 1)}`, group: g.name || g.id };
          }
          if (key.startsWith(`${g.id}:`)) {
            const ids = key.slice(g.id.length + 1).split("-").filter(Boolean);
            return {
              label: ids.map((id) => agentIn(g, id)?.label || id).join(" ↔ "),
              group: g.name || g.id,
            };
          }
        }
        return null;
      },
    };
  }, [data]);

  const members = useMemo(() => {
    if (!group || !view) return [];
    if (view.kind === "dm") return view.ids.map((id) => agentMember(id, group));
    const channel = group.channels.find((c) => c.name === view.name);
    const allMembers = (channel?.members ?? []).map((id) => agentMember(id, group)).filter((m) => m.kind !== "human");
    const live = allMembers.filter((m) => m.alive);
    const inLive = new Set(live.map((m) => m.id));
    const gone = group.gone
      .filter((g) => !inLive.has(g.id))
      .map((g) => ({
        ...agentMember(g.id, group),
        kind: g.kind ?? "unknown",
        name: g.name ?? null,
        reason: g.reason ?? "gone",
        banned: g.banned ?? false,
      }));
    const inGone = new Set(gone.map((m) => m.id));
    const dormant = allMembers.filter((m) => !m.alive && !inGone.has(m.id));
    return [...live, ...gone, ...dormant];
  }, [group, view]);

  const candidates = useMemo(() => {
    if (!group || !view || view.kind !== "channel" || view.name === "all") return [];
    const channel = group.channels.find((c) => c.name === view.name);
    return group.members.filter((m) => m.alive && m.kind !== "human" && !channel?.members.includes(m.id));
  }, [group, view]);

  const items = useMemo(() => {
    if (!view) return [];
    const merged = [...history, ...sent.filter((s) => !history.some((h) => h.id === s.id))];
    return merged.sort((a, b) => (a.ts ?? "").localeCompare(b.ts ?? ""));
  }, [history, sent, view]);

  const images = useMemo(() => imagesOf(items), [items]);
  const openImage = useCallback(
    (url: string) => {
      const i = images.findIndex((im) => im.url === url);
      if (i >= 0) setGalleryAt(i);
    },
    [images],
  );

  const humanId = data?.server.humanId ?? "human";
  useNotifier({
    data,
    view,
    viewKey,
    atBottom,
    active,
    prefs,
    config,
    humanId,
    onOpenView: setView,
  });

  // The narrow-screen member panel is a plain aside, not a modal dialog, so it
  // closes on Escape itself. While a dialog opened from it is up (addFor), leave
  // Escape to that dialog so focus can return to the panel button.
  useEffect(() => {
    if (mode === "desktop" || !rightOpen || addFor) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRight();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [mode, rightOpen, addFor]);


  const login = useCallback(async (token: string): Promise<string | null> => {
    try {
      await post("/api/login", { token });
      window.location.reload();
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      await post("/api/logout", {});
    } catch (e) {
      showError(e);
      return;
    }
    setSettingsOpen(false);
    setData(null);
    setAuth("login");
  }, [showError]);

  const postSend = useCallback(
    (gid: string, to: string, text: string, expectsReply: boolean) =>
      post<SendResponse>("/api/send", { group: gid, to, text, expectsReply }),
    [],
  );

  const send = useCallback(
    async (text: string, expectsReply = false) => {
      if (!view || !data) return;
      const to = view.kind === "channel" ? (view.name === "all" ? "all" : `#${view.name}`) : view.ids.join(",");
      try {
        const res = await postSend(view.gid, to, text, expectsReply);
        const first = res.msgs[0];
        setSent((prev) => [
          ...prev,
          {
            type: "message",
            id: first?.id ?? `local-${Date.now()}`,
            short: first?.short,
            ts: new Date().toISOString(),
            from: { id: data.server.humanId, kind: "human", name: "you" },
            to,
            text,
            expectsReply,
          },
        ]);
        if (!res.msgs.length && !res.deduped) toast.warning(`${to} reached nobody — no live member is in it yet`);
        else if (res.withheld?.length) toast.warning(withheldText(res.withheld));
        bump();
      } catch (e) {
        showError(e);
      }
    },
    [data, view, postSend, bump, showError],
  );

  const sendCard = useCallback(
    async (agentId: string, text: string): Promise<CardSendResult> => {
      if (!view) return { ok: false, error: "no open group" };
      const gid = view.gid;
      try {
        const res = await postSend(gid, agentId, text, false);
        if (!res.msgs.length && !res.deduped) return { ok: false, error: `${agentId} reached nobody` };
        if (res.withheld?.length) toast.warning(withheldText(res.withheld));
        setView({ gid, kind: "dm", ids: [agentId] });
        bump();
        return { ok: true, withheld: res.withheld };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    },
    [view, postSend, bump],
  );

  const moderate = useCallback(
    async (member: Member, action: "pause" | "resume" | "kick" | "ban" | "unban") => {
      if (!view) return;
      try {
        await post(`/api/agents/${encodeURIComponent(member.id)}/${action}`, {
          group: view.gid,
          ...(view.kind === "channel" && view.name !== "all" ? { channel: view.name } : {}),
        });
        bump();
      } catch (e) {
        showError(e);
      }
    },
    [view, showError],
  );

  const remove = useCallback(
    async (member: Member) => {
      if (!view) return;
      try {
        const res = await api<{ killed?: boolean; reason?: string }>(
          `/api/agents/${encodeURIComponent(member.id)}?group=${encodeURIComponent(view.gid)}&kill=1`,
          { method: "DELETE", headers: { "content-type": "application/json" } },
        );
        if (res.killed === false) toast.warning(`${member.name || member.id}: ${res.reason ?? "not killed"}`);
        else toast.success(`${member.name || member.id} deleted`);
        bump();
      } catch (e) {
        showError(e);
      }
    },
    [view, bump, showError],
  );

  const channelMember = useCallback(
    async (member: Member, action: "add" | "remove") => {
      if (!view || view.kind !== "channel" || view.name === "all") return;
      try {
        await post(`/api/channels/${encodeURIComponent(view.gid)}/${encodeURIComponent(view.name)}/members`, {
          id: member.id,
          action,
        });
        bump();
      } catch (e) {
        showError(e);
      }
    },
    [view, bump, showError],
  );

  const remember = useCallback((id: string, attach: string) => {
    setAttaches((prev) => {
      const next = { ...prev, [id]: attach };
      try {
        localStorage.setItem(ATTACH_KEY, JSON.stringify(next));
      } catch {}
      return next;
    });
  }, []);

  const groupLabel = useCallback((gid: string) => data?.groups.find((g) => g.id === gid)?.name || gid, [data]);

  const createGroup = useCallback(async (name?: string) => {
    const res = await post<{ ok: true; group: { id: string } | null }>("/api/groups", name ? { name } : {});
    if (res.group?.id) setView({ gid: res.group.id, kind: "channel", name: "all" });
    bump();
  }, [bump]);

  const renameGroup = useCallback(
    async (target: GroupInfo, name: string) => {
      await patch(`/api/groups/${encodeURIComponent(target.id)}`, { name });
      bump();
    },
    [bump],
  );

  const deleteGroup = useCallback(
    async (target: GroupInfo) => {
      await del(`/api/groups/${encodeURIComponent(target.id)}`);
      setView(null);
      bump();
      toast.success(`Group ${target.name || target.id} deleted`);
    },
    [bump],
  );

  const addMember = useCallback(
    async (gid: string, id: string) => {
      await post(`/api/groups/${encodeURIComponent(gid)}/members`, { id });
      bump();
    },
    [bump],
  );

  const loadSpawnOptions = useCallback(async () => {
    setSpawnOptions(await api<SpawnOptionsResponse>("/api/spawn-options"));
  }, []);

  const spawnAgent = useCallback(
    async (gid: string, input: { agent: string; cwd: string; prompt?: string; name?: string }) => {
      const res = await post<SpawnResponse>("/api/spawn", { group: gid, ...input });
      if (res.attach) remember(res.id, res.attach);
      bump();
      return { id: res.id, attach: res.attach };
    },
    [bump, remember],
  );

  const createChannel = useCallback(
    async (name: string) => {
      if (!newChannelFor) return;
      await post("/api/channels", { group: newChannelFor, name });
      setView({ gid: newChannelFor, kind: "channel", name });
      bump();
    },
    [newChannelFor, bump],
  );

  const muteView = useCallback((key: string, until: number | null) => {
    updatePrefs({ mutedViews: setMuted(getPrefs().mutedViews, key, until, Date.now()) });
  }, []);
  const unmuteView = useCallback((key: string) => {
    updatePrefs({ mutedViews: clearMuted(getPrefs().mutedViews, key) });
  }, []);
  const muteAgent = useCallback((id: string, until: number | null) => {
    updatePrefs({ mutedAgents: setMuted(getPrefs().mutedAgents, id, until, Date.now()) });
  }, []);
  const unmuteAgent = useCallback((id: string) => {
    updatePrefs({ mutedAgents: clearMuted(getPrefs().mutedAgents, id) });
  }, []);
  const markRead = useCallback(
    (key: string) => {
      setSeen((prev) => {
        const base = prev ?? {};
        const n = all[key] ?? 0;
        if (base[key] === n) return prev;
        const next = { ...base, [key]: n };
        saveSeen(next);
        return next;
      });
    },
    [all],
  );
  const setViewNotify = useCallback((key: string, value: "all" | "direct" | "none" | null) => {
    const cur = { ...getPrefs().viewNotify };
    if (value === null) delete cur[key];
    else cur[key] = value;
    updatePrefs({ viewNotify: cur });
  }, []);
  const openSettings = useCallback(() => setSettingsOpen(true), []);
  const requestNotifications = useCallback(async () => {
    const res = await requestNotificationPermission();
    setNotifyPermission(res);
  }, []);

  const openLeft = useCallback(() => {
    if (leftOpen) return;
    const token = `left-${++tokenSeq.current}`;
    historyTokens.current.left = token;
    window.history.pushState({ ...(window.history.state ?? {}), relayDrawer: token }, "");
    setLeftOpen(true);
  }, [leftOpen]);
  const closeLeft = useCallback(() => {
    const token = historyTokens.current.left;
    historyTokens.current.left = undefined;
    setLeftOpen(false);
    if (token && (window.history.state as { relayDrawer?: string } | null)?.relayDrawer === token) window.history.back();
  }, []);
  const openRight = useCallback(() => {
    if (rightOpen) return;
    const token = `right-${++tokenSeq.current}`;
    historyTokens.current.right = token;
    window.history.pushState({ ...(window.history.state ?? {}), relayDrawer: token }, "");
    setRightOpen(true);
  }, [rightOpen]);
  const closeRight = useCallback(() => {
    const token = historyTokens.current.right;
    historyTokens.current.right = undefined;
    setRightOpen(false);
    if (token && (window.history.state as { relayDrawer?: string } | null)?.relayDrawer === token) window.history.back();
  }, []);

  const selectGroup = useCallback((gid: string) => {
    setView({ gid, kind: "channel", name: "all" });
    closeLeft();
  }, [closeLeft]);

  useEffect(() => {
    const onPop = (event: PopStateEvent) => {
      const state = event.state as { relayDrawer?: string } | null;
      const l = historyTokens.current.left;
      if (l && state?.relayDrawer !== l) {
        historyTokens.current.left = undefined;
        setLeftOpen(false);
      }
      const r = historyTokens.current.right;
      if (r && state?.relayDrawer !== r) {
        historyTokens.current.right = undefined;
        setRightOpen(false);
      }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    if (mode !== "phone") closeLeft();
    if (mode === "desktop") closeRight();
  }, [mode, closeLeft, closeRight]);

  const nameOf = (id: string) => agentMember(id, group).name;
  const name = (id: string) => nameOf(id) || id;
  const cardEnv = useMemo<CardContextValue>(
    () => ({
      openId: card?.id ?? null,
      opener: card?.opener ?? null,
      open: (id: string, opener: string) => setCard({ id, opener }),
      close: () => setCard(null),
      channel: view?.kind === "channel" ? view.name : null,
      groupId: view?.gid ?? null,
      memberOf: (id: string) => agentMember(id, group),
      onAction: moderate,
      onDelete: remove,
      sendCard,
      mutedAgents: prefs.mutedAgents,
      now,
      muteChoices: muteOptions,
      onMuteAgent: muteAgent,
      onUnmuteAgent: unmuteAgent,
    }),
    [card, view, group, moderate, remove, sendCard, prefs.mutedAgents, now, muteOptions, muteAgent, unmuteAgent],
  );

  const withYou = view?.kind === "dm" && view.ids.length === 1;
  const title = !view
    ? "Agent Relay"
    : view.kind === "channel"
      ? `#${view.name}`
      : withYou
        ? `You ↔ ${name(view.ids[0])}`
        : view.ids.map(name).join(" ↔ ");
  const listed = data ? counts({ ...data, groups: data.groups.filter((g) => isListed(g, view?.gid)) }) : {};
  const unreadTotal = Object.keys(listed).reduce((sum, key) => sum + (unread.get(key) ?? 0), 0);
  const place =
    group && view
      ? `${group.name || group.id}@${view.kind === "channel" ? view.name : view.ids.map(name).join(" ↔ ")}`
      : "Agent Relay";
  const tabTitle = `${unreadTotal ? `(${unreadTotal}) ` : ""}${place}`;

  useLayoutEffect(() => {
    document.title = tabTitle;
  }, [tabTitle]);
  useLayoutEffect(() => {
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (link) link.href = favicon(unreadTotal);
  }, [unreadTotal]);

  const total = viewKey ? all[viewKey] : undefined;
  const subtitle = group
    ? (total !== undefined ? `${total} message${total === 1 ? "" : "s"} · ` : "") +
      (view?.kind === "dm"
        ? `${withYou ? "Direct message with you" : "Between agents"} · ${view.ids
            .map((id) => `${name(id)} ${agentMember(id, group).alive ? "live" : "gone"}`)
            .join(" · ")}`
        : `${group.name || group.id} · ${members.filter((m) => m.alive).length} live`)
    : "";
  const heading =
    view?.kind === "dm" ? (
      <span className="flex items-center gap-1.5">
        {withYou && <Pin id={data?.server.humanId ?? "human"} human />}
        {view.ids.map((id, i) => (
          <span key={id} className="flex items-center gap-1.5">
            {(i > 0 || withYou) && (
              <Typography type="body-sm" color="muted" className="leading-5">
                ↔
              </Typography>
            )}
            <Pin id={id} name={nameOf(id)} kind={agentMember(id, group).kind} onOpen={cardEnv.open} />
          </span>
        ))}
      </span>
    ) : (
      title
    );

  const viewMenuItems = (key: string, v: View): MenuItemDef[] => {
    const items: MenuItemDef[] = [{ id: "read", label: "Mark as read", onSelect: () => markRead(key) }];
    const muted = isMuted(prefs.mutedViews, key, now);
    const muteUntil = prefs.mutedViews[key];
    const muteChildren: MenuItemDef[] = muteOptions.map((choice) => ({
      id: `mute-${choice.token}`,
      label: choice.label,
      description: muted && muteUntil === choice.until ? "current" : undefined,
      onSelect: () => muteView(key, choice.until),
    }));
    if (muted) {
      const remaining = muteUntil === null ? null : formatRemaining(muteUntil, now);
      muteChildren.push({
        id: "unmute",
        label: remaining ? `Unmute (${remaining})` : "Unmute",
        separatorBefore: true,
        onSelect: () => unmuteView(key),
      });
    }
    items.push({
      id: "mute",
      label: v.kind === "channel" ? "Mute channel" : "Mute conversation",
      children: muteChildren,
    });
    const override = prefs.viewNotify[key];
    const labels = { all: "All messages", direct: "Only to me", none: "Nothing" } as const;
    items.push({
      id: "notify",
      label: "Notification settings",
      description: override ? labels[override] : "Default",
      children: [
        { id: "default", label: "Default", onSelect: () => setViewNotify(key, null) },
        { id: "all", label: "All messages", onSelect: () => setViewNotify(key, "all") },
        { id: "direct", label: "Only to me", onSelect: () => setViewNotify(key, "direct") },
        { id: "none", label: "Nothing", onSelect: () => setViewNotify(key, "none") },
      ],
    });
    if (v.kind === "channel" && v.name !== "all") {
      items.push({ id: "delete", label: "Delete channel", danger: true, separatorBefore: true, onSelect: () => setChannelDelete({ gid: v.gid, name: v.name }) });
    }
    return items;
  };

  const groupMenuItems: MenuItemDef[] = group
    ? [
        { id: "new-group", label: "New group", onSelect: () => setNewGroupOpen(true) },
        { id: "add", label: "Add agent", onSelect: () => setAddFor(group.id) },
        { id: "channel", label: "New channel", onSelect: () => setNewChannelFor(group.id) },
        { id: "rename", label: "Rename group", onSelect: () => setRenameTarget(group) },
        { id: "delete", label: "Delete group", danger: true, separatorBefore: true, onSelect: () => setDeleteTarget(group) },
        { id: "settings", label: "Settings", separatorBefore: true, onSelect: openSettings },
        ...(data?.server.pending.includes("createChannel") ? [{ id: "pending", label: "Channels pending", disabled: true }] : []),
      ]
    : [
        { id: "new-group", label: "New group", onSelect: () => setNewGroupOpen(true) },
        { id: "settings", label: "Settings", onSelect: openSettings },
        ...(data?.server.pending.includes("createChannel") ? [{ id: "pending", label: "Channels pending", disabled: true }] : []),
      ];

  if (auth === "login") {
    return <Login onSubmit={login} />;
  }

  if (auth === "checking" && !data) {
    return (
      <div className="flex h-dvh w-full items-center justify-center bg-background text-foreground">
        <h1 className="text-lg font-semibold">Agent Relay</h1>
      </div>
    );
  }

  const gridCols =
    mode === "desktop"
      ? group && view
        ? "72px 240px minmax(0,1fr) 240px"
        : "72px minmax(0,1fr)"
      : mode === "tablet"
        ? group && view
          ? "72px 240px minmax(0,1fr)"
          : "72px minmax(0,1fr)"
        : "minmax(0,1fr)";

  const memberList = group && data && view ? (
    <MemberList
      members={members}
      humanId={data.server.humanId}
      channel={view.kind === "channel" ? view.name : null}
      candidates={candidates}
      attaches={attaches}
      groupLabel={group.name || group.id}
      mutedAgents={prefs.mutedAgents}
      now={now}
      muteChoices={muteOptions}
      onAddMember={() => setAddFor(group.id)}
      onChannelMember={channelMember}
      onAction={moderate}
      onDelete={remove}
      onOpen={cardEnv.open}
      onMuteAgent={muteAgent}
      onUnmuteAgent={unmuteAgent}
    />
  ) : null;

  const paneProps = data
    ? {
        items,
        loading: historyLoading,
        humanId: data.server.humanId,
        nameOf,
        follow: active,
        unread: viewKey ? (unread.get(viewKey) ?? 0) : 0,
        onBottom: (b: boolean) => setBottomKey(b ? viewKey : null),
        onOpenImage: openImage,
        onOpenCard: cardEnv.open,
        emptyHint: view ? "No messages yet. Say hello." : "No group open.",
        footer: (
          <Composer
            placeholder={view ? `Message ${title}` : "Select a channel"}
            disabled={!view}
            onSend={send}
          />
        ),
      }
    : null;

  return (
    <>
      <CardContext.Provider value={cardEnv}>
        <div className="flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground">
          {error && (
            <Alert status="danger" className="m-2">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Description>{error}</Alert.Description>
              </Alert.Content>
            </Alert>
          )}
          <div
            className="grid min-h-0 flex-1 overflow-hidden"
            style={{ gridTemplateColumns: gridCols, gridTemplateRows: "minmax(0,1fr)" }}
          >
            {mode !== "phone" && data && (
              <Rail
                data={data}
                view={view}
                unread={unread}
                onSelectGroup={selectGroup}
                onNewGroup={() => setNewGroupOpen(true)}
                onSettings={openSettings}
              />
            )}
            {mode !== "phone" && data && group && view && (
              <Sidebar
                group={group}
                view={view}
                unread={unread}
                mutedViews={prefs.mutedViews}
                now={now}
                muteChoices={muteOptions}
                viewNotify={prefs.viewNotify}
                onSelect={(v) => setView(v)}
                onNewChannel={setNewChannelFor}
                onAdd={setAddFor}
                onRenameGroup={setRenameTarget}
                onDeleteGroup={setDeleteTarget}
                onMuteView={muteView}
                onUnmuteView={unmuteView}
                onMarkRead={markRead}
                onViewNotify={setViewNotify}
                onDeleteChannel={(gid, name) => setChannelDelete({ gid, name })}
                connected={connected}
                port={data.server.port}
                onOpenSettings={openSettings}
              />
            )}
            <main className="flex min-h-0 min-w-0 flex-col overflow-hidden">
              <header className="flex h-12 shrink-0 items-center gap-1 border-b border-separator px-2">
                {mode === "phone" && (
                  <Button
                    isIconOnly
                    variant="ghost"
                    aria-label="Open navigation"
                    onPress={openLeft}
                    className="size-11 min-h-11 min-w-11 shrink-0"
                  >
                    <Bars aria-hidden className="size-5" />
                  </Button>
                )}
                {mode === "phone" && view ? (
                  <nav aria-label="Current channel" className="min-w-0 flex-1">
                    <h1 className="min-w-0">
                      <button
                        type="button"
                        aria-label={title}
                        onClick={openLeft}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          if (viewKey) setTitleCtx({ x: e.clientX, y: e.clientY, key: viewKey, view, portal: e.currentTarget.closest('[role="dialog"],[role="alertdialog"]') });
                        }}
                        onKeyDown={(e) => {
                          if ((e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) && viewKey) {
                            e.preventDefault();
                            const r = e.currentTarget.getBoundingClientRect();
                            setTitleCtx({ x: r.left + 16, y: r.bottom, key: viewKey, view, portal: e.currentTarget.closest('[role="dialog"],[role="alertdialog"]') });
                          }
                        }}
                        className={`flex min-h-11 min-w-11 max-w-full items-center gap-1 truncate text-left text-base font-semibold ${
                          viewKey && isMuted(prefs.mutedViews, viewKey, now) ? "text-[var(--muted)]" : ""
                        }`}
                      >
                        <span className="min-w-0 truncate">{title}</span>
                        {viewKey && isMuted(prefs.mutedViews, viewKey, now) && (
                          <BellSlash aria-hidden className="size-4 shrink-0 text-[var(--muted)]" />
                        )}
                      </button>
                    </h1>
                  </nav>
                ) : (
                  <h1 className="min-w-0 flex-1 truncate px-1 text-base font-semibold" title={title}>
                    <span className="truncate">{heading}</span>
                    {subtitle && <span className="text-muted"> · {subtitle}</span>}
                  </h1>
                )}
                {mode === "phone" && (
                  <Button
                    ref={headerActions}
                    isIconOnly
                    variant="ghost"
                    aria-label="Group actions"
                    onPress={() => {
                      const r = headerActions.current?.getBoundingClientRect();
                      setHeaderMenu({ x: Math.max(8, (r?.right ?? 200) - 224), y: (r?.bottom ?? 48) + 4, portal: headerActions.current?.closest('[role="dialog"],[role="alertdialog"]') ?? null });
                    }}
                    className="size-11 min-h-11 min-w-11 shrink-0"
                  >
                    <Ellipsis aria-hidden className="size-5" />
                  </Button>
                )}
                {mode === "tablet" && group && !rightOpen && (
                  <Button
                    isIconOnly
                    variant="ghost"
                    aria-label="Add an agent"
                    onPress={() => setAddFor(group.id)}
                    className="size-11 min-h-11 min-w-11 shrink-0"
                  >
                    <PersonPlus aria-hidden className="size-5" />
                  </Button>
                )}
                {mode !== "desktop" && group && (
                  <Button
                    isIconOnly
                    variant="ghost"
                    aria-label="Members"
                    onPress={openRight}
                    className="size-11 min-h-11 min-w-11 shrink-0"
                  >
                    <Persons aria-hidden className="size-5" />
                  </Button>
                )}
              </header>
              {data && paneProps ? (
                <MessagePane key={viewKey ?? ""} {...paneProps} />
              ) : (
                <div className="flex flex-1 items-center justify-center p-4 text-sm text-muted">Loading…</div>
              )}
            </main>
            {mode === "desktop" && memberList}
          </div>
          {!group || !view ? (
            <div className="pointer-events-none fixed inset-0 flex items-center justify-center p-6">
              <div className="pointer-events-auto flex max-w-sm flex-col items-center gap-3 rounded-2xl border border-separator bg-surface p-6 text-center shadow-xl">
                <Typography type="h3">No group open</Typography>
                <Typography type="body-sm" color="muted">
                  Create a group or link two agents to start one.
                </Typography>
                <Button variant="primary" className="min-h-11 min-w-11" onPress={() => setNewGroupOpen(true)}>
                  New group
                </Button>
              </div>
            </div>
          ) : null}
          <Gallery
            images={images}
            index={galleryAt}
            labelOf={(id) => (id === data?.server.humanId ? "you" : name(id))}
            onIndex={setGalleryAt}
            onClose={() => setGalleryAt(null)}
          />
          <NewChannelDialog
            open={!!newChannelFor}
            group={newChannelFor ?? ""}
            onClose={() => setNewChannelFor(null)}
            onCreate={createChannel}
          />
          <NewGroupDialog open={newGroupOpen} onClose={() => setNewGroupOpen(false)} onCreate={createGroup} />
          <RenameGroupDialog
            open={!!renameTarget}
            current={renameTarget?.name ?? renameTarget?.id ?? ""}
            onClose={() => setRenameTarget(null)}
            onRename={(n) => renameGroup(renameTarget as GroupInfo, n)}
          />
          <ConfirmDialog
            open={!!deleteTarget}
            title="Delete group?"
            body={`Remove group ${deleteTarget?.name || deleteTarget?.id}. Its members stay; its channels and history are pruned later.`}
            confirmLabel="Delete group"
            danger
            onConfirm={() => {
              const target = deleteTarget;
              setDeleteTarget(null);
              if (target) void deleteGroup(target).catch(showError);
            }}
            onClose={() => setDeleteTarget(null)}
          />
          <ConfirmDialog
            open={!!channelDelete}
            title="Delete channel?"
            body={`Remove #${channelDelete?.name ?? ""} from this group. Its messages stay on disk but the channel is no longer listed.`}
            confirmLabel="Delete channel"
            danger
            onConfirm={() => {
              const target = channelDelete;
              setChannelDelete(null);
              if (!target) return;
              void del(`/api/channels/${encodeURIComponent(target.gid)}/${encodeURIComponent(target.name)}`)
                .then(() => {
                  toast.success(`#${target.name} deleted`);
                  bump();
                })
                .catch(showError);
            }}
            onClose={() => setChannelDelete(null)}
          />
          <AddAgentDialog
            open={!!addFor}
            groupLabel={addFor ? groupLabel(addFor) : ""}
            candidates={(data?.roster ?? [])
              .filter((r) => r.kind !== "human" && !(data?.groups.find((g) => g.id === addFor)?.members ?? []).some((m) => m.id === r.id))
              .map((r) => ({
                id: r.id,
                name: r.name,
                kind: r.kind,
                groups: r.groups,
                groupNames: Object.fromEntries((data?.groups ?? []).map((g) => [g.id, g.name || g.id])),
              }))}
            options={spawnOptions}
            onLoadOptions={loadSpawnOptions}
            onAdd={(id) => (addFor ? addMember(addFor, id) : Promise.resolve())}
            onSpawn={async (input) => (addFor ? spawnAgent(addFor, input) : { id: "", attach: "" })}
            onClose={() => setAddFor(null)}
          />
          {data && (
            <SettingsDialog
              open={settingsOpen}
              onClose={() => setSettingsOpen(false)}
              prefs={prefs}
              config={config}
              onChange={(patch) => updatePrefs(patch)}
              onReset={resetPrefs}
              theme={theme.mode}
              stylix={theme.stylix}
              server={data.server}
              connected={connected}
              notifyPermission={notifyPermission}
              onRequestNotifications={() => void requestNotifications()}
              onLogout={() => void logout()}
              nameLookup={nameLookup}
            />
          )}
        </div>
      {mode === "phone" && leftOpen && data && (
        <Drawer isOpen={leftOpen} onOpenChange={(open) => (open ? openLeft() : closeLeft())}>
          <Drawer.Backdrop>
            <Drawer.Content placement="left" className="w-[min(336px,90vw)] max-w-none">
              <Drawer.Dialog className="flex h-dvh max-h-dvh w-full max-w-none flex-col rounded-none p-0">
                <Drawer.Header className="sr-only">
                  <Drawer.Heading>Navigation</Drawer.Heading>
                </Drawer.Header>
                <Drawer.Body className="flex min-h-0 flex-1 flex-row overflow-hidden p-0">
                  <Rail
                    data={data}
                    view={view}
                    unread={unread}
                    onSelectGroup={selectGroup}
                    onNewGroup={() => setNewGroupOpen(true)}
                    onSettings={openSettings}
                  />
                  {group && view && (
                    <Sidebar
                      group={group}
                      view={view}
                      unread={unread}
                      mutedViews={prefs.mutedViews}
                      now={now}
                      muteChoices={muteOptions}
                      viewNotify={prefs.viewNotify}
                      onSelect={(v) => {
                        setView(v);
                        closeLeft();
                      }}
                      onNewChannel={setNewChannelFor}
                      onAdd={setAddFor}
                      onRenameGroup={setRenameTarget}
                      onDeleteGroup={setDeleteTarget}
                      onMuteView={muteView}
                      onUnmuteView={unmuteView}
                      onMarkRead={markRead}
                      onViewNotify={setViewNotify}
                      onDeleteChannel={(gid, name) => setChannelDelete({ gid, name })}
                      connected={connected}
                      port={data.server.port}
                      onOpenSettings={openSettings}
                    />
                  )}
                </Drawer.Body>
              </Drawer.Dialog>
            </Drawer.Content>
          </Drawer.Backdrop>
        </Drawer>
      )}
      {mode !== "desktop" && rightOpen && data && (
        <>
          <div
            className="fixed inset-0 z-20 bg-black/40"
            aria-hidden
            onClick={closeRight}
          />
          {memberList}
        </>
      )}
      {headerMenu && (
        <ActionMenu
          key={`header:${headerMenu.x}:${headerMenu.y}`}
          x={headerMenu.x}
          y={headerMenu.y}
          label={`${group ? group.name || group.id : "Agent Relay"} actions`}
          portal={headerMenu.portal}
          items={groupMenuItems.map((it) => ({
            ...it,
            onSelect: () => {
              headerActions.current?.focus();
              it.onSelect?.();
            },
          }))}
          onClose={() => setHeaderMenu(null)}
        />
      )}
      {titleCtx && (
        <ActionMenu
          key={`title:${titleCtx.key}:${titleCtx.x}:${titleCtx.y}`}
          x={titleCtx.x}
          y={titleCtx.y}
          label={`${title} actions`}
          portal={titleCtx.portal}
          items={viewMenuItems(titleCtx.key, titleCtx.view)}
          onClose={() => setTitleCtx(null)}
        />
      )}
      <Toast.Provider placement="bottom" width={320} />
      </CardContext.Provider>
    </>
  );
}
