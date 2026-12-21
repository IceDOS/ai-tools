import { test } from "node:test";
import assert from "node:assert/strict";
import ext from "../pi-extension.ts";
import { tmpRelay, tmpRoot } from "./helpers.ts";
import { readLive, readTool } from "../live.ts";
import { owedReminder } from "../tools.ts";

const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");

function fakePi() {
  const handlers: Record<string, Function[]> = {};
  const tools: Record<string, any> = {};
  const commands: Record<string, any> = {};
  const sent: any[] = [];
  const statuses: Record<string, string | undefined> = {};
  const state = { idle: true };
  const pi = {
    on: (e: string, h: Function) => (handlers[e] ??= []).push(h),
    registerTool: (t: any) => (tools[t.name] = t),
    registerCommand: (n: string, c: any) => (commands[n] = c),
    sendMessage: (m: any, o: any) => sent.push({ m, o }),
  };
  const ctx = {
    hasUI: true,
    cwd: "/proj",
    sessionManager: { getSessionName: () => "planner", getCwd: () => "/proj", getSessionId: () => "pi-session-1" },
    isIdle: () => state.idle,
    ui: { notify: () => {}, setStatus: (k: string, v?: string) => (statuses[k] = v) },
  };
  const fire = async (e: string, ev: any = {}) => {
    let out: any;
    for (const h of handlers[e] ?? []) out = await h(ev, ctx);
    return out;
  };
  return { pi, ctx, tools, commands, sent, statuses, state, fire };
}

// Virtual time: the extension only sees these timers, so a test moves them on purpose instead of sleeping.
function fakeClock() {
  let now = 0;
  let seq = 0;
  const q = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeout(fn: () => void, ms: number) {
      const id = ++seq;
      q.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(id: any) {
      if (typeof id === "number") q.delete(id);
    },
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...q.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
        if (!due.length) break;
        const [id, v] = due[0];
        q.delete(id);
        now = v.at;
        v.fn();
      }
      now = end;
    },
  };
}

