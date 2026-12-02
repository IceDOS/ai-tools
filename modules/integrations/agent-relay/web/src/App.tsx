import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Chip } from "@heroui/react";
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
import { AddMemberDialog, ConfirmDialog, NewChannelDialog, NewGroupDialog, RenameGroupDialog, SpawnDialog } from "./components/dialogs";
import { dmQuery, threadKey } from "./lib";
import { useTheme } from "./theme";

export type View =
  | { gid: string; kind: "channel"; name: string }
  | { gid: string; kind: "dm"; ids: string[] };

const SEEN_KEY = "agent-relay.web.seen";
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

function readSeen(): Record<string, string> {
  try {
    const raw = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}");
    return raw && typeof raw === "object" ? (raw as Record<string, string>) : {};
  } catch {
    return {};
  }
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
    cwd: null,
    paused: false,
    alive: false,
    started: null,
    reason: "gone",
    banned: false,
  };
}

export default function App() {
  const { theme, toggle } = useTheme();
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
  const [seen, setSeen] = useState<Record<string, string>>(readSeen);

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
      const first = data.groups.find((g) => g.members.some((m) => m.alive && m.kind !== "human")) ?? data.groups[0];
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

  // A dot means "changed since you last looked"; the stamp is client-side only.
  useEffect(() => {
    if (!view || view.kind !== "dm") return;
    const key = threadKey(view.gid, view.ids);
    setSeen((prev) => {
      const next = { ...prev, [key]: new Date().toISOString() };
      try {
        localStorage.setItem(SEEN_KEY, JSON.stringify(next));
      } catch {}
      return next;
    });
  }, [view, rev]);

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

  // A thread you have never opened is not "unread"; only a newer line than your last visit is.
  const unread = useMemo(() => {
    const out = new Set<string>();
    for (const g of data?.groups ?? []) {
      for (const t of g.threads) {
        const at = seen[threadKey(g.id, t.participants)];
        if (at && t.last && t.last > at) out.add(threadKey(g.id, t.participants));
      }
    }
    return out;
  }, [data, seen]);

  const items = useMemo(() => {
    const merged = [...history, ...sent.filter((s) => !history.some((h) => h.id === s.id))];
    return merged.sort((a, b) => (a.ts ?? "").localeCompare(b.ts ?? ""));
  }, [history, sent]);

  const send = useCallback(
    async (text: string) => {
      if (!view || !data) return;
      const to = view.kind === "channel" ? (view.name === "all" ? "all" : `#${view.name}`) : view.ids.join(",");
      setNotice(null);
      try {
        const res = await post<SendResponse>("/api/send", { group: view.gid, to, text });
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
          },
        ]);
        if (!res.msgs.length && !res.deduped) {
          setNotice(`${to} reached nobody — no live member is in it yet`);
        } else if (res.withheld?.length) {
          setNotice(`withheld for ${res.withheld.map((w) => w.to).join(", ")}: ${res.withheld[0].reason}`);
        }
        bump();
      } catch (e) {
        setNotice((e as Error).message);
      }
    },
    [data, view],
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

  const name = (id: string) => agentMember(id, group).name || id;
  const title = !view
    ? "agent-relay"
    : view.kind === "channel"
      ? `#${view.name}`
      : view.ids.length === 1
        ? `you ↔ ${name(view.ids[0])}`
        : view.ids.map(name).join(" ↔ ");
  const subtitle = group
    ? view?.kind === "dm"
      ? `direct message · ${view.ids.map((id) => `${name(id)} ${agentMember(id, group).alive ? "live" : "gone"}`).join(" · ")}`
      : `${group.id} · ${members.filter((m) => m.alive).length} live`
    : "";

  return (
    <div className="flex h-full flex-col">
      {error && <div className="bg-danger px-4 py-1.5 text-xs text-danger-foreground">{error}</div>}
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
          />
        ) : (
          <aside className="w-72 shrink-0 border-r border-separator bg-surface" />
        )}
        <main className="flex min-w-0 flex-1 flex-col">
          <header className="flex items-center gap-3 border-b border-separator px-4 py-3">
            <div className="min-w-0">
              <h1 className="truncate text-base font-semibold">{title}</h1>
              <p className="truncate text-[11px] text-muted">{subtitle}</p>
            </div>
            <div className="ml-auto flex items-center gap-2">
              <span className={`size-2 rounded-full ${connected ? "bg-success" : "bg-muted"}`} title={connected ? "live" : "reconnecting"} />
              {data?.server.pending.includes("createChannel") && (
                <Chip size="sm" variant="soft" color="warning">
                  channels pending
                </Chip>
              )}
              <Button size="sm" variant="tertiary" onPress={toggle}>
                {theme === "dark" ? "Light" : "Dark"}
              </Button>
            </div>
          </header>
          {notice && (
            <div className="border-b border-separator bg-danger/10 px-4 py-1.5 text-xs text-danger">
              {notice}
            </div>
          )}
          {flash && (
            <div className="border-b border-separator bg-success/10 px-4 py-1.5 text-xs text-success">
              {flash}
            </div>
          )}
          {data && (
            <MessagePane
              items={items}
              humanId={data.server.humanId}
              emptyHint="No messages yet. Say hello."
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
          />
        )}
      </div>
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
  );
}
