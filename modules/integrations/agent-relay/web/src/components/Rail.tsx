import { Button, Tooltip } from "@heroui/react";
import { Gear, Plus } from "@gravity-ui/icons";
import type { GroupsResponse } from "../api";
import { channelKey, isListed, liveCount, threadKey } from "../lib";
import type { View } from "../App";

export interface RailProps {
  data: GroupsResponse;
  view: View | null;
  unread: Map<string, number>;
  onSelectGroup: (gid: string) => void;
  onNewGroup: () => void;
  onSettings: () => void;
}

function groupUnread(g: GroupsResponse["groups"][number], unread: Map<string, number>): number {
  let total = 0;
  for (const c of g.channels) total += unread.get(channelKey(g.id, c.name)) ?? 0;
  for (const t of g.threads) total += unread.get(threadKey(g.id, t.participants)) ?? 0;
  return total;
}

function initials(g: GroupsResponse["groups"][number]): string {
  return (g.name || g.id).trim().slice(0, 2).toUpperCase();
}

export default function Rail({ data, view, unread, onSelectGroup, onNewGroup, onSettings }: RailProps) {
  const groups = data.groups
    .filter((g) => isListed(g, view?.gid))
    .sort((a, b) => liveCount(b) - liveCount(a) || (a.name ?? a.id).localeCompare(b.name ?? b.id));

  return (
    <nav
      aria-label="Groups"
      className="flex h-full min-h-0 w-[72px] shrink-0 flex-col items-center gap-2 overflow-y-auto border-r border-separator bg-surface px-2 py-2"
    >
      <div className="flex flex-1 flex-col items-center gap-2">
        {groups.map((g) => {
          const active = view?.gid === g.id;
          const n = groupUnread(g, unread);
          const label = g.name || g.id;
          return (
            <div key={g.id} className="relative flex justify-center">
              {active && <span aria-hidden className="absolute -left-2 top-1/2 h-8 w-1 -translate-y-1/2 rounded-r-full bg-foreground" />}
              <Tooltip delay={300}>
                <span id={`rail-label-${g.id}`} className="sr-only">{label}</span>
                <Button
                  isIconOnly
                  variant="ghost"
                  aria-labelledby={`rail-label-${g.id}`}
                  onPress={() => onSelectGroup(g.id)}
                  className={`relative size-12 min-h-12 min-w-12 rounded-2xl text-sm font-semibold ${
                    active ? "bg-accent text-accent-foreground" : "bg-default text-default-foreground"
                  }`}
                >
                  <span className="text-sm font-semibold leading-none" aria-hidden>
                    {initials(g)}
                  </span>
                  {n > 0 && (
                    <span
                      aria-hidden
                      className="absolute -right-0.5 -top-0.5 size-3 rounded-full border-2 border-surface bg-danger"
                    />
                  )}
                </Button>
                <Tooltip.Content placement="right">{label}</Tooltip.Content>
              </Tooltip>
            </div>
          );
        })}
      </div>
      <div className="flex flex-col items-center gap-2">
        <Button
          isIconOnly
          variant="ghost"
          aria-label="New group"
          onPress={onNewGroup}
          className="size-11 min-h-11 min-w-11 rounded-2xl text-lg"
        >
          <Plus aria-hidden className="size-5" />
        </Button>
        <Button
          isIconOnly
          variant="ghost"
          aria-label="Settings"
          onPress={onSettings}
          className="size-11 min-h-11 min-w-11 rounded-2xl text-lg"
        >
          <Gear aria-hidden className="size-5" />
        </Button>
      </div>
    </nav>
  );
}
