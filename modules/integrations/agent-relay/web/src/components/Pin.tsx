import { Chip, Dropdown, buttonVariants } from "@heroui/react";

// HeroUI's chip colours carry the tint: the id picks one, so a renamed agent keeps its colour.
const COLORS = ["accent", "success", "warning", "danger", "default"] as const;
export type PinColor = (typeof COLORS)[number];

export function colorOf(id: string): PinColor {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}

// A pin is a soft chip; the human is the only one wearing the accent.
export function Pin({ id, name, human }: { id: string; name?: string | null; human?: boolean }) {
  return human ? (
    <Chip size="sm" variant="primary" color="accent" className="max-w-full shrink-0">
      you
    </Chip>
  ) : (
    <Chip size="sm" variant="soft" color={colorOf(id)} className="max-w-full shrink-0" title={id}>
      <span className="truncate">{name || <span className="font-mono">{id}</span>}</span>
    </Chip>
  );
}

export type DotTone = "live" | "paused" | "gone" | "accent";

const TONE: Record<DotTone, string> = { live: "bg-success", paused: "bg-warning", gone: "bg-muted", accent: "bg-accent" };
const SIZE = { xs: "size-1.5", sm: "size-2", md: "size-2.5" } as const;

// No HeroUI component is this small, so the one hand-rolled decoration lives here and only here.
export function Dot({ tone, size = "xs" }: { tone: DotTone; size?: keyof typeof SIZE }) {
  return <span aria-hidden className={`${SIZE[size]} shrink-0 rounded-full ${TONE[tone]}`} />;
}

export type MenuEntry = { id: string; label: string; danger?: boolean; disabled?: boolean };

// The trigger borrows the ghost icon-button recipe so a bare RAC button still looks like a HeroUI one.
export function Menu({ label, items, onAction }: { label: string; items: MenuEntry[]; onAction: (id: string) => void }) {
  return (
    <Dropdown>
      <Dropdown.Trigger
        aria-label={label}
        className={buttonVariants({ variant: "ghost", size: "sm", isIconOnly: true, className: "size-6 min-h-0 min-w-0" })}
      >
        <span aria-hidden>{"\u22ef"}</span>
      </Dropdown.Trigger>
      <Dropdown.Popover placement="bottom end">
        <Dropdown.Menu
          aria-label={label}
          disabledKeys={items.filter((i) => i.disabled).map((i) => i.id)}
          onAction={(key) => onAction(String(key))}
        >
          {items.map((i) => (
            <Dropdown.Item key={i.id} id={i.id} textValue={i.label} variant={i.danger ? "danger" : "default"}>
              {i.label}
            </Dropdown.Item>
          ))}
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}
