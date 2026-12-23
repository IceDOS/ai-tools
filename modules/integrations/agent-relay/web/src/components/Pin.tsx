import { useContext, useId, type RefObject } from "react";
import { Ellipsis } from "@gravity-ui/icons";
import {
  Chip,
  Description,
  Drawer,
  Dropdown,
  Header,
  Label,
  Popover,
  Separator,
  Typography,
  buttonVariants,
} from "@heroui/react";
import { CardContext, useLayoutMode } from "../lib";
import AgentCard from "./AgentCard";
import { Avatar, type AvatarSize } from "./Avatar";

// HeroUI's chip colours carry the tint: the id picks one, so a renamed agent keeps its colour.
const COLORS = ["accent", "success", "warning", "danger", "default"] as const;
export type PinColor = (typeof COLORS)[number];

export function colorOf(id: string): PinColor {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}

// 44px on touch layouts, 28px once there is a mouse (G7: nothing under 24px, 44 below 1200).
const HIT = "min-h-11 min-w-11 desk:min-h-7 desk:min-w-7";

export interface PinProps {
  id: string;
  name?: string | null;
  kind?: string;
  human?: boolean;
  variant?: "chip" | "avatar";
  size?: AvatarSize;
  showName?: boolean;
  opener?: string;
  status?: DotTone | null;
  placement?: "bottom start" | "left top";
  onOpen?: (id: string, opener: string) => void;
  className?: string;
}

// A pin is a soft chip or an avatar; the human is the only one wearing the accent.
export function Pin({
  id,
  name,
  kind,
  human,
  variant = "chip",
  size = "md",
  showName = true,
  opener,
  status,
  placement = "bottom start",
  onOpen,
  className,
}: PinProps) {
  const card = useContext(CardContext);
  const mode = useLayoutMode();
  const autoId = useId();
  const me = opener ?? autoId;
  const label = name || id;

  const body =
    variant === "avatar" ? (
      <span className="flex min-w-0 items-center gap-2">
        <Avatar id={id} name={name} kind={kind} human={human} size={size} status={status} />
        {showName && (
          <Typography className="min-w-0 truncate leading-5" type="body-sm">
            {label}
          </Typography>
        )}
      </span>
    ) : human ? (
      <Chip size="md" variant="primary" color="accent" className="shrink-0">
        you
      </Chip>
    ) : (
      <Chip size="md" variant="soft" color={colorOf(id)} className="min-w-0 max-w-full shrink" title={id}>
        <span className="min-w-0 truncate">{name || <span className="font-mono">{id}</span>}</span>
      </Chip>
    );

  // Human pins, script pins, sidebar pins (no onOpen) and pins outside the provider stay plain.
  if (human || kind === "script" || !onOpen || !card) {
    return <span className={className}>{body}</span>;
  }

  const isOpen = card.openId === id && card.opener === me;
  const onOpenChange = (open: boolean) => (open ? onOpen(id, me) : card.close());

  if (mode === "phone") {
    return (
      <Drawer.Root isOpen={isOpen} onOpenChange={onOpenChange}>
        <Drawer.Trigger
          aria-label={`Open ${label} card`}
          className={`${HIT} h-auto min-w-0 shrink justify-start rounded-full bg-transparent p-0 data-[hovered]:bg-transparent ${className ?? ""}`}
        >
          {body}
        </Drawer.Trigger>
        <Drawer.Backdrop>
          <Drawer.Content placement="bottom">
            <Drawer.Dialog className="flex h-auto max-h-[min(88dvh,44rem)] flex-col overflow-hidden p-0">
              <Drawer.Heading className="sr-only">{label}</Drawer.Heading>
              <Drawer.Body className="flex min-h-0 flex-1 flex-col overflow-hidden p-0">
                <AgentCard id={id} close={<Drawer.CloseTrigger className="static min-h-11 min-w-11" />} />
              </Drawer.Body>
            </Drawer.Dialog>
          </Drawer.Content>
        </Drawer.Backdrop>
      </Drawer.Root>
    );
  }

  return (
    <Popover.Root isOpen={isOpen} onOpenChange={onOpenChange}>
      <Popover.Trigger
        aria-label={`Open ${label} card`}
        tabIndex={0}
        className={`inline-flex ${HIT} max-w-full shrink items-center justify-center rounded-full ${className ?? ""}`}
      >
        {body}
      </Popover.Trigger>
      <Popover.Content
        placement={placement}
        shouldFlip
        containerPadding={12}
        className="overflow-hidden p-0"
      >
        <Popover.Dialog
          aria-label={`${label} card`}
          className="flex h-auto max-h-[inherit] w-96 max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden p-0"
        >
          <div className="flex min-h-0 max-h-[min(32rem,calc(100dvh-1.5rem))] flex-col overflow-hidden">
            <AgentCard id={id} />
          </div>
        </Popover.Dialog>
      </Popover.Content>
    </Popover.Root>
  );
}

