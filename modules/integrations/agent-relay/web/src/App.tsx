import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Button, Chip, Separator, Skeleton, Surface, Text } from "@heroui/react";
import {
  api,
  del,
  patch,
  post,
  type GroupsResponse,
  type GroupInfo,
  type HistoryResponse,
  type Item,
  type Member,
  type SendResponse,
  type SpawnOptionsResponse,
  type SpawnResponse,
} from "./api";
import Sidebar from "./components/Sidebar";
import MessagePane from "./components/MessagePane";
import MemberList from "./components/MemberList";
import Composer from "./components/Composer";
import { Dot, Pin } from "./components/Pin";
import Gallery, { imagesOf } from "./components/Gallery";
import { AddMemberDialog, ConfirmDialog, NewChannelDialog, NewGroupDialog, RenameGroupDialog, SpawnDialog } from "./components/dialogs";
import { CardContext, channelKey, dmQuery, favicon, isListed, threadKey, type CardContextValue, type CardSendResult } from "./lib";
import { useTheme } from "./theme";

export type View =
  | { gid: string; kind: "channel"; name: string }
  | { gid: string; kind: "dm"; ids: string[] };

// Message count per thread or channel when the user last saw it; v1 held timestamps.
const SEEN_KEY = "agent-relay.web.seen.v2";
// Away after this long without input, even with the tab focused.
const IDLE_MS = 60_000;
// Attach commands for agents this browser spawned, so the command survives a reload.
const ATTACH_KEY = "agent-relay.web.attach";

function readAttach(): Record<string, string> {
  try {
    const raw = JSON.parse(localStorage.getItem(ATTACH_KEY) ?? "{}");
    return raw && typeof raw === "object" ? (raw as Record<string, string>) : {};
  } catch {
    return {};
  }
}

// null means this browser never stored counts: the first payload becomes the baseline.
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

