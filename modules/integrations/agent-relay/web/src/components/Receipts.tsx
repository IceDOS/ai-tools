import { Avatar, Separator, Text, Tooltip } from "@heroui/react";
import type { MessageItem } from "../api";
import { clock } from "../lib";
import { colorOf, type PinColor } from "./Pin";

type Receipt = NonNullable<MessageItem["receipts"]>[number];

const MAX_FACES = 5;

// HeroUI's default avatar is grey with tinted initials, so the solid fill is set here.
const FILL: Record<PinColor, string> = {
  accent: "bg-accent text-accent-foreground",
  success: "bg-success text-success-foreground",
  warning: "bg-warning text-warning-foreground",
  danger: "bg-danger text-danger-foreground",
  default: "bg-foreground text-background",
};

// Read faces are filled, one that has not read yet is a hollow dashed ring.
function Face({ id, name, read }: { id: string; name: string | null; read: boolean }) {
  return (
    <Avatar size="sm" className="-ml-1 first:ml-0" aria-label={`${name || id}, ${read ? "read" : "not read"}`}>
      <Avatar.Fallback
        className={`uppercase ${read ? FILL[colorOf(id)] : "border border-dashed border-muted bg-background text-muted"}`}
      >
        {(name || id).slice(0, 2)}
      </Avatar.Fallback>
    </Avatar>
  );
}

function List({ title, rows, nameOf, time }: { title: string; rows: Receipt[]; nameOf: (id: string) => string | null; time?: boolean }) {
  if (!rows.length) return null;
  return (
    <div>
      <Text size="xs" variant="muted" className="block">
        {title}
      </Text>
      {rows.map((r) => (
        <div key={r.id} className="flex gap-3">
          <Text size="xs" className="flex-1">
            {nameOf(r.id) || r.id}
          </Text>
          {time && r.at && (
            <Text size="xs" variant="muted">
              {clock(r.at)}
            </Text>
          )}
        </div>
      ))}
    </div>
  );
}

// Delivered means the agent has the message in its context; read means the turn that saw it ended.
export default function Receipts({ receipts, nameOf, mine }: { receipts: Receipt[]; nameOf: (id: string) => string | null; mine: boolean }) {
  if (!receipts.length) return null;
  const read = receipts.filter((r) => r.state === "read" || r.state === "delivered");
  const waiting = receipts.filter((r) => r.state === "queued");
  const dropped = receipts.filter((r) => r.state === "withheld" || r.state === "superseded");
  const faces = [...read, ...waiting].slice(0, MAX_FACES);
  const more = read.length + waiting.length - faces.length;
  return (
    <div className={`flex pt-0.5 ${mine ? "justify-end" : ""}`}>
      <Tooltip delay={200}>
        <Tooltip.Trigger aria-label={`Read by ${read.length} of ${receipts.length}`} className="inline-flex w-fit items-center">
          {faces.map((r) => (
            <Face key={r.id} id={r.id} name={nameOf(r.id)} read={read.includes(r)} />
          ))}
          {more > 0 && (
            <Text size="xs" variant="muted" className="ml-1">
              +{more}
            </Text>
          )}
        </Tooltip.Trigger>
        <Tooltip.Content className="space-y-2 py-2">
          <List title={`Read · ${read.length}`} rows={read} nameOf={nameOf} time />
          {waiting.length > 0 && read.length > 0 && <Separator />}
          <List title={`Not read · ${waiting.length}`} rows={waiting} nameOf={nameOf} />
          {dropped.length > 0 && (read.length > 0 || waiting.length > 0) && <Separator />}
          <List title={`Not delivered · ${dropped.length}`} rows={dropped} nameOf={nameOf} />
        </Tooltip.Content>
      </Tooltip>
    </div>
  );
}