export type DotTone = "live" | "paused" | "gone" | "accent" | "working" | "idle" | "unknown";

const TONE: Record<DotTone, string> = {
  live: "bg-success",
  paused: "bg-warning",
  gone: "bg-muted",
  accent: "bg-accent",
  working: "bg-success",
  idle: "border border-foreground bg-transparent",
  unknown: "bg-success",
};
const SIZE = { xs: "size-1.5", sm: "size-2", md: "size-2.5" } as const;

// No HeroUI component is this small, so the one hand-rolled decoration lives here and only here.
export function Dot({ tone, size = "xs" }: { tone: DotTone; size?: keyof typeof SIZE }) {
  return <span aria-hidden className={`${SIZE[size]} shrink-0 rounded-full ${TONE[tone]}`} />;
}

// A menu entry: a plain action, a sectioned group, or a submenu (the chevron comes with it).
export type MenuEntry = {
  id: string;
  label: string;
  danger?: boolean;
  disabled?: boolean;
  description?: string;
  section?: string;
  submenu?: MenuEntry[];
};

function groups(items: MenuEntry[]): { section?: string; items: MenuEntry[] }[] {
  const out: { section?: string; items: MenuEntry[] }[] = [];
  for (const item of items) {
    const last = out[out.length - 1];
    if (last && last.section === item.section) last.items.push(item);
    else out.push({ section: item.section, items: [item] });
  }
  // Destructive actions sit last inside their group (A4).
  for (const g of out) g.items.sort((a, b) => Number(!!a.danger) - Number(!!b.danger));
  return out;
}

function MenuItems({ items, onAction }: { items: MenuEntry[]; onAction: (id: string) => void }) {
  return (
    <>
      {groups(items).map((g, gi) => [
        gi > 0 ? <Separator key={`sep-${gi}`} className="my-1" /> : null,
        g.section ? (
          <Dropdown.Section key={`sec-${gi}`}>
            <Header>{g.section}</Header>
            {g.items.map((i) => (
              <Entry key={i.id} entry={i} onAction={onAction} />
            ))}
          </Dropdown.Section>
        ) : (
          g.items.map((i) => <Entry key={i.id} entry={i} onAction={onAction} />)
        ),
      ])}
    </>
  );
}

function Entry({ entry, onAction }: { entry: MenuEntry; onAction: (id: string) => void }) {
  const content = (
    <>
      <Label>{entry.label}</Label>
      {entry.description && <Description>{entry.description}</Description>}
    </>
  );
  if (entry.submenu?.length) {
    return (
      <Dropdown.SubmenuTrigger>
        <Dropdown.Item
          id={entry.id}
          textValue={entry.label}
          variant={entry.danger ? "danger" : "default"}
          isDisabled={entry.disabled}
        >
          {content}
          <Dropdown.SubmenuIndicator />
        </Dropdown.Item>
        <Dropdown.Popover>
          <Dropdown.Menu
            aria-label={entry.label}
            disabledKeys={entry.submenu.filter((i) => i.disabled).map((i) => i.id)}
            onAction={(key) => onAction(String(key))}
          >
            <MenuItems items={entry.submenu} onAction={onAction} />
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown.SubmenuTrigger>
    );
  }
  return (
    <Dropdown.Item
      id={entry.id}
      textValue={entry.label}
      variant={entry.danger ? "danger" : "default"}
      isDisabled={entry.disabled}
    >
      {content}
    </Dropdown.Item>
  );
}

// The trigger borrows the ghost icon-button recipe so a bare RAC button still looks like a HeroUI one.
export function Menu({
  label,
  items,
  onAction,
  triggerRef,
}: {
  label: string;
  items: MenuEntry[];
  onAction: (id: string) => void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}) {
  if (!items.length) return null;
  return (
    <Dropdown>
      <Dropdown.Trigger
        ref={triggerRef}
        aria-label={label}
        // dropdown__trigger sets display:block, which drops the button's flex centering.
        className={buttonVariants({ variant: "ghost", size: "sm", isIconOnly: true, className: `inline-flex size-11 shrink-0 items-center justify-center p-0 ${HIT} desk:size-7` })}
      >
        <Ellipsis aria-hidden className="size-4" />
      </Dropdown.Trigger>
      <Dropdown.Popover placement="bottom end">
        <Dropdown.Menu
          aria-label={label}
          disabledKeys={items.filter((i) => i.disabled).map((i) => i.id)}
          onAction={(key) => onAction(String(key))}
        >
          <MenuItems items={items} onAction={onAction} />
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}
