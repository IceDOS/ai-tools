import { useState } from "react";
import { Button } from "@heroui/react";
import type { Member } from "../api";
import { baseName } from "../lib";
import { Menu, Pin, type MenuEntry } from "./Pin";
import { ConfirmDialog, CopyField } from "./dialogs";

type Pending = { member: Member; action: "kick" | "ban" | "delete" };

export default function MemberList({
  members,
  humanId,
  channel,
  candidates,
  attaches,
  groupLabel,
  canAdd,
  onAddMember,
  onChannelMember,
  onAction,
  onDelete,
}: {
  members: Member[];
  humanId: string;
  channel: string | null;
  candidates: Member[];
  // Attach commands for agents spawned from this browser, keyed by id.
  attaches: Record<string, string>;
  groupLabel: string;
  canAdd: boolean;
  onAddMember: () => void;
  onChannelMember: (member: Member, action: "add" | "remove") => void;
  onAction: (member: Member, action: "pause" | "resume" | "kick" | "ban" | "unban") => void;
  onDelete: (member: Member) => void;
}) {
  const [confirm, setConfirm] = useState<Pending | null>(null);
  const where = channel && channel !== "all" ? `channel #${channel}` : "the group";

  const run = () => {
    if (!confirm) return;
    if (confirm.action === "delete") onDelete(confirm.member);
    else onAction(confirm.member, confirm.action);
    setConfirm(null);
  };

  return (
    <aside className="flex h-full w-64 shrink-0 flex-col border-l border-separator bg-surface">
      <header className="flex items-center gap-2 border-b border-separator px-4 py-3">
        <span className="text-[11px] font-medium uppercase tracking-wider text-muted">Members · {members.length}</span>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto h-6 min-w-0 px-2 text-[10px] text-muted"
          isDisabled={!canAdd}
          onPress={onAddMember}
          aria-label={`Add an agent to ${groupLabel}`}
        >
          add agent
        </Button>
      </header>
      <div className="flex-1 space-y-0.5 overflow-y-auto px-2 py-2">
        {members.map((member) => {
          const self = member.id === humanId;
          const items: MenuEntry[] = member.alive && !self
            ? [
                { id: member.paused ? "resume" : "pause", label: member.paused ? "Resume" : "Pause" },
                { id: "kick", label: channel && channel !== "all" ? "Remove from channel" : "Kick" },
                member.banned ? { id: "unban", label: "Unban" } : { id: "ban", label: "Ban", danger: true },
                { id: "delete", label: "Delete", danger: true },
              ]
            : member.banned
              ? [{ id: "unban", label: "Unban" }]
              : [];
          const act = (a: string) =>
            a === "kick" || a === "ban" || a === "delete"
              ? setConfirm({ member, action: a })
              : onAction(member, a as "pause" | "resume" | "unban");
          return (
            <div key={member.id} className={`space-y-1.5 rounded-md px-2 py-1.5 hover:bg-default-hover ${member.alive ? "" : "opacity-50"}`}>
              <div className="flex items-center gap-2">
                <span className={`size-1.5 shrink-0 rounded-full ${!member.alive ? "bg-muted" : member.paused ? "bg-warning" : "bg-success"}`} />
                <Pin id={member.id} name={member.name} human={self} />
                <span className="min-w-0 flex-1 truncate text-[11px] text-muted" title={member.cwd ?? undefined}>
                  {member.name ? `${member.id} · ` : ""}
                  {!member.alive ? member.reason || "gone" : member.paused ? "paused" : baseName(member.cwd)}
                </span>
                {items.length > 0 && <Menu label={`${member.name || member.id} actions`} items={items} onAction={act} />}
              </div>
              {member.alive && attaches[member.id] && <CopyField text={attaches[member.id]} label="attach" />}
            </div>
          );
        })}
      </div>
      {channel && channel !== "all" && candidates.length > 0 && (
        <div className="space-y-2 border-t border-separator p-3">
          <p className="text-[11px] font-medium uppercase tracking-wider text-muted">Add to #{channel}</p>
          {candidates.map((member) => (
            <Button key={member.id} size="sm" variant="tertiary" className="w-full justify-start" onPress={() => onChannelMember(member, "add")}>
              + {member.name || member.id}
            </Button>
          ))}
        </div>
      )}
      <ConfirmDialog
        open={!!confirm}
        title={confirm ? `${confirm.action[0].toUpperCase() + confirm.action.slice(1)} ${confirm.member.name || confirm.member.id}` : ""}
        body={
          confirm
            ? confirm.action === "delete"
              ? `Unregister ${confirm.member.id}, drop its pin and SIGTERM its process. This cannot be undone.`
              : confirm.action === "ban"
                ? `Remove ${confirm.member.id} from ${where} and block it from rejoining.`
                : `Remove ${confirm.member.id} from ${where}. It can rejoin later.`
            : ""
        }
        confirmLabel={confirm ? confirm.action[0].toUpperCase() + confirm.action.slice(1) : ""}
        danger={confirm?.action !== "kick"}
        onConfirm={run}
        onClose={() => setConfirm(null)}
      />
    </aside>
  );
}
