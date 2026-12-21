const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");
const crypto = process.getBuiltinModule("node:crypto") as typeof import("node:crypto");

type Env = Record<string, string | undefined>;

export interface ToolRecord {
  tool: string;
  start_ts: number;
  id?: string;
  detail?: string;
  pid?: number;
}

export interface LiveRecord {
  model?: string;
  provider?: string;
  contextPct?: number;
  effort?: string;
  ts: number;
}

function stateDir(env: Env): string {
  if (env.AGENT_TITLE_STATE_DIR) return env.AGENT_TITLE_STATE_DIR;
  const base = env.XDG_RUNTIME_DIR || `/tmp/antigravity-title-${process.getuid?.() ?? 0}`;
  return path.join(base, "antigravity-title");
}

// Same sanitize rule as agents/lib/terminal-title/tool_state.py, so a session finds the file either writes.
export function toolPath(session: string, env: Env = process.env): string | undefined {
  const name = (session ?? "").replace(/[^A-Za-z0-9_.-]/g, "_");
  if (!name) return undefined;
  return path.join(stateDir(env), "tools", `${name}.json`);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as { code?: string }).code !== "EPERM") return false;
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    return state !== "Z";
  } catch {
    return true;
  }
}

function atomicWrite(file: string, data: unknown): void {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.mkdirSync(path.dirname(tmp), { recursive: true, mode: 0o700 });
  fs.writeFileSync(tmp, typeof data === "string" ? data : JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readTool(session: string, env: Env = process.env): ToolRecord | undefined {
  const file = toolPath(session, env);
  if (!file) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.tool !== "string" || !rec.tool) return undefined;
  if (typeof rec.start_ts !== "number" || !Number.isFinite(rec.start_ts)) return undefined;
  if (typeof rec.pid === "number" && Number.isInteger(rec.pid) && !pidAlive(rec.pid)) {
    try {
      fs.rmSync(file, { force: true });
    } catch {}
    return undefined;
  }
  return rec as unknown as ToolRecord;
}

export function saveTool(session: string, rec: ToolRecord, env: Env = process.env): void {
  const file = toolPath(session, env);
  if (!file || !rec.tool) return;
  atomicWrite(file, rec);
}

export function clearTool(session: string, id?: string, env: Env = process.env): void {
  const file = toolPath(session, env);
  if (!file) return;
  if (id) {
    const rec = readTool(session, env);
    if (rec && rec.id !== undefined && rec.id !== id) return;
  }
  try {
    fs.rmSync(file, { force: true });
  } catch {}
}

export function livePath(root: string, id: string): string {
  return path.join(`${root}-live`, `${id}.json`);
}

export function readLive(root: string, id: string): LiveRecord | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(livePath(root, id), "utf8"));
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.ts !== "number" || !Number.isFinite(r.ts)) return undefined;
  const out: LiveRecord = { ts: r.ts };
  if (typeof r.model === "string") out.model = r.model;
  if (typeof r.provider === "string") out.provider = r.provider;
  if (typeof r.contextPct === "number" && Number.isFinite(r.contextPct)) out.contextPct = r.contextPct;
  if (typeof r.effort === "string") out.effort = r.effort;
  return out;
}

const roundPct = (v: number | undefined): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? Math.round(v) : undefined;

export function writeLive(root: string, id: string, rec: Omit<LiveRecord, "ts">): void {
  const pct = roundPct(rec.contextPct);
  const cur = readLive(root, id);
  if (cur && cur.model === rec.model && cur.provider === rec.provider && roundPct(cur.contextPct) === pct && cur.effort === rec.effort) return;
  const next: LiveRecord = {
    ...(rec.model !== undefined ? { model: rec.model } : {}),
    ...(rec.provider !== undefined ? { provider: rec.provider } : {}),
    ...(pct !== undefined ? { contextPct: pct } : {}),
    ...(rec.effort !== undefined ? { effort: rec.effort } : {}),
    ts: Date.now(),
  };
  atomicWrite(livePath(root, id), next);
}

export function dropLive(root: string, id: string): void {
  try {
    fs.rmSync(livePath(root, id), { force: true });
  } catch {}
}

// Tool cards get a short label only: commands, prompts and MCP arguments never leave the tool.
export function detailFor(
  tool: string,
  args: unknown,
  described: Record<string, string>,
  files: Record<string, string>,
): string | undefined {
  if (typeof tool !== "string" || !tool || !args || typeof args !== "object") return undefined;
  const input = args as Record<string, unknown>;
  const oneLine = (value: unknown): string | undefined => {
    if (typeof value !== "string") return undefined;
    const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
    return text ? text.slice(0, 80) : undefined;
  };
  const describedKey = described[tool];
  if (describedKey) return oneLine(input[describedKey]);
  const fileKey = files[tool];
  if (fileKey && typeof input[fileKey] === "string") return oneLine(path.basename(input[fileKey] as string));
  return undefined;
}

export function parseAccounts(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const part of raw.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const provider = part.slice(0, eq).trim();
    const tag = part.slice(eq + 1).trim();
    if (provider && tag) out[provider] = tag;
  }
  return out;
}
