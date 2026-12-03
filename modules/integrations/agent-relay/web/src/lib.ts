export function baseName(p: string | null): string {
  if (!p) return "";
  const parts = p.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || "/";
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

export function channelKey(gid: string, name: string): string {
  return `${gid}#${name}`;
}

// An attachment rides in the message text as one line holding its absolute path, so agents read it directly.
const ATTACH_RE = /^\[(image|file): (\/.*\/uploads\/([0-9a-f]{16})\/([^/\]]+))\]$/;

export function attachLine(kind: "image" | "file", path: string): string {
  return `[${kind}: ${path}]`;
}

export type TextPart = { text: string } | { image: boolean; name: string; url: string };

export function splitAttachments(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let buf: string[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(ATTACH_RE);
    if (!m) {
      buf.push(line);
      continue;
    }
    if (buf.join("\n").trim()) parts.push({ text: buf.join("\n").trim() });
    buf = [];
    parts.push({ image: m[1] === "image", name: m[4], url: `/api/uploads/${m[3]}/${encodeURIComponent(m[4])}` });
  }
  if (buf.join("\n").trim()) parts.push({ text: buf.join("\n").trim() });
  return parts;
}
