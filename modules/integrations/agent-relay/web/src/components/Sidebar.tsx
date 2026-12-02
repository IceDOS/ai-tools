import { Avatar, Button } from "@heroui/react";
import type { GroupInfo, GroupsResponse, Member, ThreadInfo } from "../api";
import { kindColor, threadKey } from "../lib";
import type { View } from "../App";

function initials(m: { id: string; name?: string | null }): string {
  const text = m.name?.trim() || m.id;
  return text.slice(0, 2).toUpperCase();
}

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
      className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors ${
        active ? "bg-accent text-accent-foreground" : "hover:bg-default-hover"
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

// Names come from the live sessions first, then the gone log; an unknown id stands for itself.
function label(group: GroupInfo, id: string): string {
  const live = group.members.find((m) => m.id === id);
  if (live) return live.name || id;
  return group.gone.find((g) => g.id === id)?.name || id;
}

function state(group: GroupInfo, ids: string[]): { alive: boolean; paused: boolean } {
  const found = ids.map((id) => group.members.find((m) => m.id === id)).filter((m): m is Member => !!m);
  return { alive: found.some((m) => m.alive), paused: found.some((m) => m.paused) };
}

function AgentRow({
  member,
  active,
  onClick,
}: {
  member: Member;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <Row active={active} onClick={onClick} dim={!member.alive} title={member.cwd ?? undefined}>
      <Avatar size="sm" color={kindColor(member.kind)} className="size-5 shrink-0">
        <Avatar.Fallback>{initials(member)}</Avatar.Fallback>
      </Avatar>
      <span className="min-w-0 flex-1 truncate">{member.name || member.id}</span>
      <span className={`text-[10px] ${active ? "opacity-80" : "text-muted"}`}>{member.kind}</span>
      <Dot alive={member.alive} paused={member.paused} />
    </Row>
  );
}

// One dm file the group has, named by who is in it: "you <-> X" or "X <-> Y <-> Z".
function ThreadRow({
  group,
  thread,
  active,
  unread,
  onClick,
}: {
  group: GroupInfo;
  thread: ThreadInfo;
  active: boolean;
  unread: boolean;
  onClick: () => void;
}) {
  const names = thread.participants.map((id) => label(group, id));
  const text = (thread.human ? ["you", ...names] : names).join(" ↔ ");
  const { alive, paused } = state(group, thread.participants);
  return (
    <Row active={active} onClick={onClick} dim={!alive} title={`${thread.count} messages`}>
      <Avatar size="sm" className="size-5 shrink-0" color={thread.human ? "accent" : "default"}>
        <Avatar.Fallback>{(thread.human ? "you" : names[0] ?? "?").slice(0, 2).toUpperCase()}</Avatar.Fallback>
      </Avatar>
      <span className="min-w-0 flex-1 truncate">{text}</span>
      {unread && <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-label="unread" />}
      <span className={`text-[10px] ${active ? "opacity-80" : "text-muted"}`}>{thread.count}</span>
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
}: {
  data: GroupsResponse;
  view: View | null;
  unread: Set<string>;
  onSelect: (v: View) => void;
  onNewChannel: (gid: string) => void;
  onNewGroup: () => void;
  onSpawn: (gid: string) => void;
  onRenameGroup: (group: GroupInfo) => void;
  onDeleteGroup: (group: GroupInfo) => void;
}) {
  const channelsPending = data.server.pending.includes("createChannel");
  const liveCount = (g: GroupInfo) => g.members.filter((m) => m.alive && m.kind !== "human").length;
  // A group someone created stays listed even when it is empty: the user needs it to spawn into.
  const groups = data.groups
    .filter((g) => liveCount(g) > 0 || g.explicit || g.id === view?.gid)
    .sort((a, b) => liveCount(b) - liveCount(a) || (a.name ?? a.id).localeCompare(b.name ?? b.id));
  const dmActive = (gid: string, ids: string[]) =>
    view?.gid === gid && view.kind === "dm" && view.ids.join("-") === [...ids].sort().join("-");
  return (
    <aside className="flex h-full w-72 shrink-0 flex-col border-r border-separator bg-surface">
      <div className="flex items-center gap-2 border-b border-separator px-4 py-3">
        <span className="size-2.5 rounded-full bg-accent" aria-hidden />
        <span className="font-semibold tracking-tight">agent-relay</span>
        <Button
          size="sm"
          variant="tertiary"
          className="ml-auto h-6 min-w-0 px-2 text-[11px]"
          onPress={onNewGroup}
          aria-label="New group"
        >
          + group
        </Button>
        <span className="text-xs text-muted">:{data.server.port}</span>
      </div>
      <div className="flex-1 space-y-5 overflow-y-auto px-2 py-3">
        {data.groups.length === 0 && (
          <p className="px-2 text-xs text-muted">
            No groups yet. Create one with + group, or link two agents to start one.
          </p>
        )}
        {groups.map((group: GroupInfo) => {
          const live = group.members.filter((m) => m.kind !== "human" && m.alive);
          const threads = group.threads;
          // Agents with no thread yet still need a way to start one.
          const fresh = live.filter((m) => !threads.some((t) => t.human && t.participants.includes(m.id)));
          return (
            <section key={group.id} className="space-y-0.5">
              <header className="flex items-baseline gap-1 px-2 pb-0.5">
                <span className="min-w-0 flex-1 truncate text-[11px] font-medium uppercase tracking-wider text-muted">
                  {group.name || group.id}
                  <span className="normal-case"> · {live.length} live</span>
                  {live.length === 0 && group.explicit && <span className="normal-case"> · empty</span>}
                </span>
                {group.name && <span className="shrink-0 text-[10px] text-muted">{group.id}</span>}
              </header>
              <div className="flex flex-wrap gap-1 px-2 pb-1.5">
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-5 min-w-0 px-1.5 text-[10px] text-muted"
                  onPress={() => onSpawn(group.id)}
                  aria-label={`Spawn an agent into ${group.name || group.id}`}
                >
                  spawn
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-5 min-w-0 px-1.5 text-[10px] text-muted"
                  isDisabled={channelsPending}
                  onPress={() => onNewChannel(group.id)}
                  aria-label={`New channel in ${group.name || group.id}`}
                >
                  + channel
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-5 min-w-0 px-1.5 text-[10px] text-muted"
                  onPress={() => onRenameGroup(group)}
                  aria-label={`Rename ${group.name || group.id}`}
                >
                  rename
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-5 min-w-0 px-1.5 text-[10px] text-danger"
                  onPress={() => onDeleteGroup(group)}
                  aria-label={`Delete ${group.name || group.id}`}
                >
                  delete
                </Button>
              </div>
              {/* An explicit group can be empty, and core then has no #all yet: still show one. */}
              {(group.channels.some((c) => c.name === "all")
                ? group.channels
                : [{ name: "all", group: group.id, members: group.members.map((m) => m.id), banned: [] }, ...group.channels]
              ).map((channel) => (
                <Row
                  key={channel.name}
                  active={view?.gid === group.id && view.kind === "channel" && view.name === channel.name}
                  onClick={() => onSelect({ gid: group.id, kind: "channel", name: channel.name })}
                >
                  <span className="w-3 text-center text-muted">#</span>
                  <span className="flex-1 truncate">{channel.name}</span>
                  <span className="text-[10px] text-muted">{channel.members.length}</span>
                </Row>
              ))}
              {(threads.length > 0 || fresh.length > 0) && (
                <div className="px-2 pt-3 pb-1 text-[11px] font-medium uppercase tracking-wider text-muted">
                  Direct messages
                </div>
              )}
              {threads.map((thread) => (
                <ThreadRow
                  key={threadKey(group.id, thread.participants)}
                  group={group}
                  thread={thread}
                  active={dmActive(group.id, thread.participants)}
                  unread={unread.has(threadKey(group.id, thread.participants))}
                  onClick={() => onSelect({ gid: group.id, kind: "dm", ids: thread.participants })}
                />
              ))}
              {fresh.map((member) => (
                <AgentRow
                  key={member.id}
                  member={member}
                  active={dmActive(group.id, [member.id])}
                  onClick={() => onSelect({ gid: group.id, kind: "dm", ids: [member.id] })}
                />
              ))}
            </section>
          );
        })}
      </div>
    </aside>
  );
}
