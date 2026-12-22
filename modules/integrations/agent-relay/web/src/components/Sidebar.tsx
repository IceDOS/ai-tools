import { Fragment, useMemo, useRef, useState } from "react";
import { Button, Chip, Description, Disclosure, Dropdown, Label, ListBox, ListBoxItem, Separator, Typography } from "@heroui/react";
import { BellSlash, ChevronDown, ChevronRight, Ellipsis, Gear } from "@gravity-ui/icons";
import type { GroupInfo, Member, ThreadInfo } from "../api";
import {
  channelKey,
  formatRemaining,
  isMuted,
  memberStatus,
  threadKey,
  type MuteChoice,
  type MuteMap,
  type Prefs,
} from "../lib";
import type { View } from "../App";
import { Avatar } from "./Avatar";
import { Dot } from "./Pin";

export interface MenuItemDef {
  id: string;
  label: string;
  description?: string;
  danger?: boolean;
  disabled?: boolean;
  separatorBefore?: boolean;
  onSelect?: () => void;
  children?: MenuItemDef[];
}

function menuItemsById(items: MenuItemDef[], map = new Map<string, MenuItemDef>()): Map<string, MenuItemDef> {
  for (const item of items) {
    map.set(item.id, item);
    if (item.children) menuItemsById(item.children, map);
  }
  return map;
}

function MenuItems({ items, onAction }: { items: MenuItemDef[]; onAction: (key: string) => void }) {
  return (
    <>
      {items.map((item) => {
        const content = (
          <>
            <Label>{item.label}</Label>
            {item.description && <Description>{item.description}</Description>}
          </>
        );
        const className = "min-h-11 desk:min-h-8";
        return (
          <Fragment key={item.id}>
            {item.separatorBefore && <Separator className="my-1" />}
            {item.children?.length ? (
              <Dropdown.SubmenuTrigger>
                <Dropdown.Item
                  id={item.id}
                  textValue={item.label}
                  aria-label={item.label}
                  variant={item.danger ? "danger" : "default"}
                  isDisabled={item.disabled}
                  className={className}
                >
                  {content}
                  <Dropdown.SubmenuIndicator />
                </Dropdown.Item>
                <Dropdown.Popover className="max-h-[min(80dvh,480px)] min-w-56 max-w-[min(280px,90vw)] overflow-y-auto p-1">
                  <Dropdown.Menu
                    aria-label={item.label}
                    disabledKeys={item.children.filter((child) => child.disabled).map((child) => child.id)}
                    onAction={(key) => onAction(String(key))}
                  >
                    <MenuItems items={item.children} onAction={onAction} />
                  </Dropdown.Menu>
                </Dropdown.Popover>
              </Dropdown.SubmenuTrigger>
            ) : (
              <Dropdown.Item
                id={item.id}
                textValue={item.label}
                aria-label={item.label}
                variant={item.danger ? "danger" : "default"}
                isDisabled={item.disabled}
                className={className}
              >
                {content}
              </Dropdown.Item>
            )}
          </Fragment>
        );
      })}
    </>
  );
}

function dialogOf(trigger?: Element | null): Element | null {
  return trigger?.closest('[role="dialog"],[role="alertdialog"]') ?? null;
}

// A controlled HeroUI Dropdown anchored to a 1x1 fixed trigger at the pointer or row.
export function ActionMenu({
  x,
  y,
  items,
  label,
  onClose,
  portal,
}: {
  x: number;
  y: number;
  items: MenuItemDef[];
  label: string;
  onClose: () => void;
  portal?: Element | null;
}) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const actions = useMemo(() => menuItemsById(items), [items]);
  const onAction = (key: string) => actions.get(key)?.onSelect?.();
  return (
    <Dropdown isOpen onOpenChange={(open) => !open && onClose()}>
      <Dropdown.Trigger
        ref={anchorRef}
        excludeFromTabOrder
        aria-hidden="true"
        aria-label={label}
        className="pointer-events-none fixed m-0 size-px min-h-0 min-w-0 overflow-hidden border-0 p-0 opacity-0"
        style={{ left: x, top: y }}
      />
      <Dropdown.Popover
        triggerRef={anchorRef}
        placement="bottom start"
        offset={2}
        crossOffset={0}
        containerPadding={8}
        shouldFlip
        UNSTABLE_portalContainer={portal ?? document.body}
        className="max-h-[min(80dvh,480px)] min-w-56 max-w-[min(280px,90vw)] overflow-y-auto rounded-lg border border-separator bg-overlay p-1 text-overlay-foreground shadow-xl"
        onContextMenu={(e) => e.preventDefault()}
      >
        <Dropdown.Menu
          aria-label={label}
          disabledKeys={items.filter((item) => item.disabled).map((item) => item.id)}
          onAction={(key) => onAction(String(key))}
        >
          <MenuItems items={items} onAction={onAction} />
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}

