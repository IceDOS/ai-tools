import { useState } from "react";
import { AlertDialog, Button, Text } from "@heroui/react";
import type { Member } from "../api";
import { Menu, type MenuEntry } from "./Pin";

type Pending = { member: Member; action: "kick" | "ban" | "delete" };

// The member's menu items; a live agent gets moderation, a banned gone one only unban.
export function actionItems(member: Member, self: boolean, channel: string | null): MenuEntry[] {
  return member.alive && !self
    ? [
        { id: member.paused ? "resume" : "pause", label: member.paused ? "Resume" : "Pause" },
        { id: "kick", label: channel && channel !== "all" ? "Remove from channel" : "Kick" },
        member.banned ? { id: "unban", label: "Unban" } : { id: "ban", label: "Ban", danger: true },
        { id: "delete", label: "Delete", danger: true },
      ]
    : member.banned
      ? [{ id: "unban", label: "Unban" }]
      : [];
}

// The action menu and its confirmation live here so the member list and the card share one copy.
export default function AgentActions({
  member,
  self = false,
  channel,
  label,
  onAction,
  onDelete,
}: {
  member: Member;
  self?: boolean;
  channel: string | null;
  label?: string;
  onAction: (member: Member, action: "pause" | "resume" | "kick" | "ban" | "unban") => void;
  onDelete: (member: Member) => void;
}) {
  const [confirm, setConfirm] = useState<Pending | null>(null);
  const items = actionItems(member, self, channel);
  const where = channel && channel !== "all" ? `channel #${channel}` : "the group";
  const confirmLabel = confirm ? confirm.action[0].toUpperCase() + confirm.action.slice(1) : "";

  const act = (a: string) =>
    a === "kick" || a === "ban" || a === "delete"
      ? setConfirm({ member, action: a })
      : onAction(member, a as "pause" | "resume" | "unban");
  const run = () => {
    if (!confirm) return;
    if (confirm.action === "delete") onDelete(confirm.member);
    else onAction(confirm.member, confirm.action);
    setConfirm(null);
  };

  if (!items.length && !confirm) return null;
  return (
    <>
      {items.length > 0 && (
        <Menu label={label ?? `${member.name || member.id} actions`} items={items} onAction={act} />
      )}
      <AlertDialog isOpen={!!confirm} onOpenChange={(open) => !open && setConfirm(null)}>
        <AlertDialog.Container placement="center" isKeyboardDismissDisabled={false}>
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
    </>
  );
}