async function setup(ackMs?: number, probeMs?: number, configure?: (f: ReturnType<typeof fakePi>) => void) {
  const { relay } = tmpRelay(new Set([process.pid, 200]));
  const f = fakePi();
  configure?.(f);
  const clock = fakeClock();
  ext(f.pi as any, () => relay, ackMs, probeMs, clock);
  await f.fire("session_start", {});
  const me = relay.findByPid([process.pid])!;
  const peer = relay.register({ kind: "claude", pid: 200, cwd: "/b", id: "bbbb2" });
  relay.link(me.id, "bbbb2");
  return { relay, me, peer, clock, ...f };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

// fs.watch decides when the real watcher runs, so wait for the effect rather than for a fixed delay.
async function until(cond: () => boolean, what: string, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) assert.fail(`timeout after ${timeoutMs}ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

// agent_settled is the only hook that awaits a full watcher pass, so it doubles as "drain now".
const drain = (t: Ctx) => t.fire("agent_settled");

const errMsg = (text = "429 rate limited") => ({ message: { role: "assistant", stopReason: "error", errorMessage: text } });
const okMsg = () => ({ message: { role: "assistant", stopReason: "stop" } });
const relayMsg = () => ({ message: { role: "custom", customType: "relay" } });

test("registers as pi and reports peers", async () => {
  const t = await setup();
  assert.equal(t.me.kind, "pi");
  assert.equal(t.me.name, "planner");
  // No group yet at session_start; the next tool call refreshes the bar with the group and peers.
  assert.equal(t.statuses.relay, `⇄ ${t.me.id}`);
  const peers0 = await t.tools.relay_peers.execute("1", {});
  assert.match(peers0.content[0].text, /claude bbbb2/);
  assert.equal(t.statuses.relay, `⇄ ${t.me.id}@${t.relay.get(t.me.id)!.groups![0]} +1`);
  const peers = await t.tools.relay_peers.execute("1", {});
  assert.match(peers.content[0].text, /claude bbbb2/);
  await t.fire("session_shutdown");
});

test("busy pi keeps relay messages in the inbox", async () => {
  const t = await setup();
  t.state.idle = false;
  t.relay.send(t.peer.id, t.me.id, "hello", 10);
  await drain(t);
  assert.equal(t.sent.length, 0);
  assert.equal(t.relay.pending(t.me.id).length, 1);
  await t.fire("session_shutdown");
});

test("settle injects one collapsed batch in ts order", async () => {
  const t = await setup();
  t.state.idle = false;
  t.relay.send(t.peer.id, t.me.id, "first", 10);
  t.relay.send(t.peer.id, t.me.id, "second", 10);
  await drain(t);
  assert.equal(t.sent.length, 0);

  t.state.idle = true;
  await drain(t);
  assert.equal(t.sent.length, 1);
  const text = t.sent[0].m.content as string;
  assert.match(text, /^2 relay messages arrived while you were busy/);
  assert.ok(text.indexOf("first") < text.indexOf("second"));
  assert.match(text, /\[relay from claude bbbb2/);
  assert.equal(t.sent[0].o.triggerTurn, true);
  assert.equal("deliverAs" in t.sent[0].o, false);
  await t.fire("session_shutdown");
});

test("a superseded message is never injected", async () => {
  const t = await setup();
  t.state.idle = false;
  const a = t.relay.send(t.peer.id, t.me.id, "old plan", 10).msgs[0];
  t.relay.send(t.peer.id, t.me.id, "new plan", 10, { supersedes: [a.short] });
  assert.equal(t.relay.pending(t.me.id).length, 1);

  t.state.idle = true;
  await drain(t);
  assert.equal(t.sent.length, 1);
  const text = t.sent[0].m.content as string;
  assert.doesNotMatch(text, /old plan/);
  assert.match(text, new RegExp(`replaces ${a.short}`));
  await t.fire("session_shutdown");
});

test("a drain during an unacked batch does not inject twice", async () => {
  const t = await setup();
  t.state.idle = true;
  t.relay.send(t.peer.id, t.me.id, "one", 10);
  await until(() => t.sent.length === 1, "the idle message to be injected");

  await drain(t);
  assert.equal(t.sent.length, 1);
  assert.equal(t.relay.pending(t.me.id).length, 1);

  await t.fire("message_start", relayMsg());
  assert.equal(t.relay.pending(t.me.id).length, 0);
  await drain(t);
  assert.equal(t.sent.length, 1);
  await t.fire("session_shutdown");
});

test("an unacked batch is retried at the next settle", async () => {
  const t = await setup(40);
  t.state.idle = true;
  t.relay.send(t.peer.id, t.me.id, "lost", 10);
  await until(() => t.sent.length === 1, "the first injection");
  assert.equal(t.relay.pending(t.me.id).length, 1);

  t.clock.advance(40);
  await drain(t);
  assert.equal(t.sent.length, 2);
  assert.equal(t.relay.pending(t.me.id).length, 1);
  await t.fire("session_shutdown");
});

test("a send pi defers during agent_settled is not resent while it waits", async () => {
  const t = await setup(40);
  t.state.idle = true;
  await t.fire("agent_end");
  t.relay.send(t.peer.id, t.me.id, "brief", 10);
  await until(() => t.sent.length === 1, "the deferred injection");

  // pi-rlm's refine() holds agent_settled for a minute while the watcher keeps polling.
  for (let i = 0; i < 20; i++) {
    t.clock.advance(40);
    await t.fire("tool_execution_end");
  }
  assert.equal(t.sent.length, 1);

  await t.fire("agent_start");
  await t.fire("message_start", relayMsg());
  assert.equal(t.relay.pending(t.me.id).length, 0);
  await t.fire("session_shutdown");
});

test("a delivered batch is read once its run settles", async () => {
  const t = await setup();
  t.state.idle = true;
  t.relay.send(t.peer.id, t.me.id, "hi", 10);
  await until(() => t.sent.length === 1, "the message to be injected");
  assert.equal(t.relay.pending(t.me.id).length, 1);

  await t.fire("message_start", relayMsg());
  assert.equal(t.relay.pending(t.me.id).length, 0);
  assert.equal(t.relay.status(t.peer.id)[0].state, "delivered");

  await drain(t);
  assert.equal(t.relay.status(t.peer.id)[0].state, "read");
  await t.fire("session_shutdown");
});

test("an open UI prompt holds delivery", async () => {
  const t = await setup();
  await t.fire("ui_prompt_start", {});
  t.relay.send(t.peer.id, t.me.id, "held", 10);
  await drain(t);
  assert.equal(t.sent.length, 0);
  await t.fire("ui_prompt_end", {});
  assert.equal(t.sent.length, 1);
  await t.fire("session_shutdown");
});

test("a failed run holds queued messages", async () => {
  const t = await setup(undefined, 60_000);
  t.state.idle = false;
  t.relay.send(t.peer.id, t.me.id, "hello", 10);
  await t.fire("message_end", errMsg());
  t.state.idle = true;
  await drain(t);
  assert.equal(t.sent.length, 0);
  assert.equal(t.relay.pending(t.me.id).length, 1);
  await t.fire("session_shutdown");
});

test("a live model clears the hold and the next settle flushes", async () => {
  const t = await setup(undefined, 60_000);
  t.state.idle = false;
  t.relay.send(t.peer.id, t.me.id, "hello", 10);
  await t.fire("message_end", errMsg());
  t.state.idle = true;
  await drain(t);
  assert.equal(t.sent.length, 0);

  t.state.idle = false;
  await t.fire("message_end", okMsg());
  t.state.idle = true;
  await drain(t);
  assert.equal(t.sent.length, 1);
  await t.fire("session_shutdown");
});

test("the backoff probe injects once and doubles after another failure", async () => {
  const t = await setup(undefined, 40);
  t.state.idle = false;
  t.relay.send(t.peer.id, t.me.id, "hello", 10);
  await t.fire("message_end", errMsg());
  t.state.idle = true;
  await drain(t);
  assert.equal(t.sent.length, 0);

  t.clock.advance(40);
  await until(() => t.sent.length === 1, "the probe to flush the held batch");
  await t.fire("message_start", relayMsg());

  t.relay.send(t.peer.id, t.me.id, "second", 10);
  t.state.idle = false;
  await t.fire("message_end", errMsg("still down"));
  t.state.idle = true;
  await drain(t);
  assert.equal(t.sent.length, 1, "the doubled wait has not elapsed");

  t.clock.advance(80);
  await until(() => t.sent.length === 2, "the doubled probe to flush");
  await t.fire("session_shutdown");
});

test("the auto-retry window holds messages", async () => {
  const t = await setup(undefined, 60_000);
  t.state.idle = false;
  t.relay.send(t.peer.id, t.me.id, "hello", 10);
  await t.fire("message_end", errMsg());
  await drain(t);
  assert.equal(t.sent.length, 0);
  assert.equal(t.relay.pending(t.me.id).length, 1);
  await t.fire("session_shutdown");
});

// The watcher only calls deliver when a file is there, so drive that callback directly to pin the empty-inbox branch.
test("an empty probe keeps its pass for the next message", async () => {
  const { relay } = tmpRelay(new Set([process.pid, 200]));
  let inject: ((m: any) => unknown) | undefined;
  const proxied = new Proxy(relay as any, {
    get(target: any, key: string | symbol) {
      if (key === "watch") return (_id: string, d: any) => ((inject = d), { close() {}, drain: async () => {} });
      const v = target[key as any];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const f = fakePi();
  const clock = fakeClock();
  ext(f.pi as any, () => proxied as any, undefined, 40, clock);
  await f.fire("session_start", {});
  const me = relay.findByPid([process.pid])!;
  const peer = relay.register({ kind: "claude", pid: 200, cwd: "/b", id: "bbbb2" });
  relay.link(me.id, "bbbb2");
  const probe = () => inject!({} as any);

  // a failed run holds the mail, and the first probe has nothing to carry
  f.state.idle = false;
  await f.fire("message_end", errMsg());
  f.state.idle = true;
  await f.fire("agent_settled");
  clock.advance(40);
  probe();

  relay.send(peer.id, me.id, "first", 10);
  probe();
  assert.equal(f.sent.length, 1, "the armed probe carries the next message");
  assert.match(f.sent[0].m.content, /first/);

  // that run failed too, so the next wait doubles
  await f.fire("message_start", relayMsg());
  f.state.idle = false;
  await f.fire("message_end", errMsg("still down"));
  f.state.idle = true;
  await f.fire("agent_settled");
  relay.send(peer.id, me.id, "second", 10);
  clock.advance(79);
  probe();
  assert.equal(f.sent.length, 1, "the doubled wait has not elapsed");
  clock.advance(1);
  probe();
  assert.equal(f.sent.length, 2, "the doubled wait then injects");
  await f.fire("session_shutdown");
});

test("a message that arrives during a tool call is steered in after it", async () => {
  const t = await setup();
  t.state.idle = false;
  await t.fire("message_end", okMsg());
  await t.fire("tool_execution_start");
  t.relay.send(t.peer.id, t.me.id, "mid-run", 10);
  await t.fire("tool_execution_end");
  assert.equal(t.sent.length, 1);
  assert.deepEqual(t.sent[0].o, { triggerTurn: true, deliverAs: "steer" });
  assert.match(t.sent[0].m.content, /mid-run/);
  await t.fire("turn_end");
  await t.fire("message_start", relayMsg());
  assert.equal(t.relay.pending(t.me.id).length, 0, "the loop injected it, so the inbox is clear");
  await t.fire("session_shutdown");
});

test("a message that arrives while the model streams waits for the next tool call", async () => {
  const t = await setup();
  t.state.idle = false;
  await t.fire("turn_end");
  t.relay.send(t.peer.id, t.me.id, "later", 10);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(t.sent.length, 0, "no steer outside a tool batch");
  await t.fire("message_end", okMsg());
  await t.fire("tool_execution_start");
  await t.fire("tool_execution_end");
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0].o.deliverAs, "steer");
  await t.fire("session_shutdown");
});

test("a steer dropped by an abort is offered again after the run", async () => {
  const t = await setup();
  t.state.idle = false;
  await t.fire("tool_execution_start");
  t.relay.send(t.peer.id, t.me.id, "dropped", 10);
  await t.fire("tool_execution_end");
  assert.equal(t.sent.length, 1);
  await t.fire("tool_execution_end");
  assert.equal(t.sent.length, 1, "no second steer while one is in flight");
  t.state.idle = true;
  await drain(t);
  assert.equal(t.sent.length, 2, "never acked, so the settle offers it again");
  assert.deepEqual(t.sent[1].o, { triggerTurn: true });
  await t.fire("session_shutdown");
});

test("rate-limit retries hold mail until a retry succeeds", async () => {
  const t = await setup(undefined, 60_000);
  t.state.idle = false;
  await t.fire("message_end", errMsg());
  t.relay.send(t.peer.id, t.me.id, "during backoff", 10);
  await new Promise((r) => setTimeout(r, 50));
  await t.fire("message_end", errMsg());
  assert.equal(t.sent.length, 0, "nothing reaches pi during the retries");
  // the next retry answers; the extension still waits for the run to settle or a tool batch
  await t.fire("message_end", okMsg());
  assert.equal(t.sent.length, 0);
  t.state.idle = true;
  await drain(t);
  assert.equal(t.sent.length, 1);
  assert.deepEqual(t.sent[0].o, { triggerTurn: true });
  await t.fire("session_shutdown");
});

test("after every retry fails, a held message is the probe and a good answer reopens delivery", async () => {
  const t = await setup(undefined, 60_000);
  t.state.idle = false;
  for (let i = 0; i < 4; i++) await t.fire("message_end", errMsg());
  t.relay.send(t.peer.id, t.me.id, "held", 10);
  t.state.idle = true;
  await drain(t);
  assert.equal(t.sent.length, 0, "the failed run holds the mail");
  assert.equal(t.relay.pending(t.me.id).length, 1);
  t.clock.advance(60_000);
  await until(() => t.sent.length === 1, "the probe to carry the held message");
  await t.fire("message_start", relayMsg());
  t.state.idle = false;
  await t.fire("message_end", okMsg());
  t.relay.send(t.peer.id, t.me.id, "next", 10);
  t.state.idle = true;
  await drain(t);
  assert.equal(t.sent.length, 2, "the model answered, so the next message flows at once");
  await t.fire("session_shutdown");
});

test("session_start registers with session id from sessionManager", async () => {
  const { relay } = tmpRelay(new Set([process.pid]));
  const f = fakePi();
  f.ctx.sessionManager = {
    getSessionName: () => "planner",
    getCwd: () => "/proj",
    getSessionId: () => "pi-session-abc",
  };
  ext(f.pi as any, () => relay);
  await f.fire("session_start", {});
  const me = relay.findByPid([process.pid])!;
  assert.equal(me.session, "pi-session-abc");
  assert.equal(relay.readPin("pi", "pi-session-abc"), me.id);
  await f.fire("session_shutdown");
});

// A delivered message that expects a reply is what the owed ledger holds.
function owe(relay: any, from: string, to: string, text: string): string {
  const sent = relay.send(from, to, text, 10, { expectsReply: true }).msgs[0];
  relay.delivered(relay.pending(to)[0]);
  return sent.short;
}

test("before_provider_request appends the owed reminder to the last turn", async () => {
  const t = await setup();
  const short = owe(t.relay, t.peer.id, t.me.id, "status please");
  const payload = { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] };
  const out: any = await t.fire("before_provider_request", { payload });
  assert.equal(out.messages.length, 1);
  assert.equal(out.messages[0].content[0].text, "hi");
  assert.equal(out.messages[0].content.at(-1).text, owedReminder(t.relay, t.me.id));
  assert.match(out.messages[0].content.at(-1).text, new RegExp(short));
  await t.fire("session_shutdown");
});

test("before_provider_request leaves the payload alone when nothing is owed", async () => {
  const t = await setup();
  const payload = { messages: [{ role: "user", content: "hi" }] };
  assert.equal(await t.fire("before_provider_request", { payload }), undefined);
  await t.fire("session_shutdown");
});

test("a settle nudges once per owed id", async () => {
  const t = await setup();
  const first = owe(t.relay, t.peer.id, t.me.id, "brief one");
  await drain(t);
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0].m.content, owedReminder(t.relay, t.me.id));
  assert.match(t.sent[0].m.content, new RegExp(first));
  assert.equal(t.sent[0].o.triggerTurn, true);

  await drain(t);
  assert.equal(t.sent.length, 1, "the same owed id must not nudge twice");

  // Answering settles the debt; a new one may nudge again.
  t.relay.send(t.me.id, t.peer.id, "done", 10, { inReplyTo: first });
  owe(t.relay, t.peer.id, t.me.id, "brief two");
  await drain(t);
  assert.equal(t.sent.length, 2);
  assert.match(t.sent[1].m.content, /brief two/);
  await t.fire("session_shutdown");
});

test("a nudge turn is not injected a second time", async () => {
  const t = await setup();
  owe(t.relay, t.peer.id, t.me.id, "brief");
  await drain(t);
  assert.equal(t.sent.length, 1);
  const nudge = t.sent[0].m.content as string;
  assert.equal(nudge, owedReminder(t.relay, t.me.id));

  // The nudge run's own message is the last turn: string content and text-part content both count.
  for (const content of [nudge, [{ type: "text", text: nudge }]]) {
    const payload = { messages: [{ role: "user", content }] };
    assert.equal(await t.fire("before_provider_request", { payload }), undefined);
  }
  // A turn that does not carry it still gets the reminder.
  const next = { messages: [{ role: "user", content: "go on" }] };
  const out: any = await t.fire("before_provider_request", { payload: next });
  assert.equal(out.messages.at(-1).content, owedReminder(t.relay, t.me.id));
  await t.fire("session_shutdown");
});

test("Pi agent_start and agent_settled drive busy", async () => {
  const t = await setup();
  await t.fire("agent_start");
  assert.equal(t.relay.get(t.me.id)!.agent?.busy, true);
  await t.fire("agent_settled");
  assert.equal(t.relay.get(t.me.id)!.agent?.busy, false);
  await t.fire("session_shutdown");
});

test("Pi tool records use the session ID with process.pid, details follow the allowlist, and end/shutdown clear it", async () => {
  const prevState = process.env.AGENT_TITLE_STATE_DIR;
  const stateDir = tmpRoot("relay-title-");
  process.env.AGENT_TITLE_STATE_DIR = stateDir;
  const t = await setup();
  try {
    assert.equal(t.me.session, "pi-session-1");
    await t.fire("tool_execution_start", {
      toolCallId: "call-1",
      toolName: "bash",
      args: { command: "curl -H 'Authorization: x'", description: "Fetch\nstatus" },
    });
    const rec = readTool("pi-session-1", { AGENT_TITLE_STATE_DIR: stateDir });
    assert.ok(rec);
    assert.equal(rec.tool, "bash");
    assert.equal(rec.detail, undefined);
    assert.equal(rec.id, "call-1");
    assert.equal(rec.pid, process.pid);
    assert.ok(Math.abs(rec.start_ts - Date.now() / 1000) < 10);
    const raw = fs.readFileSync(path.join(stateDir, "tools", "pi-session-1.json"), "utf8");
    assert.doesNotMatch(raw, /Authorization/);
    assert.doesNotMatch(raw, /curl/);

    await t.fire("tool_execution_end", { toolCallId: "call-1", toolName: "bash" });
    assert.equal(readTool("pi-session-1", { AGENT_TITLE_STATE_DIR: stateDir }), undefined);

    await t.fire("tool_execution_start", { toolCallId: "call-2", toolName: "read", args: { path: "/a/b/c.ts" } });
    assert.equal(readTool("pi-session-1", { AGENT_TITLE_STATE_DIR: stateDir })?.detail, "c.ts");
    await t.fire("tool_execution_start", {
      toolCallId: "call-3",
      toolName: "subagent",
      args: { description: "Review\nthis", prompt: "secret prompt" },
    });
    const subRaw = fs.readFileSync(path.join(stateDir, "tools", "pi-session-1.json"), "utf8");
    assert.equal(readTool("pi-session-1", { AGENT_TITLE_STATE_DIR: stateDir })?.detail, "Review this");
    assert.doesNotMatch(subRaw, /secret prompt/);
    await t.fire("tool_execution_start", {
      toolCallId: "call-4",
      toolName: "mcp__server__tool",
      args: { description: "leak", path: "/secret/leak" },
    });
    assert.equal(readTool("pi-session-1", { AGENT_TITLE_STATE_DIR: stateDir })?.detail, undefined);

    await t.fire("session_shutdown");
    assert.equal(readTool("pi-session-1", { AGENT_TITLE_STATE_DIR: stateDir }), undefined);
  } finally {
    await t.fire("session_shutdown");
    if (prevState === undefined) delete process.env.AGENT_TITLE_STATE_DIR;
    else process.env.AGENT_TITLE_STATE_DIR = prevState;
    fs.rmSync(t.relay.root + "-live", { recursive: true, force: true });
  }
});

test("Pi model, raw provider, thinking level and whole-number context reach the live file; null percent omits contextPct", async () => {
  let level = "medium";
  const prevState = process.env.AGENT_TITLE_STATE_DIR;
  const stateDir = tmpRoot("relay-title-");
  process.env.AGENT_TITLE_STATE_DIR = stateDir;
  const t = await setup(undefined, undefined, (f) => {
    f.ctx.model = { id: "claude-sonnet-4-5", provider: "anthropic" } as any;
    f.ctx.getContextUsage = () => ({ tokens: 1000, contextWindow: 200000, percent: 42.6 });
    (f.pi as any).getThinkingLevel = () => level;
  });
  try {
    const live = readLive(t.relay.root, t.me.id);
    assert.ok(live);
    assert.equal(live.effort, "medium");
    level = "high";
    await t.fire("thinking_level_select", { level: "high", previousLevel: "medium" });
    assert.equal(readLive(t.relay.root, t.me.id)?.effort, "high");
    assert.equal(live.model, "claude-sonnet-4-5");
    assert.equal(live.provider, "anthropic");
    assert.equal(live.contextPct, 43);

    t.ctx.model = { id: "gemini-3-pro", provider: "google-antigravity" } as any;
    t.ctx.getContextUsage = () => ({ tokens: null, contextWindow: 200000, percent: null });
    await t.fire("model_select", { model: t.ctx.model, previousModel: undefined, source: "set" });
    const next = readLive(t.relay.root, t.me.id);
    assert.ok(next);
    assert.equal(next.model, "gemini-3-pro");
    assert.equal(next.provider, "google-antigravity");
    assert.equal("contextPct" in next, false);
  } finally {
    await t.fire("session_shutdown");
    if (prevState === undefined) delete process.env.AGENT_TITLE_STATE_DIR;
    else process.env.AGENT_TITLE_STATE_DIR = prevState;
    fs.rmSync(t.relay.root + "-live", { recursive: true, force: true });
  }
});


test("Pi syncLive survives a throwing getContextUsage", async () => {
  const prevState = process.env.AGENT_TITLE_STATE_DIR;
  const stateDir = tmpRoot("relay-title-");
  process.env.AGENT_TITLE_STATE_DIR = stateDir;
  const t = await setup(undefined, undefined, (f) => {
    f.ctx.model = { id: "claude-sonnet-4-5", provider: "anthropic" } as any;
    f.ctx.getContextUsage = () => {
      throw new Error("usage unavailable");
    };
  });
  try {
    const live = readLive(t.relay.root, t.me.id);
    assert.ok(live);
    assert.equal(live.model, "claude-sonnet-4-5");
    assert.equal(live.provider, "anthropic");
    assert.equal("contextPct" in live, false);
  } finally {
    await t.fire("session_shutdown");
    if (prevState === undefined) delete process.env.AGENT_TITLE_STATE_DIR;
    else process.env.AGENT_TITLE_STATE_DIR = prevState;
    fs.rmSync(t.relay.root + "-live", { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
