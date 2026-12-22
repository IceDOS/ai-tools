import { useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, Paperclip } from "@gravity-ui/icons";
import { Button, Chip, EmptyState, Link, Typography } from "@heroui/react";
import type { Item } from "../api";
import { clock, splitAttachments } from "../lib";
import { colorOf, Pin, type PinColor } from "./Pin";
import Receipts from "./Receipts";

// An author run continues while the same person keeps talking; five minutes or an event breaks it.
const RUN_MS = 5 * 60 * 1000;

function EventLine({ item }: { item: Extract<Item, { type: "event" }> }) {
  const who = item.name || item.id;
  const verb = item.event === "join" ? "joined" : item.event === "leave" ? "left" : item.event;
  return (
    <div className="px-4 py-1 text-center">
      <Typography className="leading-4" type="body-xs" color="muted">
        <Typography type="body" className="inline leading-6">{who}</Typography> {verb}
        {item.reason ? ` (${item.reason})` : ""}
      </Typography>
    </div>
  );
}

function Parts({ text, onOpenImage }: { text: string; onOpenImage: (url: string) => void }) {
  return (
    <>
      {splitAttachments(text).map((part, i) =>
        "text" in part ? (
          <div key={i} className="whitespace-pre-wrap break-words leading-[1.375rem]">
            {part.text}
          </div>
        ) : part.image ? (
          <Button
            key={i}
            variant="ghost"
            aria-label={`Open ${part.name}`}
            className="mt-1 block h-auto w-auto min-h-0 min-w-0 overflow-hidden rounded-lg p-0"
            onPress={() => onOpenImage(part.url)}
          >
            <img src={part.url} alt={part.name} loading="lazy" className="max-h-64 max-w-full rounded-lg object-contain" />
          </Button>
        ) : (
          <Link key={i} href={part.url} download={part.name} className="mt-1 inline-flex items-center gap-1">
            <Paperclip aria-hidden className="size-4" /> {part.name}
          </Link>
        ),
      )}
    </>
  );
}

// Plain coloured names (Discord-style) using the soft-foreground tokens, so they read on both themes.
const NAME_TONE: Record<PinColor, string> = {
  accent: "text-[var(--accent-soft-foreground)]",
  success: "text-[var(--success-soft-foreground)]",
  warning: "text-[var(--warning-soft-foreground)]",
  danger: "text-[var(--danger-soft-foreground)]",
  default: "text-foreground",
};

function MessageRow({
  item,
  continued,
  humanId,
  nameOf,
  onOpenImage,
  onOpenCard,
}: {
  item: Extract<Item, { type: "message" }>;
  continued: boolean;
  humanId: string;
  nameOf: (id: string) => string | null;
  onOpenImage: (url: string) => void;
  onOpenCard: (id: string, opener: string) => void;
}) {
  const mine = item.from.id === humanId;
  const name = nameOf(item.from.id) || item.from.name || item.from.id;
  const tone = mine ? "accent" : colorOf(item.from.id);
  return (
    <div
      data-item-id={item.id}
      className={`grid grid-cols-[2.75rem_minmax(0,1fr)] gap-x-3 px-4 hover:bg-surface-secondary/60 ${
        continued ? "py-0.5" : "pt-2 pb-0.5"
      }`}
    >
      <div className="flex items-start justify-center pt-0.5">
        {!continued && (
          <Pin
            id={item.from.id}
            name={name}
            kind={item.from.kind}
            human={mine}
            variant="avatar"
            showName={false}
            onOpen={onOpenCard}
          />
        )}
      </div>
      <div className="min-w-0">
        {!continued && (
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <Typography type="body-sm" className={`font-medium leading-5 ${NAME_TONE[tone]}`} title={item.from.id}>
              {mine ? "you" : name}
            </Typography>
            <Typography type="body-xs" color="muted" className="leading-4">
              <time dateTime={item.ts}>{clock(item.ts)}</time>
            </Typography>
            {item.short && (
              <Typography className="font-mono leading-4" type="body-xs" color="muted">
                {item.short}
              </Typography>
            )}
            {item.expectsReply && (
              <Chip size="sm" variant="secondary">
                reply expected
              </Chip>
            )}
          </div>
        )}
        <div className="min-w-0 text-foreground">
          <Parts text={item.text} onOpenImage={onOpenImage} />
        </div>
        {item.receipts && (
          <Receipts receipts={item.receipts.filter((r) => r.id !== humanId)} nameOf={nameOf} mine={false} />
        )}
      </div>
    </div>
  );
}

