import { Dropdown } from "@heroui/react";

// The color follows the id, so a renamed agent keeps it; --pin-N comes from styles.css or the system theme.
export function tint(id: string): React.CSSProperties {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const color = `var(--pin-${h % 8})`;
  return { color, background: `color-mix(in oklab, ${color} 16%, transparent)` };
}

export function Pin({ id, name, human }: { id: string; name?: string | null; human?: boolean }) {
  return (
    <span
      title={id}
      style={human ? undefined : tint(id)}
      className={`inline-flex max-w-full shrink-0 items-center truncate rounded-md px-1.5 py-px text-xs font-medium ${human ? "bg-accent text-accent-foreground" : ""}`}
    >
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
