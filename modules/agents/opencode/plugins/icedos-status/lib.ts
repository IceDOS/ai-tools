// Pure helpers for icedos-status plugin: time formatting, title composition, glyph selection.
import { execFile } from "node:child_process";
import { closeSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from "node:fs";

export const DEFAULT_IDLE_GLYPH = "◫";
export const DEFAULT_WORKING_GLYPHS = ["◰", "◳", "◲", "◱"];
export const DEFAULT_FALLBACK_TITLE = "OpenCode";

export interface RunningTool {
  id: string;
  tool: string;
  sessionID: string;
  start: number;
}

export interface ToolTrackerState {
  names: Record<string, string>;
  toolSession: Record<string, string>;
  running: Record<string, RunningTool>;
}

export function createToolTracker(): ToolTrackerState {
  return { names: {}, toolSession: {}, running: {} };
}

export function recordToolName(
  state: ToolTrackerState,
  id: string,
  name: string,
  sessionID?: string,
): void {
  state.names[id] = name;
  if (sessionID) state.toolSession[id] = sessionID;
}

export function startTool(
  state: ToolTrackerState,
  id: string,
  sessionID: string,
  now = Date.now(),
): RunningTool {
  const toolName = state.names[id] || "tool";
  state.toolSession[id] = sessionID;
  const tool: RunningTool = { id, tool: toolName, sessionID, start: now };
  state.running[id] = tool;
  return tool;
}

export function finishTool(state: ToolTrackerState, id: string): void {
  delete state.running[id];
  delete state.names[id];
  delete state.toolSession[id];
}

export function clearExecutionTools(state: ToolTrackerState, sessionID: string): void {
  for (const [id, tool] of Object.entries(state.running)) {
    if (tool.sessionID === sessionID) {
      delete state.running[id];
      delete state.names[id];
      delete state.toolSession[id];
    }
  }
  for (const [id, sid] of Object.entries(state.toolSession)) {
    if (sid === sessionID) {
      delete state.names[id];
      delete state.toolSession[id];
    }
  }
}

export function getOldestRunningTool(
  state: ToolTrackerState,
  sessionID?: string,
): RunningTool | undefined {
  const list = Object.values(state.running).filter((t) => !sessionID || t.sessionID === sessionID);
  if (list.length === 0) return undefined;
  return list.reduce((oldest, cur) => (cur.start < oldest.start ? cur : oldest));
}

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  if (total < 60) return `${total}s`;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

export function formatTime(date: Date = new Date(Date.now())): string {
  let hours = date.getHours();
  const minutes = date.getMinutes();
  const period = hours >= 12 ? "PM" : "AM";
  hours = hours % 12;
  if (hours === 0) hours = 12;
  const minuteStr = minutes < 10 ? `0${minutes}` : `${minutes}`;
  return `${hours}:${minuteStr} ${period}`;
}

export function composeTurnEnd(
  elapsedSeconds: number,
  date: Date = new Date(Date.now()),
  idleGlyph = DEFAULT_IDLE_GLYPH,
): string {
  return `${idleGlyph} Worked for ${formatDuration(elapsedSeconds)} · done ${formatTime(date)}`;
}

export function formatToolDuration(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${total % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${total % 60}s`;
}

export function shortTool(name: string): string {
  return name.startsWith("mcp__") ? name.slice(name.lastIndexOf("__") + 2) : name;
}

export function composeToolTimer(tool: string, elapsedMs: number): string {
  return `⏱ ${shortTool(tool)} ${formatToolDuration(elapsedMs)}`;
}

export function stripControlChars(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");
}

export function clipTitle(text: string, max = 80): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

// A family member waiting on the user makes the title idle, even while others still run.
export function isWorking(ids: string[], running: (id: string) => boolean, waiting: (id: string) => boolean): boolean {
  return !ids.some(waiting) && ids.some(running);
}

export function pickGlyph(
  running: boolean,
  tick: number,
  idleGlyph = DEFAULT_IDLE_GLYPH,
  workingGlyphs = DEFAULT_WORKING_GLYPHS,
): string {
  if (!running || workingGlyphs.length === 0) return idleGlyph;
  return workingGlyphs[tick % workingGlyphs.length] ?? idleGlyph;
}

export function composeTitle(
  glyph: string,
  title?: string,
  fallbackOrTimer = DEFAULT_FALLBACK_TITLE,
  timer?: string,
): string {
  let fallback = DEFAULT_FALLBACK_TITLE;
  let activeTimer = timer;
  if (timer === undefined && fallbackOrTimer.startsWith("⏱")) {
    activeTimer = fallbackOrTimer;
  } else {
    fallback = fallbackOrTimer || DEFAULT_FALLBACK_TITLE;
  }
  const cleanTitle = title ? stripControlChars(title) : "";
  const effective = cleanTitle.trim().length > 0 ? cleanTitle : fallback;
  const suffix = activeTimer ? ` · ${activeTimer}` : "";
  const prefix = glyph ? `${glyph} ` : "";
  const room = 80 - prefix.length - suffix.length;
  if (room <= 0) return `${prefix}${effective}`.trim();
  const clipped = clipTitle(effective, room);
  return `${prefix}${clipped}${suffix}`.trim();
}

export function withRelay(title: string, relayId?: string): string {
  return relayId ? `${relayId} · ${title}` : title;
}

// Status row from the VPN rotation service's state file, as pi's vpn-row shows it.
export function composeVpnRow(s: any, nowSec: number): string | undefined {
  if (!s || typeof s !== "object") return undefined;
  if (s.rotating) return `vpn rotating${s.model ? ` for ${s.model}` : ""}…`;
  if (s.signedOut) return "vpn signed out (run protonvpn signin)";
  // refreshIn counts from the file's write time (ms); once it runs out the row shows the live mode again.
  const left = Math.ceil((s.refreshIn ?? 0) - (nowSec - (s.at ?? 0) / 1000));
  if (s.allRateLimited && left > 0) return `vpn all rate-limited${s.model ? ` for ${s.model}` : ""} (refresh in ${left}s)`;
  if (s.mode === "tunnel") {
    const where = [s.server, s.country].filter((part) => typeof part === "string" && part !== "").join(" ");
    const ip = typeof s.egressIp === "string" && s.egressIp !== "" ? ` ${s.egressIp}` : "";
    return `vpn tunnel${where ? ` ${where}` : ""}${ip}`;
  }
  // A flagged host IP while direct means the next call will likely be rate-limited.
  const flagged = typeof s.hostIpFlaggedUntil === "number" && s.hostIpFlaggedUntil > nowSec;
  return flagged ? "vpn direct (host ip flagged)" : "vpn direct";
}

export interface RelayState {
  id: string;
  groups: string[];
  // gid -> name, only for the groups that have one.
  names?: Record<string, string>;
  peers: number;
}

// `name1,gid2` for up to two groups; past two, the first name and how many more (`name1+2`).
export function groupLabel(groups: string[], names?: Record<string, string>): string | undefined {
  const labels = groups.map((gid) => names?.[gid] || gid);
  if (labels.length === 0) return undefined;
  if (labels.length <= 2) return labels.join(",");
  return `${labels[0]}+${labels.length - 1}`;
}

// Relay row: the session's ID, its groups, then the live peers over all of them.
export function composeRelayRow(state: RelayState): string {
  const parts = [`relay ${state.id}`];
  const label = groupLabel(state.groups ?? [], state.names);
  if (label) parts.push(`g ${label}`);
  if (state.peers > 0) parts.push(`${state.peers} peer${state.peers === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

// A7 records many groups; older records carry a single `group`.
export function recordGroups(rec: any): string[] {
  const many = Array.isArray(rec?.groups) ? rec.groups.filter((g: unknown) => typeof g === "string" && g !== "") : [];
  if (many.length > 0) return many;
  return typeof rec?.group === "string" && rec.group !== "" ? [rec.group] : [];
}

// Group names live in <stateDir>/groups/<gid>.json; a missing or unnamed group shows its id.
export function groupNames(stateDir: string, groups: string[]): Record<string, string> {
  const names: Record<string, string> = {};
  for (const gid of groups) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(gid)) continue;
    try {
      const name = JSON.parse(readFileSync(`${stateDir}/groups/${gid}.json`, "utf8")).name;
      if (typeof name === "string" && name !== "") names[gid] = name;
    } catch {}
  }
  return names;
}

// A stale record can miss its group while the group file still lists the session.
export function memberGroups(stateDir: string, id: string): string[] {
  const found: string[] = [];
  let files: string[] = [];
  try {
    files = readdirSync(`${stateDir}/groups`).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return found;
  }
  for (const file of files) {
    const gid = file.slice(0, -".json".length);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(gid)) continue;
    try {
      const members = JSON.parse(readFileSync(`${stateDir}/groups/${file}`, "utf8")).members;
      if (Array.isArray(members) && members.includes(id)) found.push(gid);
    } catch {}
  }
  return found;
}

const relayAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// The relay ID agent-relay recorded for an opencode session, "" before its first model request.
export function readRelayId(root: string, sessionID: string): string {
  try {
    return String(JSON.parse(readFileSync(`${root}/opencode/roots/${sessionID}.json`, "utf8")).relayId || "");
  } catch {
    return "";
  }
}

// agent-relay keeps the caller's ID in opencode/roots/<session>.json and its group in sessions/<id>.json.
export function readRelayState(
  root: string,
  sessionID: string,
  alive: (pid: number) => boolean = relayAlive,
  stateDir?: string,
): RelayState | undefined {
  const id = readRelayId(root, sessionID);
  if (!id) return undefined;
  const records: any[] = [];
  try {
    for (const file of readdirSync(`${root}/sessions`)) {
      if (!file.endsWith(".json")) continue;
      try {
        records.push(JSON.parse(readFileSync(`${root}/sessions/${file}`, "utf8")));
      } catch {}
    }
  } catch {}
  const groups = recordGroups(records.find((r) => r?.id === id));
  // Membership outlives a stale record: the group file still lists the session.
  if (stateDir) for (const gid of memberGroups(stateDir, id)) if (!groups.includes(gid)) groups.push(gid);
  const mine = new Set(groups);
  const peers = groups.length
    ? records.filter((r) => r?.id !== id && recordGroups(r).some((g) => mine.has(g)) && alive(Number(r?.pid))).length
    : 0;
  const names = stateDir && groups.length > 0 ? groupNames(stateDir, groups) : {};
  return { id, groups, ...(Object.keys(names).length > 0 ? { names } : {}), peers };
}


export interface ChildLogInfo {
  running: boolean;
  started?: number;
  pid?: number;
}

// Parse a JSONL child log; running until rlm_child_end is logged or spawning pid died.
export function parseChildLog(
  content: string,
  isAlive?: (pid: number) => boolean,
): ChildLogInfo {
  const lines = content.split("\n");
  let started: number | undefined;
  let pid: number | undefined;
  let ended = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed);
      if (!rec || typeof rec !== "object") continue;
      if (rec.type === "rlm_child_start") {
        if (typeof rec.ts === "number") started = rec.ts;
        if (typeof rec.pid === "number") pid = rec.pid;
      } else if (rec.type === "rlm_child_end") {
        ended = true;
      }
    } catch {
      // Ignore half-written or non-JSON stream lines
    }
  }

  if (ended) {
    return { running: false, started, pid };
  }

  if (started === undefined && pid === undefined && lines.filter((l) => l.trim()).length === 0) {
    return { running: false };
  }

  if (pid !== undefined && isAlive && !isAlive(pid)) {
    return { running: false, started, pid };
  }

  return { running: true, started, pid };
}

