import { useState } from "react";
import { Avatar, Button, Chip } from "@heroui/react";
import type { Member } from "../api";
import { baseName, kindColor } from "../lib";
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
    <aside className="flex h-full w-72 shrink-0 flex-col border-l border-separator bg-surface">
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
      <div className="flex-1 space-y-3 overflow-y-auto px-3 py-3">
        {members.map((member) => (
          <div key={member.id} className={`space-y-2 rounded-xl p-2 ${member.alive ? "" : "opacity-50"}`}>
            <div className="flex items-center gap-2">
              <Avatar size="sm" color={kindColor(member.kind)}>
                <Avatar.Fallback>{(member.name || member.id).slice(0, 2).toUpperCase()}</Avatar.Fallback>
              </Avatar>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium">{member.name || member.id}</div>
                <div className="truncate text-[11px] text-muted" title={member.cwd ?? undefined}>
                  {member.id} · {member.kind}
                  {member.cwd ? ` · ${baseName(member.cwd)}` : ""}
                </div>
              </div>
              {member.id === humanId && <Chip size="sm" variant="soft" color="accent">you</Chip>}
            </div>
            <div className="flex flex-wrap gap-1">
              {member.paused ? (
                <Chip size="sm" variant="soft" color="warning">paused</Chip>
              ) : null}
              {!member.alive && (
                <Chip size="sm" variant="soft" color="default">
                  {member.reason || "gone"}
                </Chip>
              )}
            </div>
            {member.alive && attaches[member.id] && <CopyField text={attaches[member.id]} label="attach" />}
            {member.id === humanId || !member.alive ? (
              member.banned && (
                <div className="flex flex-wrap gap-1">
                  <Button size="sm" variant="tertiary" onPress={() => onAction(member, "unban")}>
                    Unban
                  </Button>
                </div>
              )
            ) : (
              <div className="flex flex-wrap gap-1">
                <Button
                  size="sm"
                  variant="tertiary"
                  isDisabled={!member.alive}
                  onPress={() => onAction(member, member.paused ? "resume" : "pause")}
                >
                  {member.paused ? "Resume" : "Pause"}
                </Button>
                <Button size="sm" variant="tertiary" onPress={() => setConfirm({ member, action: "kick" })}>
                  {channel && channel !== "all" ? "Remove" : "Kick"}
                </Button>
                {member.banned ? (
                  <Button size="sm" variant="tertiary" onPress={() => onAction(member, "unban")}>
                    Unban
                  </Button>
                ) : (
                  <Button size="sm" variant="danger-soft" onPress={() => setConfirm({ member, action: "ban" })}>
                    Ban
                  </Button>
                )}
                <Button size="sm" variant="danger" onPress={() => setConfirm({ member, action: "delete" })}>
                  Delete
                </Button>
              </div>
            )}
          </div>
        ))}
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