export interface SidebarProps {
  group: GroupInfo;
  view: View;
  unread: Map<string, number>;
  mutedViews: MuteMap;
  now: number;
  muteChoices: MuteChoice[];
  viewNotify: Prefs["viewNotify"];
  onSelect: (v: View) => void;
  onNewChannel: (gid: string) => void;
  onAdd: (gid: string) => void;
  onRenameGroup: (g: GroupInfo) => void;
  onDeleteGroup: (g: GroupInfo) => void;
  onMuteView: (key: string, until: number | null) => void;
  onUnmuteView: (key: string) => void;
  onMarkRead: (key: string) => void;
  onViewNotify: (key: string, v: "all" | "direct" | "none" | null) => void;
  onDeleteChannel: (gid: string, name: string) => void;
  connected: boolean;
  port: number;
  onOpenSettings: () => void;
}

const COLLAPSED_KEY = "agent-relay.web.collapsed.v1";

function readCollapsed(): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]");
    if (Array.isArray(raw)) return new Set(raw.filter((x): x is string => typeof x === "string"));
  } catch {}
  return new Set();
}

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

function label(group: GroupInfo, id: string): string | null {
  return group.members.find((m) => m.id === id)?.name || group.gone.find((g) => g.id === id)?.name || null;
}

const NOTIFY_LABELS: Record<"all" | "direct" | "none", string> = {
  all: "All messages",
  direct: "Only to me",
  none: "Nothing",
};

