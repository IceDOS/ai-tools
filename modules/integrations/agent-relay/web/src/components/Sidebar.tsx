import { Fragment } from "react";
import { Button, Card, Chip, EmptyState, Header, ListBox, ListBoxItem, ListBoxSection, Separator, Surface, Text } from "@heroui/react";
import type { GroupInfo, GroupsResponse, Member, ThreadInfo } from "../api";
import { channelKey, isListed, liveCount, threadKey } from "../lib";
import type { View } from "../App";
import { Dot, Menu, Pin } from "./Pin";

// Unread is a count chip; nothing shows at zero.
function Unread({ n }: { n: number }) {
  if (n <= 0) return null;
  return (
    <Chip
      size="sm"
      variant="primary"
      color="accent"
      aria-label={`${n} unread`}
      className="h-5 min-w-5 shrink-0 justify-center rounded-full p-0"
    >
      {n}
    </Chip>
  );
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
    <span
      className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden"
      title={ids.map((id) => label(group, id) || id).join(" ↔ ")}
    >
      {ids.slice(0, ids.length > 3 ? 2 : 3).map((id, i) => (
        <Fragment key={id}>
          {i > 0 && (
            <Text size="xs" variant="muted" aria-hidden className="shrink-0">
              ↔
            </Text>
          )}
          {group.members.find((m) => m.id === id)?.kind === "human" ? (
            <span className="flex shrink-0">
              <Pin id={id} name={label(group, id)} />
            </span>
          ) : (
            <Pin id={id} name={label(group, id)} />
          )}
        </Fragment>
      ))}
      {ids.length > 3 && (
        <Text size="xs" variant="muted" className="shrink-0">
          +{ids.length - 2}
        </Text>
      )}
    </span>
  );
}

// One navigable row: the list box owns selection, so the only per-row state is the selected tint.
const row = (active: boolean, dim = false) =>
  `min-h-0 gap-1.5 ${active ? "bg-default" : ""} ${dim && !active ? "opacity-45" : ""}`;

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
  const groups = data.groups
    .filter((g) => isListed(g, view?.gid))
    .sort((a, b) => liveCount(b) - liveCount(a) || (a.name ?? a.id).localeCompare(b.name ?? b.id));
  const dmActive = (gid: string, ids: string[]) =>
    view?.gid === gid && view.kind === "dm" && view.ids.join("-") === [...ids].sort().join("-");

  return (
    <Surface className="flex h-full w-64 shrink-0 flex-col">
      <div className="flex items-center gap-2 px-4 py-3">
        <Dot tone="accent" size="md" />
        <Text size="lg">agent-relay</Text>
        <Button size="sm" variant="ghost" className="ml-auto" onPress={onNewGroup}>
          + Group
        </Button>
      </div>
      <div className="flex-1 space-y-2 overflow-y-auto px-2 pb-3">
        {groups.length === 0 && (
          <EmptyState className="px-2">No groups yet. Create one with + Group, or link two agents to start one.</EmptyState>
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

          // What a selected key means, filled while rendering and read by the selection handler.
          const views = new Map<string, View>();
          const select = (keys: "all" | Set<React.Key>) => {
            if (keys === "all") return;
            const key = [...keys][0];
            const next = key === undefined ? undefined : views.get(String(key));
            if (next) onSelect(next);
          };
          const current = (v: View) =>
            v.kind === "channel"
              ? view?.gid === group.id && view.kind === "channel" && view.name === v.name
              : dmActive(group.id, v.ids);
          const selected = [
            ...channels.map((c) => ({ gid: group.id, kind: "channel", name: c.name }) as View),
            ...mine.map((t) => ({ gid: group.id, kind: "dm", ids: t.participants }) as View),
            ...fresh.map((m) => ({ gid: group.id, kind: "dm", ids: [m.id] }) as View),
            ...theirs.map((t) => ({ gid: group.id, kind: "dm", ids: t.participants }) as View),
          ]
            .filter(current)
            .map((v) => (v.kind === "channel" ? channelKey(group.id, v.name) : threadKey(group.id, v.ids)));
          const thread = (t: ThreadInfo) => {
            const key = threadKey(group.id, t.participants);
            const entry: View = { gid: group.id, kind: "dm", ids: t.participants };
            views.set(key, entry);
            const s = state(group, t.participants);
            return (
              <ListBoxItem
                key={key}
                id={key}
                textValue={t.participants.map((id) => label(group, id) || id).join(" ↔ ")}
                className={row(current(entry), !s.alive)}
              >
                <Pins group={group} ids={t.participants} />
                <Unread n={unread.get(key) ?? 0} />
                <Dot tone={!s.alive ? "gone" : s.paused ? "paused" : "live"} />
              </ListBoxItem>
            );
          };

          return (
            <Card key={group.id} variant="secondary" className="gap-0 p-1">
              <div className="flex items-center gap-1 px-2 py-1">
                <Card.Title className="min-w-0 flex-1 truncate" title={group.id}>
                  {group.name || group.id}
                </Card.Title>
                <Text size="xs" variant="muted">
                  {live.length ? `${live.length} live` : "empty"}
                </Text>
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
              </div>
              <ListBox
                aria-label={`${group.name || group.id} conversations`}
                selectionMode="single"
                selectionBehavior="replace"
                selectedKeys={selected}
                onSelectionChange={select}
              >
                <ListBoxSection key="channels">
                  {channels.map((channel) => {
                    const key = channelKey(group.id, channel.name);
                    const entry: View = { gid: group.id, kind: "channel", name: channel.name };
                    views.set(key, entry);
                    return (
                      <ListBoxItem
                        key={key}
                        id={key}
                        textValue={`#${channel.name}`}
                        aria-label={`#${channel.name}`}
                        className={row(current(entry))}
                      >
                        <Text size="xs" variant="muted" className="w-3 text-center" aria-hidden>
                          #
                        </Text>
                        <Text size="sm" className="flex-1 truncate">
                          {channel.name}
                        </Text>
                        <Unread n={unread.get(key) ?? 0} />
                      </ListBoxItem>
                    );
                  })}
                </ListBoxSection>
                {(mine.length > 0 || fresh.length > 0) && (
                  <ListBoxSection key="with-you">
                    <Header>With you</Header>
                    {mine.map(thread)}
                    {fresh.map((m) => {
                      const key = threadKey(group.id, [m.id]);
                      const entry: View = { gid: group.id, kind: "dm", ids: [m.id] };
                      views.set(key, entry);
                      return (
                        <ListBoxItem key={m.id} id={key} textValue={label(group, m.id) || m.id} className={row(current(entry))}>
                          <Pins group={group} ids={[m.id]} />
                          <Dot tone="live" />
                        </ListBoxItem>
                      );
                    })}
                  </ListBoxSection>
                )}
                {theirs.length > 0 && (
                  <ListBoxSection key="between">
                    <Header>Between agents</Header>
                    {theirs.map(thread)}
                  </ListBoxSection>
                )}
              </ListBox>
            </Card>
          );
        })}
      </div>
      <Separator />
      <footer className="flex items-center gap-2 px-4 py-2">{footer}</footer>
    </Surface>
  );
}
