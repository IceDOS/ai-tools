import { useLayoutEffect, useRef, useState } from "react";
import { Button, Card, Chip, EmptyState, Link, Text } from "@heroui/react";
import type { Item } from "../api";
import { clock, splitAttachments } from "../lib";
import { Pin } from "./Pin";
import Receipts from "./Receipts";

function EventLine({ item }: { item: Extract<Item, { type: "event" }> }) {
  const who = item.name || item.id;
  const verb = item.event === "join" ? "joined" : item.event === "leave" ? "left" : item.event;
  return (
    <Text size="xs" variant="muted" className="block py-1 text-center">
      <Text variant="default">{who}</Text> {verb}
      {item.reason ? ` (${item.reason})` : ""}
    </Text>
  );
}

function Bubble({
  item,
  mine,
  name,
  humanId,
  nameOf,
  onOpenImage,
  onOpenCard,
}: {
  item: Extract<Item, { type: "message" }>;
  mine: boolean;
  name?: string | null;
  humanId: string;
  nameOf: (id: string) => string | null;
  onOpenImage: (url: string) => void;
  onOpenCard: (id: string, opener: string) => void;
}) {
  return (
    <div className={`flex ${mine ? "justify-end" : "justify-start"}`}>
      <div className="max-w-[75%] space-y-1">
        <div className={`flex items-center gap-2 ${mine ? "justify-end" : ""}`}>
          <Pin id={item.from.id} name={name || item.from.name} kind={item.from.kind} human={mine} onOpen={onOpenCard} />
          <Text size="xs" variant="muted">
            {clock(item.ts)}
          </Text>
          {item.short && (
            <Text size="xs" variant="muted" className="font-mono">
              {item.short}
            </Text>
          )}
          {item.expectsReply && (
            <Chip size="md" variant="secondary">
              reply expected
            </Chip>
          )}
        </div>
        <Card
          variant={mine ? "transparent" : "secondary"}
          className={mine ? "bg-accent text-accent-foreground" : ""}
        >
          {splitAttachments(item.text).map((part, i) =>
            "text" in part ? (
              <div key={i} className="whitespace-pre-wrap break-words">
                {part.text}
              </div>
            ) : part.image ? (
              <Button
                key={i}
                variant="ghost"
                aria-label={`Open ${part.name}`}
                className="h-auto w-auto min-h-0 overflow-hidden rounded-2xl p-0"
                onPress={() => onOpenImage(part.url)}
              >
                <img src={part.url} alt={part.name} loading="lazy" className="max-h-64 max-w-full" />
              </Button>
            ) : (
              <Link key={i} href={part.url} download={part.name} className="block">
                📎 {part.name}
              </Link>
            ),
          )}
        </Card>
        {item.receipts && <Receipts receipts={item.receipts.filter((r) => r.id !== humanId)} nameOf={nameOf} mine={mine} />}
      </div>
    </div>
  );
}

// Within this many px of the end counts as reading the latest message.
const BOTTOM_PX = 48;

export default function MessagePane({
  items,
  humanId,
  nameOf,
  follow,
  unread,
  onBottom,
  onOpenImage,
  onOpenCard,
  emptyHint,
  footer,
}: {
  items: Item[];
  humanId: string;
  // Current names, so messages sent before a rename show the role too.
  nameOf: (id: string) => string | null;
  // The user is present: new messages may pull the view down.
  follow: boolean;
  unread: number;
  onBottom: (atBottom: boolean) => void;
  // Images open in the thread-wide viewer.
  onOpenImage: (url: string) => void;
  onOpenCard: (id: string, opener: string) => void;
  emptyHint: string;
  footer: React.ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const bottom = useRef(true);
  const primed = useRef(false);
  const [atBottom, setAtBottom] = useState(true);

  const measure = () => {
    const el = box.current;
    if (!el) return;
    const next = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_PX;
    bottom.current = next;
    setAtBottom(next);
    onBottom(next);
  };
  const toEnd = (smooth = false) => {
    box.current?.scrollTo({ top: box.current.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    measure();
  };

  // Puts the oldest unread message at the top; false if the history holds fewer than the unread count.
  const toFirstUnread = () => {
    const el = box.current;
    let left = unread;
    const i = items.findLastIndex((it) => it.type === "message" && --left === 0);
    const child = i >= 0 ? el?.children[i] : undefined;
    if (!el || !child) return false;
    el.scrollTop += child.getBoundingClientRect().top - el.getBoundingClientRect().top - 8;
    return true;
  };

  // Opening a view starts at its first unread message, else the end; later messages follow only a present user who was already there, or the user's own send.
  useLayoutEffect(() => {
    if (!items.length) return;
    const mine = items[items.length - 1].type === "message" && (items[items.length - 1] as { from: { id: string } }).from.id === humanId;
    if (!primed.current && unread > 0 && toFirstUnread()) measure();
    else if (!primed.current || mine || (follow && bottom.current)) toEnd();
    else measure();
    primed.current = true;
  }, [items.length]);

  return (
    <>
      <div className="relative min-h-0 flex-1">
        <div ref={box} onScroll={measure} className="h-full space-y-3 overflow-y-auto px-4 py-4">
          {items.length === 0 && <EmptyState className="pt-10 text-center">{emptyHint}</EmptyState>}
          {items.map((item) =>
            item.type === "event" ? (
              <EventLine key={`${item.event}-${item.id}-${item.ts ?? ""}`} item={item} />
            ) : (
              <Bubble
                key={item.id}
                item={item}
                mine={item.from.id === humanId}
                name={nameOf(item.from.id)}
                humanId={humanId}
                nameOf={nameOf}
                onOpenImage={onOpenImage}
                onOpenCard={onOpenCard}
              />
            ),
          )}
        </div>
        {unread > 0 && (!atBottom || !follow) && (
          <Button
            size="sm"
            variant="primary"
            className="absolute bottom-3 left-1/2 -translate-x-1/2"
            onPress={() => toEnd(true)}
          >
            {unread} new message{unread === 1 ? "" : "s"} ↓
          </Button>
        )}
      </div>
      {footer}
    </>
  );
}
