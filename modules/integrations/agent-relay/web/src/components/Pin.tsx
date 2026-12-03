import { Dropdown } from "@heroui/react";

// Literal class strings so Tailwind keeps them; the color follows the id, so a renamed agent keeps its color.
const PALETTE = [
  "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  "bg-rose-500/15 text-rose-700 dark:text-rose-300",
  "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  "bg-teal-500/15 text-teal-700 dark:text-teal-300",
  "bg-orange-500/15 text-orange-700 dark:text-orange-300",
  "bg-fuchsia-500/15 text-fuchsia-700 dark:text-fuchsia-300",
];

export function tint(id: string): string {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

export function Pin({ id, name, human }: { id: string; name?: string | null; human?: boolean }) {
  const cls = human ? "bg-accent text-accent-foreground" : tint(id);
  return (
    <span title={id} className={`inline-flex max-w-full shrink-0 items-center truncate rounded-md px-1.5 py-px text-xs font-medium ${cls}`}>
      {human ? "you" : name || <span className="font-mono">{id}</span>}
    </span>
  );
}

export type MenuEntry = { id: string; label: string; danger?: boolean; disabled?: boolean };

export function Menu({ label, items, onAction }: { label: string; items: MenuEntry[]; onAction: (id: string) => void }) {
  return (
    <Dropdown>
      <Dropdown.Trigger aria-label={label} className="rounded-md px-1.5 leading-5 text-muted hover:bg-default-hover hover:text-foreground">
        ⋯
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
