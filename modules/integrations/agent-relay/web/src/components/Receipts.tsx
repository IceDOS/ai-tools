import { Tooltip } from "@heroui/react";
import type { MessageItem } from "../api";
import { clock } from "../lib";
import { tint } from "./Pin";

type Receipt = NonNullable<MessageItem["receipts"]>[number];

const MAX_FACES = 5;

function Face({ id, name, read }: { id: string; name: string | null; read: boolean }) {
  return (
    // The opaque backing keeps the translucent tint from showing the face underneath.
    <span className="-ml-0.5 rounded-full bg-background ring-2 ring-background first:ml-0">
      <span
        style={read ? tint(id) : undefined}
        className={`flex size-5 items-center justify-center rounded-full text-[9px] font-semibold uppercase ${
          read ? "" : "border border-dashed border-muted text-muted"
        }`}
      >
        {(name || id).slice(0, 2)}
      </span>
    </span>
  );
}

function List({ title, rows, nameOf, time }: { title: string; rows: Receipt[]; nameOf: (id: string) => string | null; time?: boolean }) {
  if (!rows.length) return null;
  return (
    <div>
      <div className="text-[10px] font-semibold uppercase tracking-wider opacity-60">{title}</div>
      {rows.map((r) => (
        <div key={r.id} className="flex gap-3 text-xs">
          <span className="flex-1">{nameOf(r.id) || r.id}</span>
          {time && r.at && <span className="opacity-60">{clock(r.at)}</span>}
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
      <Tooltip.Trigger
        aria-label={`Read by ${read.length} of ${receipts.length}`}
        className="inline-flex w-fit cursor-default items-center"
      >
        {faces.map((r) => (
          <Face key={r.id} id={r.id} name={nameOf(r.id)} read={read.includes(r)} />
        ))}
        {more > 0 && <span className="ml-1 text-[10px] text-muted">+{more}</span>}
      </Tooltip.Trigger>
      <Tooltip.Content className="space-y-2 px-3 py-2">
        <List title={`Read · ${read.length}`} rows={read} nameOf={nameOf} time />
        <List title={`Not read · ${waiting.length}`} rows={waiting} nameOf={nameOf} />
        <List title={`Not delivered · ${dropped.length}`} rows={dropped} nameOf={nameOf} />
      </Tooltip.Content>
    </Tooltip>
    </div>
  );
}