// Present means the tab is visible and focused and the user gave input within IDLE_MS.
function useActive(): boolean {
  const here = () => document.visibilityState === "visible" && document.hasFocus();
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

// Every thread and channel the payload knows, keyed like seen, with its message count.
function counts(data: GroupsResponse): Record<string, number> {
  const out: Record<string, number> = {};
  for (const g of data.groups) {
    for (const t of g.threads) out[threadKey(g.id, t.participants)] = t.count;
    for (const c of g.channels) if (c.count !== undefined) out[channelKey(g.id, c.name)] = c.count;
  }
  return out;
}

function useLive(): { rev: number; connected: boolean; bump: () => void } {
  const [rev, setRev] = useState(0);
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    const source = new EventSource("/api/events");
    const onChange = () => setRev((r) => r + 1);
    source.addEventListener("change", onChange);
    source.addEventListener("hello", () => setConnected(true));
    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false);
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
  const { theme, toggle, system } = useTheme();
  const { rev, connected, bump } = useLive();
  const [data, setData] = useState<GroupsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [history, setHistory] = useState<Item[]>([]);
  const [sent, setSent] = useState<Item[]>([]);
  const [newChannelFor, setNewChannelFor] = useState<string | null>(null);
  const [newGroupOpen, setNewGroupOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<GroupInfo | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<GroupInfo | null>(null);
  const [spawnFor, setSpawnFor] = useState<string | null>(null);
  const [addFor, setAddFor] = useState<string | null>(null);
  const [spawnOptions, setSpawnOptions] = useState<SpawnOptionsResponse | null>(null);
  const [attaches, setAttaches] = useState<Record<string, string>>(readAttach);
  const [seen, setSeen] = useState<Record<string, number> | null>(readSeen);
  const [bottomKey, setBottomKey] = useState<string | null>(null);
  const [galleryAt, setGalleryAt] = useState<number | null>(null);
  const [card, setCard] = useState<{ id: string; opener: string } | null>(null);
  const active = useActive();

  useEffect(() => {
    let stale = false;
    api<GroupsResponse>("/api/groups")
      .then((next) => {
        if (stale) return;
        setData(next);
        setError(null);
      })
      .catch((e: Error) => !stale && setError(e.message));
    return () => {
      stale = true;
    };
  }, [rev]);

  useEffect(() => {
    if (!data) return;
    setView((current) => {
      if (current && data.groups.some((g) => g.id === current.gid)) return current;
      // Dead link-made groups stay on disk for /resume; opening one would list it as "empty".
      const first = data.groups.find((g) => g.members.some((m) => m.alive && m.kind !== "human")) ?? data.groups.find((g) => g.explicit);
      return first ? { gid: first.id, kind: "channel", name: "all" } : null;
    });
  }, [data]);

  // An attach hint only helps while its agent is running: drop it once /api/groups no longer has it.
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
    if (!data || !view) return;
    const query =
      view.kind === "channel"
        ? `group=${encodeURIComponent(view.gid)}&channel=${encodeURIComponent(view.name)}`
        : `group=${encodeURIComponent(view.gid)}&dm=${dmQuery(data.server.humanId, view.ids).map(encodeURIComponent).join(",")}`;
    let stale = false;
    api<HistoryResponse>(`/api/history?${query}&limit=300`)
      .then((res) => {
        if (stale) return;
        setHistory(res.items);
        setSent((prev) => prev.filter((item) => !res.items.some((h) => h.id === item.id)));
      })
      .catch((e: Error) => !stale && setNotice(e.message));
    return () => {
      stale = true;
    };
  }, [data, view, rev]);

  const all = useMemo(() => (data ? counts(data) : {}), [data]);
  const viewKey = !view ? null : view.kind === "channel" ? channelKey(view.gid, view.name) : threadKey(view.gid, view.ids);

  // Keyed by view so the previous view's "at bottom" cannot mark the new one read.
  const atBottom = bottomKey !== null && bottomKey === viewKey;

  // The viewer is tied to what the open view shows; switching views closes it.
  useEffect(() => setGalleryAt(null), [viewKey]);

  // First run baselines everything; after that a missing key is a new thread, unread from its first message.
  useEffect(() => {
    if (!data || seen) return;
    setSeen(all);
    saveSeen(all);
  }, [data, seen, all]);

  // Only a present user scrolled to the bottom reads the open view; idle or scrolled up leaves it pending.
  useEffect(() => {
    if (!seen || !viewKey || !active || !atBottom) return;
    const n = all[viewKey] ?? 0;
    if (seen[viewKey] === n) return;
    const next = { ...seen, [viewKey]: n };
    setSeen(next);
    saveSeen(next);
  }, [seen, viewKey, active, atBottom, all]);

  // History pruning can shrink a count below the stored one; that is zero unread, not negative.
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

  const members = useMemo(() => {
    if (!group || !view) return [];
    if (view.kind === "dm") return view.ids.map((id) => agentMember(id, group));
    const channel = group.channels.find((c) => c.name === view.name);
    const all = (channel?.members ?? []).map((id) => agentMember(id, group)).filter((m) => m.kind !== "human");
    const live = all.filter((m) => m.alive);
    const inLive = new Set(live.map((m) => m.id));
    const gone = group.gone
      .filter((g) => !inLive.has(g.id))
      .map((g) => ({
        ...agentMember(g.id, group),
        kind: g.kind ?? "unknown",
        name: g.name ?? null,
        reason: g.reason ?? "gone",
        banned: g.banned ?? false,
      }))
      .slice(0, 5);
    const inGone = new Set(gone.map((m) => m.id));
    const dormant = all.filter((m) => !m.alive && !inGone.has(m.id)).slice(0, 5);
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

  const postSend = useCallback(
    (gid: string, to: string, text: string, expectsReply: boolean) =>
      post<SendResponse>("/api/send", { group: gid, to, text, expectsReply }),
    [],
  );

  const send = useCallback(
    async (text: string, expectsReply = false) => {
      if (!view || !data) return;
      const to = view.kind === "channel" ? (view.name === "all" ? "all" : `#${view.name}`) : view.ids.join(",");
      setNotice(null);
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
        if (!res.msgs.length && !res.deduped) {
          setNotice(`${to} reached nobody — no live member is in it yet`);
        } else if (res.withheld?.length) {
          setNotice(withheldText(res.withheld));
        }
        bump();
      } catch (e) {
        setNotice((e as Error).message);
      }
    },
    [data, view, postSend],
  );

  // The relay never moves a user's one-agent send to a channel, so it always lands in that agent's DM.
  const sendCard = useCallback(
    async (agentId: string, text: string): Promise<CardSendResult> => {
      if (!view) return { ok: false, error: "no open group" };
      const gid = view.gid;
      setNotice(null);
      try {
        const res = await postSend(gid, agentId, text, false);
        if (!res.msgs.length && !res.deduped) return { ok: false, error: `${agentId} reached nobody` };
        // Switching view can close the card, so a withheld reason also goes to the page notice.
        if (res.withheld?.length) setNotice(withheldText(res.withheld));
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
      setNotice(null);
      try {
        await post(`/api/agents/${encodeURIComponent(member.id)}/${action}`, {
          group: view.gid,
          ...(view.kind === "channel" && view.name !== "all" ? { channel: view.name } : {}),
        });
        bump();
      } catch (e) {
        setNotice((e as Error).message);
      }
    },
    [view],
  );

  const remove = useCallback(
    async (member: Member) => {
      if (!view) return;
      setNotice(null);
      setFlash(null);
      try {
        const res = await api<{ killed?: boolean; reason?: string }>(
          `/api/agents/${encodeURIComponent(member.id)}?group=${encodeURIComponent(view.gid)}&kill=1`,
          { method: "DELETE", headers: { "content-type": "application/json" } },
        );
        // Core reports whether it could verify the process, so show that instead of "deleted".
        if (res.killed === false) setNotice(`${member.name || member.id}: ${res.reason ?? "not killed"}`);
        else setFlash(`${member.name || member.id} deleted`);
        bump();
      } catch (e) {
        setNotice((e as Error).message);
      }
    },
    [view, bump],
  );

  const channelMember = useCallback(
    async (member: Member, action: "add" | "remove") => {
      if (!view || view.kind !== "channel" || view.name === "all") return;
      setNotice(null);
      try {
        await post(`/api/channels/${encodeURIComponent(view.gid)}/${encodeURIComponent(view.name)}/members`, {
          id: member.id,
          action,
        });
        bump();
      } catch (e) {
        setNotice((e as Error).message);
      }
    },
    [view, bump],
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

  const groupLabel = useCallback(
    (gid: string) => data?.groups.find((g) => g.id === gid)?.name || gid,
    [data],
  );

  const createGroup = useCallback(async (name?: string) => {
    const res = await post<{ ok: true; group: { id: string } | null }>("/api/groups", name ? { name } : {});
    if (res.group?.id) setView({ gid: res.group.id, kind: "channel", name: "all" });
    bump();
  }, []);

  const renameGroup = useCallback(
    async (group: GroupInfo, name: string) => {
      await patch(`/api/groups/${encodeURIComponent(group.id)}`, { name });
      bump();
    },
    [bump],
  );

  const deleteGroup = useCallback(async (group: GroupInfo) => {
    await del(`/api/groups/${encodeURIComponent(group.id)}`);
    setView(null);
    bump();
  }, [bump]);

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
    [newChannelFor],
  );

  const nameOf = (id: string) => agentMember(id, group).name;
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
    }),
    [card, view, group, moderate, remove, sendCard],
  );
  const name = (id: string) => nameOf(id) || id;
  // A lone id is the user's own thread; two or more ids are agents talking to each other.
  const withYou = view?.kind === "dm" && view.ids.length === 1;
  const title = !view
    ? "agent-relay"
    : view.kind === "channel"
      ? `#${view.name}`
      : withYou
        ? `You ↔ ${name(view.ids[0])}`
        : view.ids.map(name).join(" ↔ ");
  // Only groups the sidebar lists: unread in a hidden one could never be cleared.
  const listed = data ? counts({ ...data, groups: data.groups.filter((g) => isListed(g, view?.gid)) }) : {};
  const unreadTotal = Object.keys(listed).reduce((sum, key) => sum + (unread.get(key) ?? 0), 0);
  const place = group && view ? ` ${group.name || group.id}@${view.kind === "channel" ? view.name : view.ids.map(name).join(" ↔ ")}` : "";
  const tabTitle = `${unreadTotal ? `(${unreadTotal}) ` : ""}${place}`;
  useEffect(() => {
    document.title = tabTitle;
  }, [tabTitle]);
  useEffect(() => {
    document.querySelector<HTMLLinkElement>('link[rel="icon"]')!.href = favicon(unreadTotal);
  }, [unreadTotal]);

  const total = viewKey ? all[viewKey] : undefined;
  const subtitle = group
    ? (total !== undefined ? `${total} message${total === 1 ? "" : "s"} · ` : "") +
      (view?.kind === "dm"
      ? `${withYou ? "Direct message with you" : "Between agents"} · ${view.ids.map((id) => `${name(id)} ${agentMember(id, group).alive ? "live" : "gone"}`).join(" · ")}`
      : `${group.name || group.id} · ${members.filter((m) => m.alive).length} live`)
    : "";
  const heading =
    view?.kind === "dm" ? (
      <span className="flex items-center gap-1.5">
        {withYou && <Pin id={data?.server.humanId ?? "human"} human />}
        {view.ids.map((id, i) => (
          <span key={id} className="flex items-center gap-1.5">
            {(i > 0 || withYou) && (
              <Text size="sm" variant="muted">
                ↔
              </Text>
            )}
            <Pin id={id} name={nameOf(id)} kind={agentMember(id, group).kind} onOpen={cardEnv.open} />
          </span>
        ))}
      </span>
    ) : (
      title
    );

  return (
    <CardContext.Provider value={cardEnv}>
    <div className="flex h-full flex-col">
      {error && (
        <Alert status="danger" className="m-2">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>{error}</Alert.Description>
          </Alert.Content>
        </Alert>
      )}
      <div className="flex min-h-0 flex-1">
        {data ? (
          <Sidebar
            data={data}
            view={view}
            unread={unread}
            onSelect={setView}
            onNewChannel={setNewChannelFor}
            onNewGroup={() => setNewGroupOpen(true)}
            onSpawn={setSpawnFor}
            onRenameGroup={setRenameTarget}
            onDeleteGroup={setDeleteTarget}
            footer={
              <>
                <Dot tone={connected ? "live" : "gone"} size="sm" />
                <Text size="xs" variant="muted">
                  {connected ? "live" : "reconnecting"} · :{data.server.port}
                </Text>
                {system ? (
                  <Text size="xs" variant="muted" className="ml-auto" title="Colors follow the system theme (stylix)">
                    system theme
                  </Text>
                ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  className="ml-auto"
                  aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
                  onPress={toggle}
                >
                  {theme === "dark" ? "\u2600\uFE0E" : "\u263E"}
                </Button>
                )}
              </>
            }
          />
        ) : (
          <Surface className="flex w-64 shrink-0 flex-col gap-2 p-3">
            <Skeleton className="h-5 w-32" />
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-8 w-full" />
            ))}
          </Surface>
        )}
        <Separator orientation="vertical" />
        <main className="flex min-w-0 flex-1 flex-col">
          <header className="flex items-center gap-3 px-4 py-3">
            <div className="min-w-0">
              <h1 className="truncate">
                <Text size="lg" className="block truncate">
                  {heading}
                </Text>
              </h1>
              <Text size="xs" variant="muted" className="block truncate">
                {subtitle}
              </Text>
            </div>
            <div className="ml-auto flex items-center gap-2">
              {data?.server.pending.includes("createChannel") && (
                <Chip size="md" variant="soft" color="warning">
                  channels pending
                </Chip>
              )}
            </div>
          </header>
          <Separator />
          {notice && (
            <Alert status="danger" className="m-2">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Description>{notice}</Alert.Description>
              </Alert.Content>
            </Alert>
          )}
          {flash && (
            <Alert status="success" className="m-2">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Description>{flash}</Alert.Description>
              </Alert.Content>
            </Alert>
          )}
          {data && (
            <MessagePane
              key={viewKey ?? ""}
              items={items}
              follow={active}
              unread={viewKey ? (unread.get(viewKey) ?? 0) : 0}
              onBottom={(b) => setBottomKey(b ? viewKey : null)}
              onOpenImage={openImage}
              onOpenCard={cardEnv.open}
              humanId={data.server.humanId}
              nameOf={nameOf}
              emptyHint={view ? "No messages yet. Say hello." : "No group open."}
              footer={
                <Composer
                  placeholder={view ? `Message ${title}` : "Select a channel"}
                  disabled={!view}
                  onSend={send}
                />
              }
            />
          )}
        </main>
        {group && data && <Separator orientation="vertical" />}
        {group && data && (
          <MemberList
            members={members}
            humanId={data.server.humanId}
            channel={view?.kind === "channel" ? view.name : null}
            candidates={candidates}
            attaches={attaches}
            groupLabel={group.name || group.id}
            canAdd={(data.roster ?? []).some((r) => r.kind !== "human" && !group.members.some((m) => m.id === r.id))}
            onAddMember={() => setAddFor(group.id)}
            onChannelMember={channelMember}
            onAction={moderate}
            onDelete={remove}
            onOpen={cardEnv.open}
          />
        )}
      </div>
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
        onRename={(name) => renameGroup(renameTarget as GroupInfo, name)}
      />
      <ConfirmDialog
        open={!!deleteTarget}
        title={`Delete ${deleteTarget?.name || deleteTarget?.id || ""}`}
        body={`Remove group ${deleteTarget?.name || deleteTarget?.id}. Its members stay; its channels and history are pruned later.`}
        confirmLabel="Delete group"
        danger
        onConfirm={() => {
          const target = deleteTarget;
          setDeleteTarget(null);
          if (target) void deleteGroup(target).catch((e: Error) => setNotice(e.message));
        }}
        onClose={() => setDeleteTarget(null)}
      />
      <SpawnDialog
        open={!!spawnFor}
        groupLabel={spawnFor ? groupLabel(spawnFor) : ""}
        options={spawnOptions}
        onLoadOptions={loadSpawnOptions}
        onClose={() => setSpawnFor(null)}
        onSpawn={async (input) => (spawnFor ? spawnAgent(spawnFor, input) : { id: "", attach: "" })}
      />
      <AddMemberDialog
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
        onClose={() => setAddFor(null)}
        onAdd={(id) => (addFor ? addMember(addFor, id) : Promise.resolve())}
      />
    </div>
    </CardContext.Provider>
  );
}
