import { RELAY_PREFIX, Relay, ancestors, formatMessage, pidAlive, type Message } from "./core.ts";
import { agentCwd, agentPid } from "./mcp-server.ts";
import { nudgeDue } from "./owed.ts";
import { owedReminder } from "./tools.ts";

const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");

// A model reads a bare relay dump as an incident and investigates, so injected batches carry this.
export const CONTINUE_HINT =
  "New agent-relay messages from peer agents (not an error, not from the user). Read them and answer with relay_send:";

// Longer than one API call may take, short enough that a dead watcher's batch reaches the next step.
const WAKE_MS = 10_000;

export function runHook(
  event: string,
  stdin: string,
  relay: Relay,
  pid: number,
  env: Record<string, string | undefined>,
  cwdOf: (pid: number) => string = agentCwd,
): string {
  // An agent can run inside another (claude in a pi bash tool), so only this hook's own kind counts.
  let rec = relay.findByPid(ancestors(pid), [event.startsWith("agy") ? "agy" : "claude"]);
  // /resume keeps the MCP server running, so the hook's session_id is the only sign of the switch.
  const followClaude = (payload: { session_id?: unknown } | undefined): string => {
    if (!rec || typeof payload?.session_id !== "string" || !payload.session_id) return "";
    const before = rec.id;
    const next = relay.register({ kind: "claude", pid: rec.pid, cwd: rec.cwd, session: payload.session_id });
    rec = next;
    return next.id === before ? "" : `agent-relay: this conversation's relay ID is ${next.id} (was ${before}).\n`;
  };
  switch (event) {
    case "claude-session-start": {
      try {
        return followClaude(JSON.parse(stdin));
      } catch {
        return "";
      }
    }
    case "claude-prompt": {
      if (!rec) return "";
      let text = "";
      let note = "";
      try {
        const payload = JSON.parse(stdin);
        text = typeof payload?.prompt === "string" ? payload.prompt : stdin;
        note = followClaude(payload);
      } catch {
        text = stdin;
      }
      try {
        relay.setBusy(rec!.id, true);
      } catch {}
      const isRelay = text.includes(RELAY_PREFIX) || /<channel\b/i.test(text);
      if (!isRelay) relay.markHuman(rec!.id);
      // UserPromptSubmit adds plain stdout to Claude's context, so the owed list rides along here.
      const owed = owedReminder(relay, rec!.id);
      return note + (owed ? `${owed}\n` : "");
    }
    case "claude-stop": {
      if (!rec) return "";
      const due = nudgeDue(relay, rec.id, (rec.agent?.nudged as string[] | undefined) ?? []);
      if (!due) {
        try {
          relay.setBusy(rec.id, false);
        } catch {}
        return "";
      }
      relay.updateAgent(rec.id, { nudged: due.ids });
      // Claude Code blocks a stop with this shape and hands the reason back to the model.
      return JSON.stringify({ decision: "block", reason: due.text });
    }
    case "claude-stop-failure":
    case "claude-interrupt": {
      try {
        followClaude(JSON.parse(stdin));
      } catch {}
      if (rec) {
        try {
          relay.setBusy(rec.id, false);
        } catch {}
      }
      return "";
    }
    case "agy-session-start": {
      let conversationId: string | undefined;
      try {
        const payload = JSON.parse(stdin);
        if (typeof payload?.conversationId === "string" && payload.conversationId) {
          conversationId = payload.conversationId;
        }
      } catch {}
      // A new session is idle by definition: the last turn may have ended without its Stop hook.
      relay.register({
        kind: "agy",
        pid,
        cwd: cwdOf(pid),
        id: env.AGENT_RELAY_ID,
        ...(conversationId ? { session: conversationId } : {}),
        agent: { busy: false, busyAt: Date.now(), pendingIds: [], awaitingRead: [] },
      });
      return "{}";
    }
    case "agy-pre-invocation": {
      let text = "";
      let conversationId: string | undefined;
      try {
        const payload = JSON.parse(stdin);
        text = typeof payload?.lastUserInput === "string" ? payload.lastUserInput : stdin;
        if (typeof payload?.conversationId === "string" && payload.conversationId) {
          conversationId = payload.conversationId;
        }
      } catch {
        text = stdin;
      }
      // A conversation switch moves this agy to that conversation's pinned ID and group.
      if (conversationId && rec?.session !== conversationId) {
        rec = relay.register({ kind: "agy", pid: rec?.pid ?? pid, cwd: rec?.cwd ?? cwdOf(pid), id: env.AGENT_RELAY_ID, session: conversationId });
      }
      if (!rec) return "{}";
      // Patches merge under the record lock, so the watcher's own fields survive a hook write.
      const agent: Record<string, unknown> = { busy: true, busyAt: Date.now() };
      // PreInvocation proves agy took the continue agy-stop asked for, so those messages landed.
      const ack = (rec.agent?.pendingIds as string[] | undefined) ?? [];
      const seen: Message[] = ack.length ? [] : ((rec.agent?.awaitingRead as Message[] | undefined) ?? []);
      if (ack.length) {
        for (const m of relay.pending(rec.id)) if (ack.includes(m.id)) { relay.delivered(m); seen.push({ ...m, text: "" }); }
        agent.pendingIds = [];
      }
      // PreInvocation fires before every model step, so mail lands after each tool call, not after the turn.
      // What the watcher is sending through agy's API never shows up in lastUserInput; it claims that batch itself.
      const wakeAt = rec.agent?.wakeAt;
      const wake = typeof wakeAt === "number" && Date.now() - wakeAt < WAKE_MS ? ((rec.agent?.wakeIds as string[] | undefined) ?? []) : [];
      if (wake.length) agent.wakeIds = [];
      const fresh = relay.pending(rec.id).filter((m) => !wake.includes(m.id) && relay.delivered(m));
      for (const m of fresh) seen.push({ ...m, text: "" }); // read() only needs the refs; keep the record small
      // The watcher claims after its paste returns, so a batch it just pasted can still be pending here.
      const batch = fresh.filter((m) => !(m.short && text.includes(`msg ${m.short}`)));
      agent.awaitingRead = seen;
      // A relay batch header and a wrapped Stop reason both sit in the middle of the text, not the front.
      const isRelay = wake.length > 0 || text.includes(RELAY_PREFIX) || /<channel\b/i.test(text);
      if (text !== rec.agent?.lastInput) {
        if (!isRelay) relay.markHuman(rec.id);
        agent.lastInput = text;
      }
      relay.updateAgent(rec.id, agent);
      const owed = owedReminder(relay, rec!.id);
      if (!batch.length) {
        return owed ? JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: owed } }] }) : "{}";
      }
      const injected = [owed, `${CONTINUE_HINT}\n\n${batch.map(formatMessage).join("\n\n")}`].filter(Boolean).join("\n\n");
      return JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: injected } }] });
    }
    case "agy-stop": {
      if (!rec) return "{}";
      const seen = (rec.agent?.awaitingRead as Message[] | undefined) ?? [];
      for (const m of seen) relay.read(m); // the turn that saw them ended
      const batch = relay.pending(rec.id);
      const agent: Record<string, unknown> = { busy: false, busyAt: Date.now(), pendingIds: [], awaitingRead: [] };
      if (!batch.length) {
        const due = nudgeDue(relay, rec.id, (rec.agent?.nudged as string[] | undefined) ?? []);
        if (due) agent.nudged = due.ids;
        relay.updateAgent(rec.id, agent);
        // agy's Stop honours decision continue, the shape the batch path below already uses.
        return due ? JSON.stringify({ decision: "continue", reason: due.text }) : "{}";
      }
      // A live watcher sends the batch as a new turn.
      const watcher = rec.agent?.watcher;
      if (typeof watcher === "number" && pidAlive(watcher)) {
        relay.updateAgent(rec.id, agent);
        return "{}";
      }
      // Keep the files until a PreInvocation acks them: a repeat beats a lost message.
      agent.pendingIds = batch.map((m) => m.id);
      agent.pendingAt = Date.now();
      relay.updateAgent(rec.id, agent);
      return JSON.stringify({ decision: "continue", reason: `${CONTINUE_HINT}\n\n${batch.map(formatMessage).join("\n\n")}` });
    }
    default:
      return "";
  }
}

if (import.meta.main) {
  const event = process.argv[2] ?? "";
  let stdin = "";
  try {
    stdin = fs.readFileSync(0, "utf8");
  } catch {}
  const kind = event.startsWith("agy") ? "agy" : "claude";
  try {
    process.stdout.write(runHook(event, stdin, new Relay(), agentPid(kind), process.env));
  } catch (e) {
    process.stderr.write(`agent-relay hook: ${(e as Error).message}\n`);
  }
}
