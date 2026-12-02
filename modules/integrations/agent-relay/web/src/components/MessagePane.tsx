import { useEffect, useRef } from "react";
import { Chip } from "@heroui/react";
import type { Item } from "../api";
import { clock, kindColor } from "../lib";

function EventLine({ item }: { item: Extract<Item, { type: "event" }> }) {
  const who = item.name || item.id;
  const verb = item.event === "join" ? "joined" : item.event === "leave" ? "left" : item.event;
  return (
    <div className="py-1 text-center text-xs text-muted">
      <span className="font-medium">{who}</span> {verb}
      {item.reason ? ` (${item.reason})` : ""}
    </div>
  );
}

function Bubble({ item, mine }: { item: Extract<Item, { type: "message" }>; mine: boolean }) {
  const author = item.from.name || item.from.id;
  return (
    <div className={`flex ${mine ? "justify-end" : "justify-start"}`}>
      <div className={`max-w-[75%] space-y-1 ${mine ? "items-end text-right" : ""}`}>
        <div className={`flex items-center gap-2 text-[11px] text-muted ${mine ? "justify-end" : ""}`}>
          <Chip size="sm" variant="soft" color={kindColor(item.from.kind ?? "")}>
            {item.from.kind ?? "?"}
          </Chip>
          <span className="font-medium text-foreground">{author}</span>
          <span>{clock(item.ts)}</span>
          {item.short && <span className="font-mono opacity-70">{item.short}</span>}
        </div>
        <div
          className={`whitespace-pre-wrap break-words rounded-2xl px-3 py-2 text-left text-sm leading-relaxed ${
            mine ? "bg-accent text-accent-foreground" : "bg-surface text-surface-foreground"
          }`}
        >
          {item.text}
        </div>
      </div>
    </div>
  );
}

export default function MessagePane({
  items,
  humanId,
  emptyHint,
  footer,
}: {
  items: Item[];
  humanId: string;
  emptyHint: string;
  footer: React.ReactNode;
}) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [items.length]);

  return (
    <>
      <div className="flex-1 space-y-3 overflow-y-auto px-4 py-4">
        {items.length === 0 && <p className="pt-10 text-center text-sm text-muted">{emptyHint}</p>}
        {items.map((item) =>
          item.type === "event" ? (
            <EventLine key={`${item.event}-${item.id}-${item.ts ?? ""}`} item={item} />
          ) : (
            <Bubble key={item.id} item={item} mine={item.from.id === humanId} />
          ),
        )}
        <div ref={end} />
      </div>
      {footer}
    </>
  );
}
