import { Relay, formatMessage, readConfig, type Message, type Watcher } from "./core.ts";
import { INSTRUCTIONS, TOOLS, owedReminder, peersText, runTool } from "./tools.ts";
import { nudgeDue } from "./owed.ts";
import { clearTool, detailFor, parseAccounts, saveTool, writeLive } from "./live.ts";

// pi cannot remove a queued follow-up, so a batch counts as delivered only when its message reaches a run.
const ACK_MS = 5000;
// A dead model would eat a batch per flush, so a failed run holds mail until a probe finds a live model.
const PROBE_MS = 60_000;
const PROBE_MAX_MS = 600_000;
// pi defers a send made while agent_settled handlers run (pi-rlm's refine() can take minutes) without telling us.
const SETTLE_MAX_MS = 600_000;

type Clock = { setTimeout: (fn: () => void, ms: number) => any; clearTimeout: (h: any) => void };

// The nudge run carries the reminder as its own message, so appending it again would show it twice.
function lastTurn(payload: unknown): string {
  const r = payload as { messages?: unknown[]; input?: unknown[] } | undefined;
  const last = (Array.isArray(r?.messages) ? r.messages : Array.isArray(r?.input) ? r.input : []).at(-1) as
    | { content?: unknown }
    | undefined;
  const c = last?.content;
  return typeof c === "string" ? c : Array.isArray(c) ? c.map((part: any) => part?.text ?? "").join("\n") : "";
}

// Appends text to the request's last turn without breaking role alternation.
function inject(payload: unknown, text: string): Record<string, unknown> | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const record = payload as Record<string, unknown>;
  if (Array.isArray(record.messages)) {
    const messages = [...record.messages] as Array<Record<string, unknown>>;
    const last = messages.at(-1);
    // Anthropic tool results arrive as a user turn, which must not be followed by another one.
    if (last?.role === "user" && Array.isArray(last.content)) {
      messages[messages.length - 1] = { ...last, content: [...last.content, { type: "text", text }] };
    } else {
      messages.push({ role: "user", content: text });
    }
    return { ...record, messages };
  }
  if (Array.isArray(record.input)) {
    return { ...record, input: [...record.input, { role: "user", content: [{ type: "input_text", text }] }] };
  }
  return undefined;
}

