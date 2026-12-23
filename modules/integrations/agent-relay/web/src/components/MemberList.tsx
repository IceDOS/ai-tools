import { useContext, useRef, useState } from "react";
import { Button, ListBox, ListBoxItem, Tooltip, Typography } from "@heroui/react";
import { BellSlash, ChevronDown, ChevronRight, Ellipsis, PersonPlus } from "@gravity-ui/icons";
import type { Member } from "../api";
import {
  baseName,
  CardContext,
  formatRemaining,
  isMuted,
  memberStatus,
  type MuteChoice,
  type MuteMap,
} from "../lib";
import { Pin } from "./Pin";
import { CopyField } from "./dialogs";
import { ActionMenu, type MenuItemDef } from "./Sidebar";

export interface MemberListProps {
  members: Member[];
  humanId: string;
  channel: string | null;
  candidates: Member[];
  attaches: Record<string, string>;
  groupLabel: string;
  mutedAgents: MuteMap;
  now: number;
  muteChoices: MuteChoice[];
  onAddMember: () => void;
  onChannelMember: (m: Member, a: "add" | "remove") => void;
  onAction: (m: Member, a: "pause" | "resume" | "kick" | "ban" | "unban") => void;
  onDelete: (m: Member) => void;
  onOpen: (id: string, opener: string) => void;
  onMuteAgent: (id: string, until: number | null) => void;
  onUnmuteAgent: (id: string) => void;
}

const STATUS_TONE = {
  working: "working",
  idle: "idle",
  paused: "paused",
  gone: "gone",
  unknown: "unknown",
} as const;