function Skeleton() {
  return (
    <div aria-hidden className="space-y-4 px-4 py-4">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="flex animate-pulse gap-3">
          <div className="size-10 shrink-0 rounded-full bg-default" />
          <div className="min-w-0 flex-1 space-y-2 pt-1">
            <div className="h-3 w-24 rounded bg-default" />
            <div className={`h-3 rounded bg-default ${i % 2 ? "w-3/5" : "w-4/5"}`} />
          </div>
        </div>
      ))}
    </div>
  );
}

// Within this many px of the end counts as reading the latest message.
const BOTTOM_PX = 48;

export default function MessagePane({
  items,
  loading = false,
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
  loading?: boolean;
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
  const loadingRef = useRef(false);
  const pendingItems = useRef(items);
  const fetched = useRef(false);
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
  // Every item renders exactly one element, so the DOM child index is the item index.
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
    if (loading) {
      loadingRef.current = true;
      pendingItems.current = items;
      return;
    }
    // A new view mounts while App still holds the previous view's history and loading hasn't flipped yet;
    // wait for the fetch result (a fresh array) before deciding where to scroll.
    if (loadingRef.current) {
      loadingRef.current = false;
      if (items !== pendingItems.current) fetched.current = true;
    }
    if (!primed.current) {
      if (!fetched.current) return;
      if (items.length && unread > 0 && toFirstUnread()) measure();
      else toEnd();
      primed.current = true;
      return;
    }
    if (!items.length) return;
    const mine = items[items.length - 1].type === "message" && (items[items.length - 1] as { from: { id: string } }).from.id === humanId;
    if (mine || (follow && bottom.current)) toEnd();
    else measure();
  }, [items.length, loading]);

  return (
    <>
      <div className="relative min-h-0 flex-1">
        <div
          ref={box}
          onScroll={measure}
          role="log"
          aria-live="polite"
          aria-relevant="additions"
          aria-busy={loading}
          className="h-full overflow-y-auto py-2"
        >
          {loading && items.length === 0 && <Skeleton />}
          {!loading && items.length === 0 && <EmptyState className="pt-10 text-center">{emptyHint}</EmptyState>}
          {items.map((item, i) => {
            if (item.type === "event") {
              return <EventLine key={`${item.event}-${item.id}-${item.ts ?? ""}`} item={item} />;
            }
            const prev = items[i - 1];
            const continued =
              prev?.type === "message" &&
              prev.from.id === item.from.id &&
              Math.abs(new Date(item.ts).getTime() - new Date(prev.ts).getTime()) < RUN_MS;
            return (
              <MessageRow
                key={item.id}
                item={item}
                continued={continued}
                humanId={humanId}
                nameOf={nameOf}
                onOpenImage={onOpenImage}
                onOpenCard={onOpenCard}
              />
            );
          })}
        </div>
        {(unread > 0 || !atBottom) && (
          <Button
            size="lg"
            variant="primary"
            className="absolute bottom-4 left-1/2 min-h-11 -translate-x-1/2 gap-1.5 rounded-full shadow-lg"
            aria-label={unread > 0 ? `Jump to present, ${unread} new message${unread === 1 ? "" : "s"}` : "Jump to present"}
            onPress={() => toEnd(true)}
          >
            {unread > 0 ? `${unread} new message${unread === 1 ? "" : "s"}` : "Jump to present"}
            <ArrowDown aria-hidden className="size-4" />
          </Button>
        )}
      </div>
      {footer}
    </>
  );
}
