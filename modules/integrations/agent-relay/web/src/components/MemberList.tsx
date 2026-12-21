import { Button, ListBox, ListBoxItem, Separator, Surface, Text } from "@heroui/react";
import type { Member } from "../api";
import { baseName, memberStatus } from "../lib";
import AgentActions from "./AgentActions";
import { Dot, Pin } from "./Pin";
import { CopyField } from "./dialogs";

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
  onOpen,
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
  onOpen: (id: string, opener: string) => void;
}) {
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
          const status = memberStatus(member);
          const fallback = `${member.name ? `${member.id} · ` : ""}${!member.alive ? member.reason || "gone" : member.paused ? "paused" : baseName(member.cwd)}`;
          const detail = member.alive && member.about ? member.about : fallback;
          return (
            <div key={member.id} className={`space-y-1.5 px-2 py-1.5 ${member.alive ? "" : "opacity-50"}`}>
              <div className="flex items-center gap-2">
                <Dot tone={status} />
                <span className="sr-only">{status}</span>
                <Pin id={member.id} name={member.name} kind={member.kind} human={self} onOpen={onOpen} />
                <Text
                  size="xs"
                  variant="muted"
                  className="min-w-0 flex-1 truncate"
                  title={member.alive && member.about ? member.about : member.cwd ?? undefined}
                >
                  {detail}
                </Text>
                <AgentActions
                  member={member}
                  self={self}
                  channel={channel}
                  onAction={onAction}
                  onDelete={onDelete}
                />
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
    </Surface>
  );
}
