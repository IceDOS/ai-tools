import { useState } from "react";
import { AlertDialog, Button, ListBox, ListBoxItem, Separator, Surface, Text } from "@heroui/react";
import type { Member } from "../api";
import { baseName } from "../lib";
import { Dot, Menu, Pin, type MenuEntry } from "./Pin";
import { CopyField } from "./dialogs";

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
  const confirmLabel = confirm ? confirm.action[0].toUpperCase() + confirm.action.slice(1) : "";

  const run = () => {
    if (!confirm) return;
    if (confirm.action === "delete") onDelete(confirm.member);
    else onAction(confirm.member, confirm.action);
    setConfirm(null);
  };

  return (
    <Surface className="flex h-full w-64 shrink-0 flex-col">
      <header className="flex items-center gap-2 px-4 py-3">
        <Text size="xs" variant="muted">
          Members · {members.length}
        </Text>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto"
          isDisabled={!canAdd}
          onPress={onAddMember}
          aria-label={`Add an agent to ${groupLabel}`}
        >
          add agent
        </Button>
      </header>
      <Separator />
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
            <div key={member.id} className={`space-y-1.5 px-2 py-1.5 ${member.alive ? "" : "opacity-50"}`}>
              <div className="flex items-center gap-2">
                <Dot tone={!member.alive ? "gone" : member.paused ? "paused" : "live"} />
                <Pin id={member.id} name={member.name} human={self} />
                <Text size="xs" variant="muted" className="min-w-0 flex-1 truncate" title={member.cwd ?? undefined}>
                  {member.name ? `${member.id} · ` : ""}
                  {!member.alive ? member.reason || "gone" : member.paused ? "paused" : baseName(member.cwd)}
                </Text>
                {items.length > 0 && <Menu label={`${member.name || member.id} actions`} items={items} onAction={act} />}
              </div>
              {member.alive && attaches[member.id] && <CopyField text={attaches[member.id]} label="attach" />}
            </div>
          );
        })}
      </div>
      {channel && channel !== "all" && candidates.length > 0 && (
        <>
        <Separator />
        <div className="space-y-1 p-3">
          <Text size="xs" variant="muted" className="px-2">
            Add to #{channel}
          </Text>
          <ListBox
            aria-label={`Agents to add to #${channel}`}
            onAction={(key) => {
              const member = candidates.find((c) => c.id === String(key));
              if (member) onChannelMember(member, "add");
            }}
          >
            {candidates.map((member) => (
              <ListBoxItem key={member.id} id={member.id} textValue={member.name || member.id}>
                <Text size="sm">+ {member.name || member.id}</Text>
              </ListBoxItem>
            ))}
          </ListBox>
        </div>
        </>
      )}
      <AlertDialog isOpen={!!confirm} onOpenChange={(open) => !open && setConfirm(null)}>
        <AlertDialog.Container placement="center">
          <AlertDialog.Dialog>
            <AlertDialog.Header>
              <AlertDialog.Icon status={confirm?.action === "kick" ? "warning" : "danger"} />
              <AlertDialog.Heading>
                {confirmLabel} {confirm?.member.name || confirm?.member.id}
              </AlertDialog.Heading>
            </AlertDialog.Header>
            <AlertDialog.Body>
              <Text size="sm" variant="muted">
                {confirm
                  ? confirm.action === "delete"
                    ? `Unregister ${confirm.member.id}, drop its pin and SIGTERM its process. This cannot be undone.`
                    : confirm.action === "ban"
                      ? `Remove ${confirm.member.id} from ${where} and block it from rejoining.`
                      : `Remove ${confirm.member.id} from ${where}. It can rejoin later.`
                  : ""}
              </Text>
            </AlertDialog.Body>
            <AlertDialog.Footer>
              <Button variant="tertiary" onPress={() => setConfirm(null)}>
                Cancel
              </Button>
              <Button variant="danger" onPress={run}>
                {confirmLabel}
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Dialog>
        </AlertDialog.Container>
      </AlertDialog>
    </Surface>
  );
}
