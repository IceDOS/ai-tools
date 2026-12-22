import { Avatar, Separator, Typography, Tooltip } from "@heroui/react";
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
// 3.2.9's avatar is a rounded rect; the faces overlap, so they have to be circles or the
// straight edges and dashed borders read as seams.
function Face({ id, name, read }: { id: string; name: string | null; read: boolean }) {
  return (
    <Avatar
      size="sm"
      className="-ml-1 size-5 rounded-full first:ml-0"
      aria-label={`${name || id}, ${read ? "read" : "not read"}`}
    >
      <Avatar.Fallback
        className={`rounded-full uppercase text-[10px] ${read ? FILL[colorOf(id)] : "border border-dashed border-muted bg-background text-muted"}`}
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
      <Typography className="block leading-4" type="body-xs" color="muted">
        {title}
      </Typography>
      {rows.map((r) => (
        <div key={r.id} className="flex gap-3">
          <Typography className="flex-1 leading-4" type="body-xs">
            {nameOf(r.id) || r.id}
          </Typography>
          {time && r.at && (
            <Typography type="body-xs" color="muted" className="leading-4">
              {clock(r.at)}
            </Typography>
          )}
        </div>
      ))}
    </div>
  );
}

// Delivered means the agent has the message in its context; read means the turn that saw it ended.
export default function Receipts({ receipts, nameOf }: { receipts: Receipt[]; nameOf: (id: string) => string | null; mine: boolean }) {
  if (!receipts.length) return null;
  const read = receipts.filter((r) => r.state === "read" || r.state === "delivered");
  const waiting = receipts.filter((r) => r.state === "queued");
  const dropped = receipts.filter((r) => r.state === "withheld" || r.state === "superseded");
  const faces = [...read, ...waiting].slice(0, MAX_FACES);
  const more = read.length + waiting.length - faces.length;
  return (
    <div className="flex pt-0.5">
      <Tooltip delay={200}>
        <Tooltip.Trigger
          aria-label={`Read by ${read.length} of ${receipts.length}`}
          className="inline-flex min-h-11 w-fit items-center rounded-full desk:min-h-6"
        >
          {faces.map((r) => (
            <Face key={r.id} id={r.id} name={nameOf(r.id)} read={read.includes(r)} />
          ))}
          {more > 0 && (
            <Typography className="ml-1 leading-4" type="body-xs" color="muted">
              +{more}
            </Typography>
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
