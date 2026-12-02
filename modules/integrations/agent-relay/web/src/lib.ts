export type ChipColor = "accent" | "success" | "warning" | "danger" | "default";

export function baseName(p: string | null): string {
  if (!p) return "";
  const parts = p.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || "/";
}

export function kindColor(kind: string): ChipColor {
  switch (kind) {
    case "human":
      return "accent";
    case "claude":
      return "warning";
    case "pi":
      return "success";
    case "agy":
      return "danger";
    case "opencode":
      return "accent";
    default:
      return "default";
  }
}

export function clock(ts?: string): string {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

// Core names a dm file by its sorted ids, so the thread key and the query agree.
export function threadKey(gid: string, ids: string[]): string {
  return `${gid}:${[...ids].sort().join("-")}`;
}

// The user shares a pair file with a lone agent; two or more agents name their own thread.
export function dmQuery(humanId: string, ids: string[]): string[] {
  return ids.length === 1 ? [humanId, ids[0]] : [...ids].sort();
}