export default function MemberList({
  members,
  humanId,
  channel,
  candidates,
  attaches,
  groupLabel,
  mutedAgents,
  now,
  muteChoices,
  onAddMember,
  onChannelMember,
  onAction,
  onDelete,
  onOpen,
  onMuteAgent,
  onUnmuteAgent,
}: MemberListProps) {
  const card = useContext(CardContext);
  const [candidatesOpen, setCandidatesOpen] = useState(false);
  const [ctx, setCtx] = useState<{ x: number; y: number; member: Member; portal: Element | null } | null>(null);
  const longPress = useRef<{ timer: number; x: number; y: number } | null>(null);
  const suppressClick = useRef(false);
  const actionsRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  const openMenu = (member: Member, x: number, y: number, trigger?: Element | null) => {
    const portal = trigger?.closest('[role="dialog"],[role="alertdialog"]') ?? null;
    setCtx({ x, y, member, portal });
  };

  const memberItems = (member: Member): MenuItemDef[] => {
    const self = member.id === humanId;
    const items: MenuItemDef[] = [{ id: "open", label: "Open card", onSelect: () => onOpen(member.id, `member:${member.id}`) }];
    const muted = isMuted(mutedAgents, member.id, now);
    const kids: MenuItemDef[] = muteChoices.map((c) => ({
      id: `mute-${c.token}`,
      label: c.token === "forever" ? "Until I unmute" : c.label,
      onSelect: () => onMuteAgent(member.id, c.until),
    }));
    if (muted) kids.push({ id: "unmute", label: "Unmute", onSelect: () => onUnmuteAgent(member.id) });
    items.push({
      id: "mute",
      label: "Mute notifications",
      description: muted ? formatRemaining(mutedAgents[member.id] ?? null, now) : undefined,
      children: kids,
    });
    if (!self && member.alive) {
      items.push(
        {
          id: "pause",
          label: member.paused ? "Resume" : "Pause",
          separatorBefore: true,
          onSelect: () => onAction(member, member.paused ? "resume" : "pause"),
        },
        {
          id: "kick",
          label: "Kick",
          onSelect: () => onAction(member, "kick"),
        },
      );
      items.push(
        member.banned
          ? { id: "unban", label: "Unban", onSelect: () => onAction(member, "unban") }
          : { id: "ban", label: "Ban", onSelect: () => onAction(member, "ban") },
      );
    } else if (!self && member.banned) {
      items.push({ id: "unban", label: "Unban", separatorBefore: true, onSelect: () => onAction(member, "unban") });
    }
    if (!self) {
      items.push({ id: "delete", label: "Delete", danger: true, separatorBefore: true, onSelect: () => onDelete(member) });
    }
    return items;
  };

  const rowAnchor = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + Math.min(24, r.width / 2), y: r.top + r.height / 2 };
  };

  const rowHandlers = (member: Member) => {
    const startLong = (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      suppressClick.current = false;
      const row = e.currentTarget;
      longPress.current = {
        timer: window.setTimeout(() => {
          suppressClick.current = true;
          const a = rowAnchor(row);
          openMenu(member, a.x, a.y, row);
        }, 500),
        x: e.clientX,
        y: e.clientY,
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
      onClickCapture: (e: React.MouseEvent<HTMLDivElement>) => {
        if (suppressClick.current) {
          e.preventDefault();
          e.stopPropagation();
          suppressClick.current = false;
        }
      },
      onContextMenu: (e: React.MouseEvent<HTMLDivElement>) => {
        e.preventDefault();
        openMenu(member, e.clientX, e.clientY, e.currentTarget);
      },
      onPointerDownCapture: startLong,
      onPointerMoveCapture: moveLong,
      onPointerUpCapture: cancelLong,
      onPointerCancelCapture: cancelLong,
      onPointerLeaveCapture: cancelLong,
    };
  };

  const groups = [
    { id: "working", label: "Working", list: members.filter((m) => ["working", "unknown"].includes(memberStatus(m))) },
    { id: "idle", label: "Idle", list: members.filter((m) => memberStatus(m) === "idle") },
    { id: "paused", label: "Paused", list: members.filter((m) => memberStatus(m) === "paused") },
    { id: "gone", label: "Gone", list: members.filter((m) => memberStatus(m) === "gone") },
  ].filter((g) => g.list.length > 0);

  const row = (member: Member) => {
    const self = member.id === humanId;
    const status = memberStatus(member);
    const muted = isMuted(mutedAgents, member.id, now);
    const fallback = `${member.name ? `${member.id} · ` : ""}${
      !member.alive ? member.reason || "gone" : member.paused ? "paused" : baseName(member.cwd)
    }`;
    const detail = muted ? `Muted · ${formatRemaining(mutedAgents[member.id] ?? null, now)}` : member.alive && member.about ? member.about : fallback;
    const name = member.name || member.id;
    return (
      <div
        key={member.id}
        className={`flex min-h-11 items-center gap-2 rounded-md px-2 py-1.5 desk:min-h-8 ${muted ? "text-[var(--muted)]" : ""}`}
        {...rowHandlers(member)}
      >
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1">
            <Pin
              id={member.id}
              name={member.name}
              kind={member.kind}
              human={self}
              variant="avatar"
              size="sm"
              showName
              status={STATUS_TONE[status]}
              opener={`member:${member.id}`}
              placement="left top"
              onOpen={onOpen}
            />
            {muted && (
              <span aria-hidden title="Muted" className="shrink-0 text-[var(--muted)]">
                <BellSlash className="size-3.5" />
              </span>
            )}
          </div>
          {/* pl-10 = sm avatar (32px) + gap-2, so the line starts under the name */}
          <Typography className="block truncate pl-10 text-xs leading-4 text-[var(--muted)]" title={member.cwd ?? undefined}>
            {detail}
          </Typography>
          {member.alive && attaches[member.id] && (
            <div className="pl-10">
              <CopyField text={attaches[member.id]} label="attach" />
            </div>
          )}
        </div>
        <Button
          ref={(el) => {
            actionsRefs.current[member.id] = el;
          }}
          isIconOnly
          variant="ghost"
          aria-label={`${name} actions`}
          className="size-11 min-h-11 min-w-11 shrink-0 desk:size-8 desk:min-h-8 desk:min-w-8"
          onPress={() => {
            const r = actionsRefs.current[member.id]?.getBoundingClientRect();
            openMenu(member, Math.max(8, (r?.right ?? 200) - 220), (r?.bottom ?? 80) + 2, actionsRefs.current[member.id]);
          }}
          onKeyDown={(e) => {
            if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
              e.preventDefault();
              const el = e.currentTarget.parentElement ?? e.currentTarget;
              const a = rowAnchor(el);
              openMenu(member, a.x, a.y, el);
            }
          }}
        >
          <Ellipsis aria-hidden className="size-4" />
        </Button>
      </div>
    );
  };

  return (
    <aside
      aria-label="Members"
      className="fixed inset-y-0 right-0 z-30 flex h-full min-h-0 w-[min(280px,85vw)] shrink-0 flex-col border-l border-separator bg-surface text-surface-foreground desk:static desk:z-auto desk:w-full desk:border-l-0"
    >
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-separator px-3">
        <Typography type="body-xs" color="muted" className="min-w-0 flex-1 truncate leading-4">
          Members · {members.length}
        </Typography>
        {(() => {
          const add = (
            <Button
              isIconOnly
              variant="ghost"
              className="size-11 min-h-11 min-w-11 shrink-0 desk:size-8 desk:min-h-8 desk:min-w-8"
              onPress={onAddMember}
              aria-label={`Add an agent to ${groupLabel}`}
            >
              <PersonPlus aria-hidden className="size-5" />
            </Button>
          );
          // Hovering this header button can leave its tooltip open when a member
          // card opens over the list; suppress it while any card is open.
          return card?.openId ? add : (
            <Tooltip delay={300}>
              {add}
              <Tooltip.Content placement="bottom">Add agent</Tooltip.Content>
            </Tooltip>
          );
        })()}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-2">
        {groups.map((g) => (
          <div key={g.id} className="mb-2">
            <Typography className="px-2 py-1 text-[11px] font-medium uppercase tracking-wide text-muted" aria-hidden>
              {g.label} — {g.list.length}
            </Typography>
            <div className="space-y-0.5">{g.list.map(row)}</div>
          </div>
        ))}
        {!members.length && (
          <Typography className="px-2 py-2 text-xs text-muted" color="muted">
            No members here.
          </Typography>
        )}
      </div>
      {channel && channel !== "all" && candidates.length > 0 && (
        <div className="shrink-0 border-t border-separator p-2">
          <button
            type="button"
            aria-expanded={candidatesOpen}
            aria-label={`Add agents to #${channel}`}
            onClick={() => setCandidatesOpen((v) => !v)}
            className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-left text-xs text-muted desk:min-h-8"
          >
            <span className="min-w-0 flex-1 truncate">
              Add to #{channel} · {candidates.length}
            </span>
            {candidatesOpen ? (
              <ChevronDown aria-hidden className="size-3.5 shrink-0" />
            ) : (
              <ChevronRight aria-hidden className="size-3.5 shrink-0" />
            )}
          </button>
          {candidatesOpen && (
            <ListBox
              aria-label={`Agents to add to #${channel}`}
              onAction={(key) => {
                const member = candidates.find((c) => c.id === String(key));
                if (member) onChannelMember(member, "add");
              }}
            >
              {candidates.map((member) => (
                <ListBoxItem
                  key={member.id}
                  id={member.id}
                  textValue={member.name || member.id}
                  aria-label={`Add ${member.name || member.id}`}
                  className="min-h-11 desk:min-h-8"
                >
                  <Typography type="body-sm" className="leading-5">
                    + {member.name || member.id}
                  </Typography>
                </ListBoxItem>
              ))}
            </ListBox>
          )}
        </div>
      )}
      {ctx && (
        <ActionMenu
          key={`member:${ctx.member.id}:${ctx.x}:${ctx.y}`}
          x={ctx.x}
          y={ctx.y}
          label={`${ctx.member.name || ctx.member.id} actions`}
          portal={ctx.portal}
          items={memberItems(ctx.member)}
          onClose={() => setCtx(null)}
        />
      )}
    </aside>
  );
}