export default function Sidebar({
  group,
  view,
  unread,
  mutedViews,
  now,
  muteChoices,
  viewNotify,
  onSelect,
  onNewChannel,
  onAdd,
  onRenameGroup,
  onDeleteGroup,
  onMuteView,
  onUnmuteView,
  onMarkRead,
  onViewNotify,
  onDeleteChannel,
  connected,
  port,
  onOpenSettings,
}: SidebarProps) {
  const [collapsed, setCollapsed] = useState<Set<string>>(readCollapsed);
  const [groupMenu, setGroupMenu] = useState<{ x: number; y: number; portal: Element | null } | null>(null);
  const [ctx, setCtx] = useState<{ x: number; y: number; key: string; view: View; portal: Element | null } | null>(null);
  const groupBtn = useRef<HTMLButtonElement>(null);
  const longPress = useRef<{ timer: number; x: number; y: number; fired: boolean } | null>(null);

  const toggleCollapsed = (id: string, open: boolean) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (open) next.delete(id);
      else next.add(id);
      try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
      } catch {}
      return next;
    });
  };

  const channelsPending = false;
  const live = group.members.filter((m) => m.kind !== "human" && m.alive);
  const mine = group.threads.filter((t) => t.human);
  const theirs = group.threads.filter((t) => !t.human);
  const fresh = live.filter((m) => !mine.some((t) => t.participants.includes(m.id)));
  const channels = group.channels.some((c) => c.name === "all")
    ? group.channels
    : [{ name: "all", group: group.id, members: group.members.map((m) => m.id), banned: [] }, ...group.channels];

  const views = useMemo(() => {
    const map = new Map<string, View>();
    for (const c of channels) map.set(channelKey(group.id, c.name), { gid: group.id, kind: "channel", name: c.name });
    for (const t of [...mine, ...theirs]) map.set(threadKey(group.id, t.participants), { gid: group.id, kind: "dm", ids: t.participants });
    for (const m of fresh) map.set(threadKey(group.id, [m.id]), { gid: group.id, kind: "dm", ids: [m.id] });
    return map;
  }, [group, channels, mine, theirs, fresh]);

  const current = (v: View) =>
    v.kind === "channel"
      ? view.kind === "channel" && view.name === v.name
      : view.kind === "dm" && view.ids.join("-") === [...v.ids].sort().join("-");
  const keys = (v: View) => (v.kind === "channel" ? channelKey(group.id, v.name) : threadKey(group.id, v.ids));
  const selected = [...views.values()].filter(current).map(keys);

  const openCtx = (key: string, v: View, x: number, y: number, trigger?: Element | null) => setCtx({ x, y, key, view: v, portal: dialogOf(trigger) });

  const rowMenuItems = (key: string, v: View): MenuItemDef[] => {
    const items: MenuItemDef[] = [{ id: "read", label: "Mark as read", onSelect: () => onMarkRead(key) }];
    const muted = isMuted(mutedViews, key, now);
    const muteUntil = mutedViews[key];
    const muteChildren: MenuItemDef[] = muteChoices.map((choice) => ({
      id: `mute-${choice.token}`,
      label: choice.label,
      description: muted && muteUntil === choice.until ? "current" : undefined,
      onSelect: () => onMuteView(key, choice.until),
    }));
    if (muted) {
      const remaining = muteUntil === null ? null : formatRemaining(muteUntil, now);
      muteChildren.push({
        id: "unmute",
        label: remaining ? `Unmute (${remaining})` : "Unmute",
        separatorBefore: true,
        onSelect: () => onUnmuteView(key),
      });
    }
    items.push({
      id: "mute",
      label: v.kind === "channel" ? "Mute channel" : "Mute conversation",
      children: muteChildren,
    });
    const override = viewNotify[key];
    const currentValue = override ? NOTIFY_LABELS[override] : "Default";
    items.push({
      id: "notify",
      label: "Notification settings",
      description: currentValue,
      children: [
        { id: "notify-default", label: "Default", onSelect: () => onViewNotify(key, null) },
        { id: "notify-all", label: "All messages", onSelect: () => onViewNotify(key, "all") },
        { id: "notify-direct", label: "Only to me", onSelect: () => onViewNotify(key, "direct") },
        { id: "notify-none", label: "Nothing", onSelect: () => onViewNotify(key, "none") },
      ],
    });
    if (v.kind === "channel" && v.name !== "all") {
      items.push({
        id: "delete",
        label: "Delete channel",
        danger: true,
        separatorBefore: true,
        onSelect: () => onDeleteChannel(v.gid, v.name),
      });
    }
    return items;
  };

  const rowAnchor = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + Math.min(24, r.width / 2), y: r.top + r.height / 2 };
  };

  const rowHandlers = (key: string, v: View) => {
    const startLong = (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const row = e.currentTarget;
      longPress.current = {
        timer: window.setTimeout(() => {
          if (longPress.current) longPress.current.fired = true;
          const a = rowAnchor(row);
          openCtx(key, v, a.x, a.y, row);
        }, 500),
        x: e.clientX,
        y: e.clientY,
        fired: false,
      };
    };
    const moveLong = (e: React.PointerEvent<HTMLDivElement>) => {
      const lp = longPress.current;
      if (lp && Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > 8) {
        window.clearTimeout(lp.timer);
        longPress.current = null;
      }
    };
    const cancelLong = () => {
      if (longPress.current) {
        window.clearTimeout(longPress.current.timer);
        longPress.current = null;
      }
    };
    return {
      onContextMenu: (e: React.MouseEvent<HTMLDivElement>) => {
        e.preventDefault();
        openCtx(key, v, e.clientX, e.clientY, e.currentTarget);
      },
      onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
          e.preventDefault();
          const a = rowAnchor(e.currentTarget);
          openCtx(key, v, a.x, a.y, e.currentTarget);
        }
      },
      onPointerDown: startLong,
      onPointerMove: moveLong,
      onPointerUp: cancelLong,
      onPointerCancel: cancelLong,
      onPointerLeave: cancelLong,
    };
  };

  const rowClass = (active: boolean, muted: boolean) =>
    `min-h-11 gap-1.5 rounded-md px-2 desk:min-h-8 ${active ? "bg-default" : ""} ${
      muted ? "text-[var(--muted)]" : ""
    }`;

  const BellOff = () => (
    <span aria-hidden title="Muted" className="shrink-0 text-[var(--muted)]">
      <BellSlash className="size-3.5" />
    </span>
  );

  const agentAvatar = (id: string) => {
    const member = group.members.find((m) => m.id === id);
    const gone = group.gone.find((g) => g.id === id);
    return (
      <Avatar
        id={id}
        name={label(group, id)}
        kind={member?.kind ?? gone?.kind}
        size="xs"
        status={member ? memberStatus(member) : "gone"}
      />
    );
  };

  const agentAvatars = (ids: string[]) => (
    <span className="flex shrink-0 items-center">
      {ids.slice(0, 2).map((id, i) => (
        <span key={id} className={i > 0 ? "-ml-2 rounded-full ring-2 ring-surface" : ""}>
          {agentAvatar(id)}
        </span>
      ))}
    </span>
  );

  const agentRow = (t: { participants: string[] }) => {
    const name = t.participants.map((id) => label(group, id) || id).join(", ");
    return (
      <span className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
        {agentAvatars(t.participants)}
        <Typography className="min-w-0 truncate leading-5" type="body-sm">
          {name}
        </Typography>
      </span>
    );
  };

  const threadRow = (t: ThreadInfo) => {
    const key = threadKey(group.id, t.participants);
    const entry: View = { gid: group.id, kind: "dm", ids: t.participants };
    const muted = isMuted(mutedViews, key, now);
    const handlers = rowHandlers(key, entry);
    const name = t.participants.map((id) => label(group, id) || id).join(", ");
    return (
      <ListBoxItem
        key={key}
        id={key}
        textValue={name}
        aria-label={name}
        className={rowClass(current(entry), muted)}
        {...handlers}
      >
        {agentRow(t)}
        {muted && <BellOff />}
        <Unread n={unread.get(key) ?? 0} />
      </ListBoxItem>
    );
  };

  const freshRow = (m: Member) => {
    const key = threadKey(group.id, [m.id]);
    const entry: View = { gid: group.id, kind: "dm", ids: [m.id] };
    const muted = isMuted(mutedViews, key, now);
    const handlers = rowHandlers(key, entry);
    const name = label(group, m.id) || m.id;
    return (
      <ListBoxItem
        key={m.id}
        id={key}
        textValue={name}
        aria-label={name}
        className={rowClass(current(entry), muted)}
        {...handlers}
      >
        {agentRow({ participants: [m.id] })}
        {muted && <BellOff />}
        <Unread n={unread.get(key) ?? 0} />
      </ListBoxItem>
    );
  };

  const channelRow = (c: { name: string }) => {
    const key = channelKey(group.id, c.name);
    const entry: View = { gid: group.id, kind: "channel", name: c.name };
    const muted = isMuted(mutedViews, key, now);
    const handlers = rowHandlers(key, entry);
    return (
      <ListBoxItem
        key={key}
        id={key}
        textValue={`${c.name}${muted ? " muted" : ""}`}
        aria-label={`#${c.name}`}
        className={rowClass(current(entry), muted)}
        {...handlers}
      >
        <Typography className="w-3 text-center leading-4" aria-hidden type="body-xs" color="muted">
          #
        </Typography>
        <Typography className="min-w-0 flex-1 truncate leading-5" type="body-sm">
          {c.name}
        </Typography>
        {muted && <BellOff />}
        <Unread n={unread.get(key) ?? 0} />
      </ListBoxItem>
    );
  };


  const groupItems: MenuItemDef[] = [
    { id: "add", label: "Add agent", onSelect: () => onAdd(group.id) },
    { id: "channel", label: "New channel", disabled: channelsPending, onSelect: () => onNewChannel(group.id) },
    { id: "rename", label: "Rename group", onSelect: () => onRenameGroup(group) },
    { id: "delete", label: "Delete group", danger: true, separatorBefore: true, onSelect: () => onDeleteGroup(group) },
  ];

  const sectionButton = (id: string, labelText: string, count: number) => (
    <Disclosure isExpanded={!collapsed.has(id)} onExpandedChange={(open) => toggleCollapsed(id, open)}>
      <Disclosure.Trigger className="flex min-h-11 w-full items-center gap-1 rounded px-2 text-left text-xs font-medium uppercase tracking-wide text-muted desk:min-h-7">
        <span className="min-w-0 flex-1 truncate">
          {labelText} {count > 0 ? `· ${count}` : ""}
        </span>
        {collapsed.has(id) ? (
          <ChevronRight aria-hidden className="size-3.5 shrink-0" />
        ) : (
          <ChevronDown aria-hidden className="size-3.5 shrink-0" />
        )}
      </Disclosure.Trigger>
      <Disclosure.Content>
        <Disclosure.Body className="p-0">
          <ListBox
            aria-label={`${labelText} in ${group.name || group.id}`}
            selectionMode="single"
            selectionBehavior="replace"
            selectedKeys={selected}
            onSelectionChange={(keys) => {
              if (keys === "all") return;
              const key = [...keys][0];
              const next = key === undefined ? undefined : views.get(String(key));
              if (next) onSelect(next);
            }}
          >
            {labelText === "Channels" && channels.map(channelRow)}
            {labelText === "With you" && [...mine.map(threadRow), ...fresh.map(freshRow)]}
            {labelText === "Between agents" && theirs.map(threadRow)}
          </ListBox>
        </Disclosure.Body>
      </Disclosure.Content>
    </Disclosure>
  );

  return (
    <nav
      aria-label="Conversations"
      className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col bg-surface text-surface-foreground"
    >
      <div className="flex h-12 shrink-0 items-center gap-1 border-b border-separator px-2">
        <Typography className="min-w-0 flex-1 truncate px-1 text-sm font-semibold" title={group.id}>
          {group.name || group.id}
        </Typography>
        <Button
          ref={groupBtn}
          isIconOnly
          variant="ghost"
          aria-label="Group actions"
          className="size-11 min-h-11 min-w-11 desk:size-8 desk:min-h-8 desk:min-w-8"
          onPress={() => {
            const r = groupBtn.current?.getBoundingClientRect();
            setGroupMenu({ x: Math.max(8, (r?.right ?? 200) - 224), y: (r?.bottom ?? 48) + 4, portal: dialogOf(groupBtn.current) });
          }}
        >
          <Ellipsis aria-hidden className="size-4" />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-2">
        {sectionButton("channels", "Channels", channels.length)}
        {(mine.length > 0 || fresh.length > 0) && sectionButton("with-you", "With you", mine.length + fresh.length)}
        {theirs.length > 0 && sectionButton("between", "Between agents", theirs.length)}
      </div>
      <div className="border-t border-separator p-2">
        <button
          type="button"
          aria-label="Settings"
          onClick={onOpenSettings}
          className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left hover:bg-default desk:min-h-11"
        >
          <Dot tone={connected ? "live" : "gone"} size="sm" />
          <span className="min-w-0 flex-1 truncate text-xs text-muted">
            {connected ? "live" : "reconnecting"} · :{port}
          </span>
          <Gear aria-hidden className="size-4" />
        </button>
      </div>
      {groupMenu && (
        <ActionMenu
          key={`group:${groupMenu.x}:${groupMenu.y}`}
          x={groupMenu.x}
          y={groupMenu.y}
          label={`${group.name || group.id} actions`}
          portal={groupMenu.portal}
          items={groupItems.map((it) => ({
            ...it,
            onSelect: () => {
              groupBtn.current?.focus();
              it.onSelect?.();
            },
          }))}
          onClose={() => setGroupMenu(null)}
        />
      )}
      {ctx && (
        <ActionMenu
          key={`ctx:${ctx.key}:${ctx.x}:${ctx.y}`}
          x={ctx.x}
          y={ctx.y}
          label={`${ctx.view.kind === "channel" ? `#${ctx.view.name}` : "conversation"} actions`}
          portal={ctx.portal}
          items={rowMenuItems(ctx.key, ctx.view)}
          onClose={() => setCtx(null)}
        />
      )}
    </nav>
  );
}