export default function (
  pi: any,
  relayFactory: () => Relay = () => new Relay(),
  ackMs = ACK_MS,
  probeMs = PROBE_MS,
  clock: Clock = { setTimeout, clearTimeout },
) {
  let relay: Relay | undefined;
  let selfId = "";
  let watcher: Watcher | undefined;
  let lastCtx: any;
  let uiBusy = false; // ui_prompt_start/end coalesce nested dialogs into one span
  let inFlight: Message[] = [];
  let awaitingRead: Message[] = [];
  let ackTimer: any;
  let errored = false; // last assistant message of the current run ended in an error
  // From a turn's first tool start to its turn_end: a steer sent then reaches the model right after the tools.
  let toolPhase = false;
  let steered = false; // inFlight went out as a steer, so it has no ack timer
  let settling = false; // agent_end to agent_start: a send now may sit in pi's deferred queue
  let modelDown = false;
  let probing = false;
  let backoffMs = probeMs;
  let probeTimer: any;
  // Owed ids already nudged in this session, so a model that chooses not to answer cannot loop.
  let nudged: string[] = [];
  let selfSession = "";

  const DESCRIBED: Record<string, string> = { subagent: "description", task: "description" };
  const FILES: Record<string, string> = { read: "path", write: "path", edit: "path" };

  const syncLive = (ctx: any, model?: any) => {
    if (!relay || !selfId) return;
    const m = model ?? ctx?.model;
    const rec: { model?: string; provider?: string; contextPct?: number; effort?: string } = {};
    if (typeof m?.id === "string" && m.id) rec.model = m.id;
    if (typeof m?.provider === "string" && m.provider) rec.provider = m.provider;
    try {
      const effort = pi.getThinkingLevel?.();
      if (typeof effort === "string" && effort) rec.effort = effort;
    } catch {}
    try {
      const pct = ctx?.getContextUsage?.()?.percent;
      if (typeof pct === "number" && Number.isFinite(pct)) rec.contextPct = pct;
    } catch {}
    if (!Object.keys(rec).length) return;
    try {
      writeLive(relay.root, selfId, rec);
    } catch {}
  };

  const setBusy = (busy: boolean) => {
    if (!relay || !selfId) return;
    try {
      relay.setBusy(selfId, busy);
    } catch {}
  };

  // ⇄ abc12@team,g1f9 +2 (id, groups, peers): past two groups the rest are a count.
  const status = () => {
    if (!relay || !lastCtx?.hasUI) return;
    const ids = relay.groupsOf(selfId);
    const shown = ids.map((gid) => relay.group(gid)?.name ?? gid);
    const label = shown.length > 2 ? `${shown[0]}+${shown.length - 1}` : shown.join(",");
    const peers = relay.members(selfId).filter((s) => s.id !== selfId).length;
    lastCtx.ui.setStatus("relay", `⇄ ${selfId}${label ? `@${label}` : ""}${peers > 0 ? ` +${peers}` : ""}`);
  };

  const call = (name: string, args: Record<string, unknown>) => {
    if (!relay) throw new Error("agent-relay: session not started");
    const text = runTool(relay, selfId, readConfig().hopLimit, name, args);
    status();
    return { content: [{ type: "text", text }], details: {} };
  };

  // Idle mail starts a run; mid-run mail goes in only as a steer between a tool batch and the next model call.
  const idle = () => !uiBusy && (lastCtx?.isIdle?.() ?? true);

  const clearAck = () => {
    if (ackTimer !== undefined) clock.clearTimeout(ackTimer);
    ackTimer = undefined;
  };

  const clearProbe = () => {
    if (probeTimer !== undefined) clock.clearTimeout(probeTimer);
    probeTimer = undefined;
  };

  // One held batch per backoff window: probing lets the next idle flush through.
  const holdModel = () => {
    if (modelDown) backoffMs = Math.min(backoffMs * 2, PROBE_MAX_MS);
    else backoffMs = probeMs;
    modelDown = true;
    probing = false;
    clearProbe();
    probeTimer = clock.setTimeout(() => {
      probeTimer = undefined;
      probing = true;
      void watcher?.drain();
    }, backoffMs);
    probeTimer.unref?.();
  };

  const modelAlive = () => {
    modelDown = false;
    probing = false;
    backoffMs = probeMs;
    clearProbe();
  };

  // One collapsed batch per idle window. Returns false so the inbox keeps the files until ack().
  const deliver = (_m: Message): boolean => {
    if (!relay || inFlight.length) return false;
    if (modelDown && !probing) return false;
    const steer = !idle();
    // Mid-run, only between a tool batch and the next model call; a retry or backoff never sees mail.
    if (steer && (!toolPhase || errored)) return false;
    const batch = relay.pending(selfId);
    // An empty probe spends nothing, so it stays armed: the next message that arrives is the probe.
    if (!batch.length) return false;

    const head =
      batch.length > 1
        ? `${batch.length} relay messages arrived while you were busy; newest last, older ones may be outdated\n\n`
        : "";
    inFlight = batch;
    steered = steer;
    try {
      pi.sendMessage(
        { customType: "relay", content: head + batch.map(formatMessage).join("\n\n"), display: true },
        steer ? { triggerTurn: true, deliverAs: "steer" } : { triggerTurn: true },
      );
    } catch {
      inFlight = [];
      return false;
    }
    // A steer is acked when the loop injects it; an abort that clears the queue is settled in agent_settled.
    if (steer) {
      status();
      return false;
    }
    // sendMessage only reports failures through runner.emitError, so the ack comes from message_start.
    armAck(0);
    status();
    return false;
  };

  // A resend while pi still holds the deferred copy would run the same mail twice.
  const armAck = (waited: number) => {
    ackTimer = clock.setTimeout(() => {
      ackTimer = undefined;
      if (settling && waited + ackMs < SETTLE_MAX_MS) armAck(waited + ackMs);
      else inFlight = [];
    }, ackMs);
    ackTimer.unref?.();
  };

  const ack = () => {
    if (!relay || !inFlight.length) return;
    const batch = inFlight;
    inFlight = [];
    clearAck();
    for (const m of batch) relay.delivered(m);
    awaitingRead = [...awaitingRead, ...batch];
    status();
  };

  for (const t of TOOLS) {
    pi.registerTool({
      name: t.name,
      label: t.name,
      description: t.description,
      parameters: t.inputSchema,
      promptGuidelines: t.name === "relay_send" ? [INSTRUCTIONS] : undefined,
      async execute(_id: string, params: Record<string, unknown>) {
        return call(t.name, params);
      },
    });
  }

  // `/relay group ...` speaks through relay_group so the CLI and the tools share one implementation.
  const groupArgs = (rest: string[]): Record<string, unknown> => {
    const [action = "list", a, b] = rest;
    if (action === "create") return { action, name: a };
    if (action === "rename") return { action, group: a, name: b };
    if (action === "add") return { action, group: a, agent: b };
    return { action, group: a };
  };

  pi.registerCommand("relay", {
    description: "agent-relay: show ID and peers, `/relay link <id> [group]`, `/relay unlink`, `/relay group create|join|leave|rename|add|list`",
    handler: async (args: string, ctx: any) => {
      if (!relay) return;
      const [cmd, ...rest] = args.trim().split(/\s+/);
      try {
        if (cmd === "link") relay.link(selfId, rest[0] ?? "", rest[1]);
        else if (cmd === "unlink") relay.unlink(selfId);
        else if (cmd === "group") {
          ctx.ui.notify(runTool(relay, selfId, readConfig().hopLimit, "relay_group", groupArgs(rest)), "info");
          status();
          return;
        }
        ctx.ui.notify(peersText(relay, selfId), "info");
      } catch (e) {
        ctx.ui.notify(String((e as Error).message), "error");
      }
      status();
    },
  });

  pi.on("session_start", async (_e: any, ctx: any) => {
    lastCtx = ctx;
    uiBusy = false;
    nudged = [];
    relay = relayFactory();
    selfSession = ctx.sessionManager?.getSessionId?.() || "";
    const accounts = parseAccounts(process.env.AI_ACCOUNT_TAGS);
    const rec = relay.register({
      kind: "pi",
      pid: process.pid,
      cwd: ctx.sessionManager?.getCwd?.() ?? ctx.cwd ?? process.cwd(),
      id: process.env.AGENT_RELAY_ID,
      name: ctx.sessionManager?.getSessionName?.() || undefined,
      session: ctx.sessionManager?.getSessionId?.() || undefined,
      ...(Object.keys(accounts).length ? { agent: { accounts } } : {}),
    });
    selfId = rec.id;
    watcher?.close();
    watcher = relay.watch(selfId, deliver);
    status();
    syncLive(ctx);
    await watcher.drain();
  });

  // Added after pi-clm and compaction, so a summary that says "answered" cannot hide an owed reply.
  pi.on("before_provider_request", async (e: any) => {
    const text = relay ? owedReminder(relay, selfId) : undefined;
    return text && !lastTurn(e?.payload).includes(text) ? inject(e?.payload, text) : undefined;
  });

  pi.on("message_start", async (e: any) => {
    if (e?.message?.role === "custom" && e.message.customType === "relay") ack();
  });

  pi.on("message_end", async (e: any, ctx: any) => {
    lastCtx = ctx;
    syncLive(ctx);
    const m = e?.message;
    if (m?.role !== "assistant") return;
    // "aborted" is a user cancel, not an unavailable model.
    errored = m.stopReason !== "aborted" && (m.stopReason === "error" || !!m.errorMessage);
    if (!errored) modelAlive();
  });

  pi.on("tool_execution_start", async (e: any) => {
    toolPhase = true;
    if (!selfSession || typeof e?.toolName !== "string") return;
    try {
      saveTool(selfSession, {
        tool: e.toolName,
        start_ts: Date.now() / 1000,
        id: e.toolCallId,
        pid: process.pid,
        detail: detailFor(e.toolName, e.args, DESCRIBED, FILES),
      });
    } catch {}
  });

  pi.on("tool_execution_end", async (e: any) => {
    try {
      if (selfSession) clearTool(selfSession, e?.toolCallId);
    } catch {}
    await watcher?.drain();
  });

  pi.on("turn_end", async () => {
    toolPhase = false;
  });

  pi.on("agent_end", async (_e: any, ctx: any) => {
    lastCtx = ctx;
    settling = true;
    syncLive(ctx);
  });

  pi.on("agent_start", async (_e: any, ctx: any) => {
    lastCtx = ctx;
    settling = false;
    setBusy(true);
    syncLive(ctx);
  });

  pi.on("agent_settled", async (e: any, ctx: any) => {
    lastCtx = ctx;
    toolPhase = false;
    setBusy(false);
    syncLive(ctx);
    // A steer that never reached the model was dropped with the queue; the inbox still has it.
    if (steered && inFlight.length) inFlight = [];
    steered = false;
    if (relay && awaitingRead.length) {
      for (const m of awaitingRead) relay.read(m);
      awaitingRead = [];
    }
    if (errored) holdModel();
    await watcher?.drain();
    // One follow-up run per owed id; a dead model, an abort or mail already queued would waste it.
    const due = !e?.aborted && !errored && !modelDown && idle() && !inFlight.length && relay ? nudgeDue(relay, selfId, nudged) : undefined;
    if (!due) return;
    nudged = due.ids;
    pi.sendMessage({ customType: "relay", content: due.text, display: true }, { triggerTurn: true });
  });

  pi.on("model_select", async (e: any, ctx: any) => {
    lastCtx = ctx;
    syncLive(ctx, e?.model);
  });

  pi.on("thinking_level_select", async (_e: any, ctx: any) => {
    lastCtx = ctx;
    syncLive(ctx);
  });

  pi.on("ui_prompt_start", async () => {
    uiBusy = true;
  });

  pi.on("ui_prompt_end", async () => {
    uiBusy = false;
    await watcher?.drain();
  });

  pi.on("input", async (e: any) => {
    if (relay && e.source === "interactive") relay.markHuman(selfId);
  });

  pi.on("session_shutdown", async () => {
    try {
      if (selfSession) clearTool(selfSession);
    } catch {}
    selfSession = "";
    watcher?.close();
    watcher = undefined;
    clearAck();
    clearProbe();
    modelDown = false;
    probing = false;
    toolPhase = false;
    steered = false;
    settling = false;
    inFlight = [];
    awaitingRead = [];
    nudged = [];
  });
}
