import { Avatar as HeroAvatar } from "@heroui/react";
import { colorOf, Dot, type DotTone, type PinColor } from "./Pin";

export type AvatarSize = "xs" | "sm" | "md" | "lg"; // 20 / 32 / 40 / 48 px

export interface AvatarProps {
  id: string;
  name?: string | null;
  kind?: string;
  human?: boolean;
  size?: AvatarSize; // default "md"
  status?: DotTone | null;
  className?: string;
}

// Solid fills like the Pin chips, so an agent keeps its colour everywhere.
const FILL: Record<PinColor, string> = {
  accent: "bg-accent text-accent-foreground",
  success: "bg-success text-success-foreground",
  warning: "bg-warning text-warning-foreground",
  danger: "bg-danger text-danger-foreground",
  default: "bg-foreground text-background",
};

// HeroUI has sm/md/lg only; xs is a 20px override for receipt faces.
const HERO_SIZE: Record<AvatarSize, "sm" | "md" | "lg"> = { xs: "sm", sm: "sm", md: "md", lg: "lg" };
const DOT_SIZE: Record<AvatarSize, "xs" | "sm" | "md"> = { xs: "xs", sm: "xs", md: "sm", lg: "md" };

function initialsOf(id: string, name: string | null | undefined, kind: string | undefined, count: number): string {
  if (kind && !name) return kind.slice(0, count).toUpperCase();
  const raw = (name || id).trim();
  return raw.slice(0, count).toUpperCase() || "?";
}

// Presentational only: callers wrap it in their own trigger/Pin.
export function Avatar({ id, name, kind, human, size = "md", status = null, className }: AvatarProps) {
  const label = name || id;
  const color: PinColor = human ? "accent" : colorOf(id);
  return (
    <span
      className={`relative inline-flex shrink-0 ${className ?? ""}`}
      role="img"
      aria-label={status ? `${label}, ${status}` : label}
      title={label}
    >
      <HeroAvatar size={HERO_SIZE[size]} className={size === "xs" ? "size-5" : undefined}>
        <HeroAvatar.Fallback className={`uppercase ${size === "xs" ? "text-[11px]" : ""} ${FILL[color]}`}>
          {initialsOf(id, name, kind, size === "xs" ? 1 : 2)}
        </HeroAvatar.Fallback>
      </HeroAvatar>
      {status && (
        <span className="absolute -right-0.5 -bottom-0.5 inline-flex">
          <Dot tone={status} size={DOT_SIZE[size]} />
        </span>
      )}
    </span>
  );
}
