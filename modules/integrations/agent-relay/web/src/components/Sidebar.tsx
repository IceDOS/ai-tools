import { Button } from "@heroui/react";
import type { GroupInfo, GroupsResponse, Member, ThreadInfo } from "../api";
import { channelKey, threadKey } from "../lib";
import type { View } from "../App";
import { Menu, Pin } from "./Pin";

function Row({
  active,
  onClick,
  dim,
  children,
  title,
}: {
  active: boolean;
  onClick: () => void;
  dim?: boolean;
  children: React.ReactNode;
  title?: string;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-sm transition-colors ${
        active ? "bg-default font-medium" : "hover:bg-default-hover"
      } ${dim && !active ? "opacity-45" : ""}`}
    >
      {children}
    </button>
  );
}

function Dot({ alive, paused }: { alive: boolean; paused: boolean }) {
  const color = !alive ? "bg-muted" : paused ? "bg-warning" : "bg-success";
  return <span className={`size-1.5 shrink-0 rounded-full ${color}`} aria-hidden />;
}

function Unread({ n }: { n: number }) {
  if (n <= 0) return null;
  return (
    <span className="min-w-4 rounded-full bg-accent px-1.5 text-center text-[10px] font-semibold leading-4 text-accent-foreground" aria-label={`${n} unread`}>
      {n}
    </span>
  );
}

function Heading({ children }: { children: React.ReactNode }) {
  return <div className="px-2 pt-3 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted">{children}</div>;
}

// Names come from the live sessions first, then the gone log; an unknown id stands for itself.
function label(group: GroupInfo, id: string): string | null {
  return group.members.find((m) => m.id === id)?.name || group.gone.find((g) => g.id === id)?.name || null;
}

function state(group: GroupInfo, ids: string[]): { alive: boolean; paused: boolean } {
  const found = ids.map((id) => group.members.find((m) => m.id === id)).filter((m): m is Member => !!m);
  return { alive: found.some((m) => m.alive), paused: found.some((m) => m.paused) };
}

function Pins({ group, ids }: { group: GroupInfo; ids: string[] }) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden" title={ids.map((id) => label(group, id) || id).join(" ↔ ")}>
      {ids.slice(0, ids.length > 3 ? 2 : 3).map((id, i) => (
        <span key={id} className="flex shrink-0 items-center gap-1">
          {i > 0 && <span className="text-[10px] text-muted">↔</span>}
          <Pin id={id} name={label(group, id)} />
        </span>
      ))}
      {ids.length > 3 && <span className="text-[11px] text-muted">+{ids.length - 2}</span>}
    </span>
  );
}

function ThreadRow({
  group,
  ids,
  active,
  unread,
  onClick,
}: {
  group: GroupInfo;
  ids: string[];
  active: boolean;
  unread: number;
  onClick: () => void;
}) {
  const { alive, paused } = state(group, ids);
  return (
    <Row active={active} onClick={onClick} dim={!alive} >
      <Pins group={group} ids={ids} />
      <Unread n={unread} />
      <Dot alive={alive} paused={paused} />
    </Row>
  );
}

export default function Sidebar({
  data,
  view,
  unread,
  onSelect,
  onNewChannel,
  onNewGroup,
  onSpawn,
  onRenameGroup,
  onDeleteGroup,
  footer,
}: {
  data: GroupsResponse;
  view: View | null;
  unread: Map<string, number>;
  onSelect: (v: View) => void;
  onNewChannel: (gid: string) => void;
  onNewGroup: () => void;
  onSpawn: (gid: string) => void;
  onRenameGroup: (group: GroupInfo) => void;
  onDeleteGroup: (group: GroupInfo) => void;
  footer: React.ReactNode;
}) {
  const channelsPending = data.server.pending.includes("createChannel");
  const liveCount = (g: GroupInfo) => g.members.filter((m) => m.alive && m.kind !== "human").length;
  // A group someone created stays listed even when it is empty: the user needs it to spawn into.
  const groups = data.groups
    .filter((g) => liveCount(g) > 0 || g.explicit || g.id === view?.gid)
    .sort((a, b) => liveCount(b) - liveCount(a) || (a.name ?? a.id).localeCompare(b.name ?? b.id));
  const dmActive = (gid: string, ids: string[]) =>
    view?.gid === gid && view.kind === "dm" && view.ids.join("-") === [...ids].sort().join("-");
  const thread = (group: GroupInfo, t: ThreadInfo) => (
    <ThreadRow
      key={threadKey(group.id, t.participants)}
      group={group}
      ids={t.participants}
      active={dmActive(group.id, t.participants)}
      unread={unread.get(threadKey(group.id, t.participants)) ?? 0}
      onClick={() => onSelect({ gid: group.id, kind: "dm", ids: t.participants })}
    />
  );
  return (
    <aside className="flex h-full w-64 shrink-0 flex-col border-r border-separator bg-surface">
      <div className="flex items-center gap-2 px-4 py-3">
        <span className="size-2.5 rounded-full bg-accent" aria-hidden />
        <span className="font-semibold tracking-tight">agent-relay</span>
        <Button size="sm" variant="ghost" className="ml-auto h-6 min-w-0 px-2 text-xs" onPress={onNewGroup}>
          + Group
        </Button>
      </div>
      <div className="flex-1 space-y-2 overflow-y-auto px-2 pb-3">
        {data.groups.length === 0 && (
          <p className="px-2 text-xs text-muted">No groups yet. Create one with + Group, or link two agents to start one.</p>
        )}
        {groups.map((group: GroupInfo) => {
          const live = group.members.filter((m) => m.kind !== "human" && m.alive);
          const mine = group.threads.filter((t) => t.human);
          const theirs = group.threads.filter((t) => !t.human);
          // Agents with no thread yet still need a way to start one.
          const fresh = live.filter((m) => !mine.some((t) => t.participants.includes(m.id)));
          const channels = group.channels.some((c) => c.name === "all")
            ? group.channels
            : // An explicit group can be empty, and core then has no #all yet: still show one.
              [{ name: "all", group: group.id, members: group.members.map((m) => m.id), banned: [] }, ...group.channels];
          return (
            <section key={group.id} className="rounded-lg border border-separator/60 p-1">
              <header className="flex items-center gap-1 px-2 py-1">
                <span className="min-w-0 flex-1 truncate text-sm font-semibold" title={group.id}>
                  {group.name || group.id}
                </span>
                <span className="text-[11px] text-muted">{live.length ? `${live.length} live` : "empty"}</span>
                <Menu
                  label={`${group.name || group.id} actions`}
                  items={[
                    { id: "spawn", label: "Spawn agent" },
                    { id: "channel", label: "New channel", disabled: channelsPending },
                    { id: "rename", label: "Rename" },
                    { id: "delete", label: "Delete group", danger: true },
                  ]}
                  onAction={(a) =>
                    a === "spawn"
                      ? onSpawn(group.id)
                      : a === "channel"
                        ? onNewChannel(group.id)
                        : a === "rename"
                          ? onRenameGroup(group)
                          : onDeleteGroup(group)
                  }
                />
              </header>
              {channels.map((channel) => (
                <Row
                  key={channel.name}
                  active={view?.gid === group.id && view.kind === "channel" && view.name === channel.name}
                  onClick={() => onSelect({ gid: group.id, kind: "channel", name: channel.name })}
                >
                  <span className="w-3 text-center text-muted">#</span>
                  <span className="flex-1 truncate">{channel.name}</span>
                  <Unread n={unread.get(channelKey(group.id, channel.name)) ?? 0} />
                </Row>
              ))}
              {(mine.length > 0 || fresh.length > 0) && <Heading>With you</Heading>}
              {mine.map((t) => thread(group, t))}
              {fresh.map((m) => (
                <ThreadRow
                  key={m.id}
                  group={group}
                  ids={[m.id]}
                  active={dmActive(group.id, [m.id])}
                  unread={0}
                  onClick={() => onSelect({ gid: group.id, kind: "dm", ids: [m.id] })}
                />
              ))}
              {theirs.length > 0 && <Heading>Between agents</Heading>}
              {theirs.map((t) => thread(group, t))}
            </section>
          );
        })}
      </div>
      <footer className="flex items-center gap-2 border-t border-separator px-4 py-2 text-xs text-muted">{footer}</footer>
    </aside>
  );
}