export function composeRlmRow(
  runningCount: number,
  oldestElapsedSec?: number,
): string | undefined {
  if (runningCount <= 0) return undefined;
  if (oldestElapsedSec !== undefined && oldestElapsedSec >= 0) {
    return `rlm ${runningCount} running (${formatDuration(oldestElapsedSec)})`;
  }
  return `rlm ${runningCount} running`;
}

export function parseRlmChildrenRow(
  logs: string[],
  nowSec: number = Date.now() / 1000,
  isAlive?: (pid: number) => boolean,
): string | undefined {
  let runningCount = 0;
  let oldestStart: number | undefined;

  for (const log of logs) {
    const info = parseChildLog(log, isAlive);
    if (info.running) {
      runningCount++;
      if (info.started !== undefined) {
        if (oldestStart === undefined || info.started < oldestStart) {
          oldestStart = info.started;
        }
      }
    }
  }

  if (runningCount === 0) return undefined;
  const elapsed = oldestStart !== undefined ? Math.max(0, Math.floor(nowSec - oldestStart)) : undefined;
  return composeRlmRow(runningCount, elapsed);
}



// Bounded read for child logs: read first line (start record, capped at 64 KB) and last 4 KB (end record).
export function readChildLogSample(file: string): string {
  try {
    const fd = openSync(file, "r");
    try {
      const stat = fstatSync(fd);
      if (stat.size === 0) return "";
      if (stat.size <= 8192) {
        const buf = Buffer.alloc(stat.size);
        readSync(fd, buf, 0, stat.size, 0);
        return buf.toString("utf8");
      }
      // Read first line in chunks until newline, capped at 64 KB
      let firstLine = "";
      let pos = 0;
      const chunkSize = 4096;
      const maxHead = Math.min(stat.size, 65536);
      const chunk = Buffer.alloc(chunkSize);
      while (pos < maxHead) {
        const toRead = Math.min(chunkSize, maxHead - pos);
        const n = readSync(fd, chunk, 0, toRead, pos);
        if (n === 0) break;
        const str = chunk.toString("utf8", 0, n);
        const nl = str.indexOf("\n");
        if (nl !== -1) {
          firstLine += str.slice(0, nl + 1);
          break;
        }
        firstLine += str;
        pos += n;
      }
      if (!firstLine.endsWith("\n") && firstLine.length > 0) {
        firstLine += "\n";
      }
      // Read last 4 KB for rlm_child_end
      const tailSize = Math.min(4096, stat.size);
      const tailBuf = Buffer.alloc(tailSize);
      const tailBytes = readSync(fd, tailBuf, 0, tailSize, stat.size - tailSize);
      const tail = tailBuf.toString("utf8", 0, tailBytes);
      return firstLine + tail;
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}


// Update running tool name from nested CodeMode calls in session.tool.progress.
export function updateToolProgress(
  state: ToolTrackerState,
  id: string,
  metadata?: any,
): void {
  if (!metadata || typeof metadata !== "object") return;
  const calls = Array.isArray(metadata.toolCalls) ? metadata.toolCalls : undefined;
  if (calls && calls.length > 0) {
    const runningNested = [...calls].reverse().find((c) => c && c.status === "running");
    if (runningNested && typeof runningNested.tool === "string" && runningNested.tool) {
      if (state.running[id]) {
        state.running[id].tool = runningNested.tool;
      } else {
        state.names[id] = runningNested.tool;
      }
      return;
    }
  }
  if (state.running[id]) {
    state.running[id].tool = state.names[id] || "tool";
  }
}

// A reply like "yes" or "continue" keeps the topic the session already has.
export const MIN_PROMPT_CHARS = 12;
const OPENCODE_FALLBACK_TITLE = /^(New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function isFallbackTitle(title?: string): boolean {
  return !title || OPENCODE_FALLBACK_TITLE.test(title);
}

export interface TopicState {
  topics: Record<string, string>;
  // Latest request per session; a result with an older token is stale.
  pending: Record<string, number>;
  userNamed: Record<string, boolean>;
  seen: Record<string, string>;
  seq: number;
  // Where topics outlive the TUI, one file per session; empty keeps them in memory only.
  dir: string;
}

export function createTopicState(dir = ""): TopicState {
  return { topics: {}, pending: {}, userNamed: {}, seen: {}, seq: 0, dir };
}

function saveTopic(state: TopicState, sessionID: string): void {
  if (!state.dir) return;
  try {
    mkdirSync(state.dir, { recursive: true, mode: 0o700 });
    writeFileSync(
      `${state.dir}/${sessionID}.json`,
      JSON.stringify({
        topic: state.topics[sessionID],
        userNamed: state.userNamed[sessionID],
        title: state.seen[sessionID],
      }),
    );
  } catch {}
}

function restoreTopic(state: TopicState, sessionID: string, title: string): void {
  if (!state.dir) return;
  try {
    const saved = JSON.parse(readFileSync(`${state.dir}/${sessionID}.json`, "utf8"));
    // The title changed while no TUI watched: past OpenCode's own fallback, only the user does that.
    const renamed = !isFallbackTitle(saved.title) && saved.title !== title;
    if (saved.userNamed === true || renamed) state.userNamed[sessionID] = true;
    if (typeof saved.topic === "string" && saved.topic) state.topics[sessionID] ??= saved.topic;
  } catch {}
}

export type TitleRunner = (args: string[], prompt: string) => Promise<string | undefined>;

// agent-title reads the prompt on stdin and prints the title, or exits 1 with none.
// Above agent-title's own 90s deadline, so it kills pi itself instead of being killed and orphaning pi.
export function runAgentTitle(command: string, timeoutMs = 100_000): TitleRunner {
  return (args, prompt) =>
    new Promise((resolve) => {
      const child = execFile(command, args, { timeout: timeoutMs }, (err, stdout) => {
        resolve((err ? "" : stdout.trim().split("\n")[0]?.trim()) || undefined);
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(prompt);
    });
}

// The prompt text of an inbox item: typed prompts and agent-relay messages, as pi titles both.
export function inboxPromptText(item: any): string {
  if (item?.type === "user") return String(item.payload?.text ?? "");
  if (item?.type === "synthetic" && item.payload?.description === "agent-relay") return String(item.payload.text ?? "");
  return "";
}

// Resolves true when a new topic landed. A late result for an older prompt is dropped.
export async function requestTopic(
  state: TopicState,
  sessionID: string,
  prompt: string,
  run: TitleRunner,
): Promise<boolean> {
  if (state.userNamed[sessionID] || !prompt.trim()) return false;
  const current = state.topics[sessionID];
  if (current && prompt.trim().length < MIN_PROMPT_CHARS) return false;
  const token = ++state.seq;
  state.pending[sessionID] = token;
  const title = await run(current ? ["--current", current] : [], prompt).catch(() => undefined);
  if (state.pending[sessionID] !== token) return false;
  delete state.pending[sessionID];
  if (!title || state.userNamed[sessionID]) return false;
  state.topics[sessionID] = title;
  saveTopic(state, sessionID);
  return true;
}

// The title the session had when this TUI first saw it.
export function noteTitle(state: TopicState, sessionID: string, title?: string): void {
  if (!title || state.seen[sessionID] !== undefined) return;
  restoreTopic(state, sessionID, title);
  state.seen[sessionID] = title;
}

// OpenCode titles a session once, from its fallback; a rename of a real title is the user's.
export function noteRename(state: TopicState, sessionID: string, title: string): void {
  const prev = state.seen[sessionID];
  if (!isFallbackTitle(prev) && prev !== title) state.userNamed[sessionID] = true;
  state.seen[sessionID] = title;
  if (state.userNamed[sessionID] || state.topics[sessionID]) saveTopic(state, sessionID);
}

// A user-set name wins, then the generated topic, then OpenCode's own title.
export function sessionTitle(state: TopicState, sessionID: string, ownTitle?: string): string {
  if (state.userNamed[sessionID] && ownTitle) return ownTitle;
  return state.topics[sessionID] || (isFallbackTitle(ownTitle) ? DEFAULT_FALLBACK_TITLE : ownTitle!);
}
