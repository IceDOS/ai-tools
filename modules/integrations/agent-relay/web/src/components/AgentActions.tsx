import { useContext, useRef, useState } from "react";
import { AlertDialog, Button, Typography } from "@heroui/react";
import type { Member } from "../api";
import {
  CardContext,
  DEFAULT_WEB_CONFIG,
  clearMuted,
  formatRemaining,
  getPrefs,
  isMuted,
  muteChoices,
  setMuted,
  updatePrefs,
  usePrefs,
  type MuteChoice,
} from "../lib";
import { useReturnFocus } from "./dialogs";
import { Menu, type MenuEntry } from "./Pin";

type Pending = { member: Member; action: "kick" | "ban" | "delete" };

export type MuteState = {
  choices: MuteChoice[];
  muted: boolean;
  remaining: string | null;
};

// The member's menu items; a live agent gets moderation, a banned gone one only unban. Mute is a
// submenu so the durations never crowd the card's action list (A4).
export function actionItems(member: Member, self: boolean, channel: string | null, mute?: MuteState): MenuEntry[] {
  const items: MenuEntry[] = [];
  if (member.alive && !self) {
    items.push({ id: member.paused ? "resume" : "pause", label: member.paused ? "Resume" : "Pause" });
    if (mute) {
      const submenu: MenuEntry[] = [];
      if (mute.muted) submenu.push({ id: "unmute", label: "Unmute", description: mute.remaining ?? undefined });
      for (const c of mute.choices) submenu.push({ id: `mute:${c.token}`, label: c.label });
      items.push({
        id: "mute",
        label: "Mute notifications",
        description: mute.muted ? (mute.remaining ?? undefined) : "Off",
        submenu,
      });
    }
    items.push({ id: "kick", label: channel && channel !== "all" ? "Remove from channel" : "Kick" });
    items.push(member.banned ? { id: "unban", label: "Unban" } : { id: "ban", label: "Ban", danger: true });
    items.push({ id: "delete", label: "Delete", danger: true });
  } else if (member.banned) {
    items.push({ id: "unban", label: "Unban" });
  }
  return items;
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
  const ctx = useContext(CardContext);
  const prefs = usePrefs();
  const trigger = useRef<HTMLButtonElement>(null);
  const [confirm, setConfirm] = useState<Pending | null>(null);
  useReturnFocus(!!confirm, trigger);

  // App supplies these through cardEnv (S4a); until it does, fall back to the prefs store so the
  // menu works on its own and the defaults come from the same config shape.
  const now = ctx?.now ?? Date.now();
  const choices = ctx?.muteChoices ?? muteChoices(DEFAULT_WEB_CONFIG.muteDurations, now);
  const mutedAgents = ctx?.mutedAgents ?? prefs.mutedAgents;
  const muted = isMuted(mutedAgents, member.id, now);
  const until = Object.prototype.hasOwnProperty.call(mutedAgents, member.id) ? mutedAgents[member.id] : null;
  const muteState: MuteState = { choices, muted, remaining: muted ? formatRemaining(until, now) : null };

  const mute = (at: number | null) =>
    ctx?.onMuteAgent
      ? ctx.onMuteAgent(member.id, at)
      : updatePrefs({ mutedAgents: setMuted(getPrefs().mutedAgents, member.id, at) });
  const unmute = () =>
    ctx?.onUnmuteAgent
      ? ctx.onUnmuteAgent(member.id)
      : updatePrefs({ mutedAgents: clearMuted(getPrefs().mutedAgents, member.id) });

  const items = actionItems(member, self, channel, muteState);
  const where = channel && channel !== "all" ? `channel #${channel}` : "the group";
  const confirmLabel = confirm ? confirm.action[0].toUpperCase() + confirm.action.slice(1) : "";

  const act = (a: string) => {
    if (a === "unmute") return unmute();
    if (a.startsWith("mute:")) {
      const token = a.slice("mute:".length);
      const choice = choices.find((c) => c.token === token);
      if (choice) mute(choice.until);
      return;
    }
    if (a === "kick" || a === "ban" || a === "delete") setConfirm({ member, action: a });
    else onAction(member, a as "pause" | "resume" | "unban");
  };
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
        <Menu label={label ?? `${member.name || member.id} actions`} items={items} onAction={act} triggerRef={trigger} />
      )}
      <AlertDialog isOpen={!!confirm} onOpenChange={(open) => !open && setConfirm(null)}>
        <AlertDialog.Backdrop isKeyboardDismissDisabled={false}>
          <AlertDialog.Container placement="center">
            <AlertDialog.Dialog className="w-[min(calc(100vw-2rem),26rem)] max-w-full">
              <AlertDialog.CloseTrigger />
              <AlertDialog.Header>
                <AlertDialog.Icon status={confirm?.action === "kick" ? "warning" : "danger"} />
                <AlertDialog.Heading>
                  {confirmLabel} {confirm?.member.name || confirm?.member.id}
                </AlertDialog.Heading>
              </AlertDialog.Header>
              <AlertDialog.Body>
                <Typography type="body-sm" color="muted" className="leading-5">
                  {confirm
                    ? confirm.action === "delete"
                      ? `Unregister ${confirm.member.id}, drop its pin and SIGTERM its process. This cannot be undone.`
                      : confirm.action === "ban"
                        ? `Remove ${confirm.member.id} from ${where} and block it from rejoining.`
                        : `Remove ${confirm.member.id} from ${where}. It can rejoin later.`
                    : ""}
                </Typography>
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
        </AlertDialog.Backdrop>
      </AlertDialog>
    </>
  );
}
