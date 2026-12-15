import { mock, test } from "node:test";
import assert from "node:assert/strict";
import terminalTitle, { lib } from "../extensions/terminal-title.ts";

test("clip flattens whitespace and cuts on a word boundary", () => {
  assert.equal(lib.clip("  pi   agent\n"), "pi agent");
  assert.equal(lib.clip("a".repeat(80)), "a".repeat(80));
  const long = lib.clip("word ".repeat(40));
  assert.ok(long.length <= 80, long);
  assert.ok(long.endsWith("…"), long);
  assert.ok(!long.includes("… "), long);
});

test("normalizeTopic keeps the first line as a bare title", () => {
  assert.equal(lib.normalizeTopic('"Fix the terminal title."'), "Fix the terminal title");
  assert.equal(lib.normalizeTopic("Title here\nwith explanation"), "Title here");
  assert.equal(lib.normalizeTopic("  \n\n"), undefined);
  assert.equal(lib.normalizeTopic("---"), undefined);
});

test("normalizeTopic drops tool-call markup and takes the first plain line", () => {
  // Shapes a free model really answered the title request with (a relay_rename call, a shell
  // call): markup must never become the title.
  const shapes = [
    "<tool_call>relay_rename IniFix</arg_value></tool_call><tool_call>shell<arg_key><tool_call>shell</arg_value></tool_call>",
    "<tool_call>exec<arg_key>bash<arg_key>command</arg_key><arg_value>ls / ; echo ---</arg_value></tool_call>",
    "<tool_call>bash<arg_key>command</arg_key><arg_value>pwd; ls -la</arg_value></tool_call>",
  ];
  for (const shape of shapes) assert.equal(lib.normalizeTopic(shape), undefined, shape);
  assert.equal(lib.normalizeTopic(`\n\n${shapes[2]}\nFix the ini save`), "Fix the ini save");
  assert.equal(lib.normalizeTopic("Fix <div> layout"), "Fix <div> layout", "a plain title keeps its tags");
});

const model = (provider: string, id: string, input: number, output: number) => ({
  provider,
  id,
  cost: { input, output },
});

test("a model reference is pi's provider/id pair", () => {
  assert.deepEqual(lib.modelRef("opencode-free/deepseek-v4.1-flash-free"), {
    provider: "opencode-free",
    id: "deepseek-v4.1-flash-free",
  });
  // An id may hold a slash of its own; the provider is the part before the first one.
  assert.deepEqual(lib.modelRef(" openrouter/meta/llama "), { provider: "openrouter", id: "meta/llama" });
  assert.equal(lib.modelRef(""), undefined);
  assert.equal(lib.modelRef("plain"), undefined);
  assert.equal(lib.modelRef("/id"), undefined);
  assert.equal(lib.modelRef("provider/"), undefined);
});

test("a title spends a model only when it is free or the option names one", () => {
  const paid = model("b", "paid", 5, 15);
  const free = model("a", "free", 0, 0);
  const zenChat = model("opencode-free", "chat", 0, 0);
  const zenNext = model("opencode-free", "next", 0, 0);
  const known = [paid, free, zenChat, zenNext];
  const registry = {
    find: (provider: string, id: string) => known.find((m) => m.provider === provider && m.id === id),
    getAvailable: () => known,
  };
  // Any session, paid or none, titles over the free catalog; the paid model is never spent.
  assert.deepEqual(lib.topicModels(undefined, registry, "").map((m) => m.id), ["chat", "next"]);
  assert.deepEqual(lib.topicModels(paid, registry, "").map((m) => m.id), ["chat", "next"]);
  // opencode-free titles from its own catalog, minus the model being chatted with.
  assert.deepEqual(lib.topicModels(zenChat, registry, "").map((m) => m.id), ["next"]);
  // An explicit option is the only model tried, and it may be one the session does not use.
  assert.deepEqual(lib.topicModels(paid, registry, "a/free").map((m) => m.id), ["free"]);
  assert.deepEqual(lib.topicModels(zenChat, registry, "a/free").map((m) => m.id), ["free"]);
  // A name the registry does not know behaves like an empty option.
  assert.deepEqual(lib.topicModels(paid, registry, "a/nope").map((m) => m.id), ["chat", "next"]);
  assert.deepEqual(lib.topicModels(paid, registry, "no-slash").map((m) => m.id), ["chat", "next"]);
  // No free model available: nothing is called.
  assert.deepEqual(lib.topicModels(paid, { getAvailable: () => [paid, free] }, ""), []);
  assert.deepEqual(lib.topicModels(zenChat, registry, "a/nope").map((m) => m.id), ["next"]);
  // Naming a model in the catalog is the same as letting the catalog pick it.
  assert.deepEqual(lib.topicModels(zenChat, registry, "opencode-free/next").map((m) => m.id), ["next"]);
  // A registry without find still resolves from the available list.
  assert.deepEqual(lib.topicModels(zenChat, { getAvailable: () => [free] }, "a/free").map((m) => m.id), ["free"]);
});

test("on opencode-free the title rotates over the catalog and skips the session's model", () => {
  const chat = model("opencode-free", "big-pickle", 0, 0);
  const next = model("opencode-free", "iceman-free", 0, 0);
  const other = model("anthropic", "claude", 3, 15);
  const registry = { getAvailable: () => [chat, next, other] };
  // Rate limits are per model, so the model the user is chatting with keeps its quota.
  assert.deepEqual(lib.topicModels(chat, registry, "").map((m) => m.id), ["iceman-free"]);
  // Another provider titles over the whole free catalog, since it uses none of it.
  assert.deepEqual(lib.topicModels(other, registry, "").map((m) => m.id), ["big-pickle", "iceman-free"]);
  // Nothing else in the catalog: no request rather than one on the chat model.
  assert.deepEqual(lib.topicModels(chat, { getAvailable: () => [chat] }, ""), []);
  // An explicit option still wins on opencode-free.
  assert.deepEqual(lib.topicModels(chat, registry, "opencode-free/iceman-free").map((m) => m.id), ["iceman-free"]);
});

test("compose puts one space between glyph and title", () => {
  assert.equal(lib.compose("◍", "pi"), "◍ pi");
  assert.equal(lib.compose("", "pi"), "pi");
});

test("textOf joins only text blocks", () => {
  assert.equal(
    lib.textOf([{ type: "text", text: "Hello" }, { type: "thinking", text: "hmm" }, { type: "text", text: "There" }]),
    "Hello There",
  );
});

type Handler = (event: any, ctx: any) => unknown;

function harness(
  options: {
    name?: string;
    models?: any[];
    model?: any;
    reply?: string;
    replies?: string[];
    history?: any[];
    // null stands for a session pi has not persisted yet, which has no id to route on.
    sessionId?: string | null;
    // "provider/id" entries that answer with an error, the way a failing provider does.
    fail?: string[];
  } = {},
) {
  const handlers = new Map<string, Handler[]>();
  const titles: string[] = [];
  const streamed: any[] = [];
  const requests: any[] = [];
  // One reply per topic call, so a later turn can be given a different topic.
  const replies = [...(options.replies ?? [options.reply ?? ""])];
  let name = options.name;
  const pi = {
    on(event: string, handler: Handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    getSessionName: () => name,
    setSessionName: (next: string) => {
      name = next;
    },
  };
  const ctx = {
    mode: "tui",
    model: options.model,
    sessionManager: {
      getBranch: () => options.history ?? [],
      getSessionId: () => (options.sessionId === null ? undefined : (options.sessionId ?? "sess-test")),
    },
    ui: { setTitle: (title: string) => titles.push(title) },
    modelRegistry: {
      getAvailable: () => options.models ?? [],
      streamSimple: (chosen: any, requestContext: any, requestOptions: any) => {
        streamed.push(chosen);
        requests.push(requestContext);
        streamed.at(-1).requestOptions = requestOptions;
        const text = replies.length > 1 ? replies.shift()! : (replies[0] ?? "");
        const failed = (options.fail ?? []).includes(`${chosen.provider}/${chosen.id}`);
        return {
          result: async () =>
            failed ? { stopReason: "error", content: [] } : { stopReason: "end", content: [{ type: "text", text }] },
        };
      },
    },
  };
  const emit = (event: string, payload: any = {}) => {
    for (const handler of handlers.get(event) ?? []) handler({ type: event, ...payload }, ctx);
  };
  terminalTitle(pi as any);
  return { emit, pi, requests, streamed, titles };
}

type HarnessOptions = NonNullable<Parameters<typeof harness>[0]>;
const zen = (id: string) => model("opencode-free", id, 0, 0);
// A free opencode-free session with a second catalog model, so a title has somewhere to go.
const zenHarness = (options: HarnessOptions = {}) =>
  harness({ models: [zen("chat"), zen("title")], model: zen("chat"), ...options });

// Counts the intervals the extension keeps alive, which mocks alone cannot show.
function liveTimers() {
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  const live = new Set<any>();
  let created = 0;
  globalThis.setInterval = ((fn: any, ms: number) => {
    created++;
    const id = realSet(fn, ms);
    live.add(id);
    return id;
  }) as any;
  globalThis.clearInterval = ((id: any) => {
    realClear(id);
    live.delete(id);
  }) as any;
  return {
    created: () => created,
    live: () => live.size,
    restore() {
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
    },
  };
}

test("the title follows the agent state and the spinner frames", () => {
  mock.timers.enable({ apis: ["setInterval"] });
  const timers = liveTimers();
  try {
    const { emit, titles } = harness();
    emit("session_start", { reason: "startup" });
    assert.equal(titles.at(-1), "◍ pi");
    assert.equal(timers.live(), 0, "an idle title needs no timer");

    emit("agent_start");
    assert.equal(titles.at(-1), "◴ pi");
    assert.equal(timers.live(), 1);
    mock.timers.tick(250);
    assert.equal(titles.at(-1), "◷ pi");

    // A blocking prompt means pi waits on the user, so the spinner stops.
    emit("ui_prompt_start", { kind: "confirm" });
    assert.equal(titles.at(-1), "◍ pi");
    assert.equal(timers.live(), 0);
    mock.timers.tick(1000);
    assert.equal(titles.at(-1), "◍ pi");

    emit("ui_prompt_end", { kind: "confirm" });
    assert.equal(timers.live(), 1);
    mock.timers.tick(250);
    assert.equal(titles.at(-1), "◶ pi");

    emit("agent_settled", { aborted: false });
    assert.equal(titles.at(-1), "◍ pi");
    assert.equal(timers.live(), 0);

    emit("session_shutdown", { reason: "quit" });
    assert.equal(titles.at(-1), "");
    mock.timers.tick(1000);
    assert.equal(titles.at(-1), "");
  } finally {
    timers.restore();
    mock.timers.reset();
  }
});

test("an unchanged idle title is not written again", () => {
  mock.timers.enable({ apis: ["setInterval"] });
  const timers = liveTimers();
  try {
    const { emit, titles } = harness();
    emit("session_start", { reason: "startup" });
    const written = titles.length;

    emit("session_info_changed", {});
    emit("session_info_changed", {});
    mock.timers.tick(4000);
    assert.equal(titles.length, written);
    assert.equal(titles.filter((title) => title === "◍ pi").length, 1);

    emit("agent_settled", { aborted: false });
    assert.equal(titles.length, written);
    assert.equal(timers.created(), 0);
  } finally {
    timers.restore();
    mock.timers.reset();
  }
});

test("a session name wins over a generated topic and the first prompt", async () => {
  const { emit, streamed, titles } = zenHarness({ reply: '"Name the session."' });
  emit("session_start", { reason: "startup" });
  emit("before_agent_start", { messageType: "user", prompt: "please fix the terminal title" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(streamed.at(-1)?.provider, "opencode-free");
  assert.equal(titles.at(-1), "◍ Name the session");

  const renamed = zenHarness({ reply: "ignored" });
  renamed.emit("session_start", { reason: "startup" });
  renamed.emit("before_agent_start", { messageType: "user", prompt: "first prompt" });
  renamed.pi.setSessionName("my session");
  renamed.emit("session_info_changed", { name: "my session" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(renamed.titles.at(-1), "◍ my session");
});

test("promptText reads typed prompts and extension messages", () => {
  assert.equal(lib.promptText({ messageType: "user", prompt: "fix the title" }), "fix the title");
  assert.equal(lib.promptText({ messageType: "custom", message: { content: "[relay] hello" } }), "[relay] hello");
  assert.equal(
    lib.promptText({ messageType: "custom", message: { content: [{ type: "text", text: "hi" }, { type: "image" }] } }),
    "hi",
  );
  assert.equal(lib.promptText({}), "");
});

test("a relay turn titles the session even though it never emits an input event", async () => {
  const { emit, streamed, titles } = zenHarness({ reply: "Die Wurzel des Titels" });
  emit("session_start", { reason: "startup" });
  // pi starts a relay or extension turn straight from sendMessage(..., { triggerTurn: true }).
  emit("before_agent_start", { messageType: "custom", message: { content: "[relay from planner] fix the title" } });
  emit("agent_start");
  assert.equal(titles.at(-1), "◴ [relay from planner] fix the title");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(streamed.length, 1);
  assert.ok(titles.at(-1)?.includes("Die Wurzel des Titels"), titles.at(-1));
  emit("agent_settled", { aborted: false });
  assert.equal(titles.at(-1), "◍ Die Wurzel des Titels");
});

test("the topic request turns reasoning off so the reply holds text", async () => {
  const { emit, streamed } = zenHarness({ reply: "Name" });
  emit("session_start", { reason: "startup" });
  emit("before_agent_start", { messageType: "user", prompt: "first prompt" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(streamed.at(-1)?.requestOptions?.reasoning, "off");
});

test("firstUserPrompt takes the first user turn or extension message in history", () => {
  assert.equal(lib.firstUserPrompt([]), undefined);
  assert.equal(
    lib.firstUserPrompt([
      { type: "model_change", provider: "a", modelId: "b" },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "hello" }] } },
      { type: "custom_message", content: "[relay] first real ask" },
      { type: "message", message: { role: "user", content: "second ask" } },
    ]),
    "[relay] first real ask",
  );
  assert.equal(
    lib.firstUserPrompt([{ type: "message", message: { role: "user", content: [{ type: "text", text: "  typed ask  " }] } }]),
    "typed ask",
  );
});

test("a resumed session titles itself from the history before any turn", async () => {
  const history = [
    { type: "message", message: { role: "user", content: "why does the title stay stuck" } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "because" }] } },
  ];
  const { emit, streamed, titles } = zenHarness({ reply: "Stuck Terminal Title", history });
  emit("session_start", { reason: "resume" });
  // Seeded right away, before pi starts a run.
  assert.equal(titles.at(-1), "◍ why does the title stay stuck");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(streamed.length, 1, "a resume gets one topic call");
  assert.equal(titles.at(-1), "◍ Stuck Terminal Title");
});

test("a resumed session with a name keeps the name and skips the topic call", async () => {
  const history = [{ type: "message", message: { role: "user", content: "old prompt" } }];
  const { emit, streamed, titles } = zenHarness({ name: "my session", history });
  emit("session_start", { reason: "resume" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(titles.at(-1), "◍ my session");
  assert.equal(streamed.length, 0);
});

test("compose includes tool timer and clips to MAX_CHARS keeping suffix", () => {
  assert.equal(lib.compose("◍", "pi", "⏱ bash 1.2s"), "◍ pi · ⏱ bash 1.2s");
  assert.equal(lib.compose("", "pi", "⏱ bash 1.2s"), "pi · ⏱ bash 1.2s");
  const longTitle = "a".repeat(100);
  const titled = lib.compose("◍", longTitle, "⏱ bash 1.2s");
  assert.equal(titled.length, 80);
  assert.ok(titled.endsWith("… · ⏱ bash 1.2s"));
});

test("the title shows tool timer while a tool runs and reverts when done", () => {
  mock.timers.enable({ apis: ["setInterval", "Date"] });
  const timers = liveTimers();
  try {
    const { emit, titles } = harness();
    emit("session_start", { reason: "startup" });
    assert.equal(titles.at(-1), "◍ pi");

    emit("agent_start");
    assert.equal(titles.at(-1), "◴ pi");

    emit("tool_execution_start", { toolCallId: "call-1", toolName: "bash" });
    assert.equal(titles.at(-1), "◴ pi · ⏱ bash 0.0s");

    mock.timers.tick(250);
    assert.equal(titles.at(-1), "◷ pi · ⏱ bash 0.3s");

    mock.timers.tick(1000);
    assert.equal(titles.at(-1), "◷ pi · ⏱ bash 1.3s");

    emit("tool_execution_end", { toolCallId: "call-1", toolName: "bash" });
    assert.equal(titles.at(-1), "◷ pi");

    emit("agent_settled");
    assert.equal(titles.at(-1), "◍ pi");
  } finally {
    timers.restore();
    mock.timers.reset();
  }
});

// The report: the title was named once from the first prompt and never re-derived.
test("the title text follows the latest turn, not the first prompt", async () => {
  const { emit, streamed, titles } = zenHarness({ replies: ["First Topic", "Second Topic"] });
  emit("session_start", { reason: "startup" });

  emit("before_agent_start", { messageType: "user", prompt: "first prompt" });
  emit("agent_start");
  assert.equal(titles.at(-1), "◴ first prompt", "the prompt shows until its topic lands");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(titles.at(-1), "◴ First Topic");
  emit("agent_settled", { aborted: false });
  assert.equal(titles.at(-1), "◍ First Topic");

  emit("before_agent_start", { messageType: "user", prompt: "second prompt" });
  emit("agent_start");
  assert.equal(titles.at(-1), "◴ First Topic", "the old topic holds until the new one lands");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(titles.at(-1), "◴ Second Topic");
  emit("agent_settled", { aborted: false });
  assert.equal(titles.at(-1), "◍ Second Topic");
  assert.equal(streamed.length, 2, "one topic call per prompt");
});

test("an auto-retry of the same prompt keeps the topic it already has", async () => {
  const { emit, streamed, titles } = zenHarness({ replies: ["Retried Topic"] });
  emit("session_start", { reason: "startup" });
  emit("before_agent_start", { messageType: "user", prompt: "same prompt" });
  emit("agent_start");
  await new Promise((resolve) => setTimeout(resolve, 0));
  emit("agent_settled", { aborted: false });
  emit("before_agent_start", { messageType: "user", prompt: "same prompt" });
  emit("agent_start");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(streamed.length, 1, "a retry is the same prompt, not a new one");
  assert.equal(titles.at(-1), "◴ Retried Topic");
});

test("the topic request carries the current title, so a follow-up keeps the subject", async () => {
  const { emit, requests } = zenHarness({ replies: ["First Topic", "First Topic"] });
  emit("session_start", { reason: "startup" });
  emit("before_agent_start", { messageType: "user", prompt: "first prompt" });
  await new Promise((resolve) => setTimeout(resolve, 0));

  emit("before_agent_start", { messageType: "user", prompt: "and the second one please" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(requests.length, 2);
  // The first prompt has no title yet; it is still wrapped, or the model answers it.
  assert.equal(
    requests[0].messages[0].content,
    "Latest message: first prompt\n\nTitle the conversation this message starts.",
  );
  assert.ok(requests[1].messages[0].content.startsWith("Current title: First Topic\n"), requests[1].messages[0].content);
  assert.ok(requests[1].messages[0].content.includes("Latest message: and the second one please"));
  assert.ok(requests[1].messages[0].content.includes("does not change the subject"));
  // The model answered with the title it already had, which is the wanted answer here.
  assert.ok(requests[1].systemPrompt.includes("answer with that title unchanged"));
});

test("a short follow-up keeps the topic instead of spending a request on it", async () => {
  const { emit, streamed, titles } = zenHarness({ replies: ["Fix Terminal Title", "Faster Spinner"] });
  emit("session_start", { reason: "startup" });
  emit("before_agent_start", { messageType: "user", prompt: "please fix the terminal title" });
  emit("agent_start");
  await new Promise((resolve) => setTimeout(resolve, 0));
  emit("agent_settled", { aborted: false });
  assert.equal(titles.at(-1), "◍ Fix Terminal Title");

  // A new subject does re-title, so the follow-ups below are tested against a fresh topic.
  emit("before_agent_start", { messageType: "user", prompt: "now make the spinner faster" });
  emit("agent_start");
  await new Promise((resolve) => setTimeout(resolve, 0));
  emit("agent_settled", { aborted: false });
  assert.equal(titles.at(-1), "◍ Faster Spinner");
  assert.equal(streamed.length, 2);

  for (const followUp of ["yes", "continue", "B?"]) {
    emit("before_agent_start", { messageType: "user", prompt: followUp });
    emit("agent_start");
    assert.equal(titles.at(-1), "◴ Faster Spinner", `${followUp} keeps the topic`);
    emit("agent_settled", { aborted: false });
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(streamed.length, 2, "three follow-ups cost no topic calls");
  assert.equal(titles.at(-1), "◍ Faster Spinner");
});

test("a short first prompt still gets a topic, since the raw prompt would be the title", async () => {
  const { emit, streamed, titles } = zenHarness({ reply: "Bare Yes" });
  emit("session_start", { reason: "startup" });
  emit("before_agent_start", { messageType: "user", prompt: "yes" });
  emit("agent_start");
  assert.equal(titles.at(-1), "◴ yes");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(streamed.length, 1);
  assert.equal(titles.at(-1), "◴ Bare Yes");
});

// A paid session titles over the opencode-free catalog, so the title never spends the paid model.
test("a paid session titles through opencode-free, keyed on its own session id", async () => {
  const paid = model("b", "paid", 5, 15);
  const { emit, streamed, titles } = harness({
    models: [paid, zen("title")],
    model: paid,
    replies: ["Terminal Title Fix", "Different Subject"],
  });
  emit("session_start", { reason: "startup" });
  emit("before_agent_start", { messageType: "user", prompt: "please fix the terminal title" });
  emit("agent_start");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(streamed.map((m) => `${m.provider}/${m.id}`), ["opencode-free/title"], "never the paid model");
  // opencode-free's provider keys x-opencode-session on this, and its fetch patch adds the vpn proxy.
  assert.equal(streamed[0].requestOptions.sessionId, "sess-test:title");
  assert.equal(titles.at(-1), "◴ Terminal Title Fix");

  emit("agent_settled", { aborted: false });
  emit("before_agent_start", { messageType: "user", prompt: "a completely different subject entirely" });
  emit("agent_start");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(streamed.length, 2, "each new prompt rolls the title");
  assert.equal(titles.at(-1), "◴ Different Subject");
});

test("a paid session with no free model calls nothing, and the first prompt stays the title", async () => {
  const free = model("a", "free", 0, 0);
  const paid = model("b", "paid", 5, 15);
  const { emit, streamed, titles } = harness({ models: [free, paid], model: paid, reply: "Never Spent" });
  emit("session_start", { reason: "startup" });
  emit("before_agent_start", { messageType: "user", prompt: "please fix the terminal title" });
  emit("agent_start");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(streamed.length, 0, "no request, so no cost");
  assert.equal(titles.at(-1), "◴ please fix the terminal title", "the first prompt is the title");
  emit("agent_settled", { aborted: false });
  assert.equal(titles.at(-1), "◍ please fix the terminal title");
});

test("a resumed paid session titles its first prompt from history through opencode-free", async () => {
  const paid = model("b", "paid", 5, 15);
  const history = [
    { type: "message", message: { role: "user", content: "why does the title stay stuck" } },
    { type: "message", message: { role: "user", content: "and now something else" } },
  ];
  const { emit, streamed, titles } = harness({ models: [paid, zen("title")], model: paid, history, reply: "Stuck Title" });
  emit("session_start", { reason: "resume" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(streamed.map((m) => m.provider), ["opencode-free"]);
  assert.equal(titles.at(-1), "◍ Stuck Title");
});

test("terminal-title.model sends the topic call to the named model", async () => {
  const free = model("a", "free", 0, 0);
  const paid = model("b", "paid", 5, 15);
  lib.config.model = "a/free";
  try {
    const { emit, streamed, titles } = harness({ models: [free, paid], model: paid, reply: "Named Model Title" });
    emit("session_start", { reason: "startup" });
    emit("before_agent_start", { messageType: "user", prompt: "please fix the terminal title" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(streamed.length, 1, "the named model answers, so there is no retry");
    assert.equal(streamed[0], free);
    assert.equal(titles.at(-1), "◍ Named Model Title");
  } finally {
    lib.config.model = "";
  }
});

test("an unknown model name on a paid provider with no free catalog calls nothing", async () => {
  const free = model("a", "free", 0, 0);
  const paid = model("b", "paid", 5, 15);
  lib.config.model = "a/gone";
  try {
    const { emit, streamed, titles } = harness({ models: [free, paid], model: paid, reply: "Never Spent" });
    emit("session_start", { reason: "startup" });
    emit("before_agent_start", { messageType: "user", prompt: "please fix the terminal title" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(streamed.length, 0, "an unknown name is not a reason to spend the session model");
    assert.equal(titles.at(-1), "◍ please fix the terminal title");
  } finally {
    lib.config.model = "";
  }
});

test("an unknown model name on opencode-free still titles from the free catalog", async () => {
  lib.config.model = "opencode-free/gone";
  try {
    const { emit, streamed, titles } = zenHarness({ reply: "Catalog Title" });
    emit("session_start", { reason: "startup" });
    emit("before_agent_start", { messageType: "user", prompt: "please fix the terminal title" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(streamed.map((m) => m.id), ["title"], "the free catalog, not the unknown name");
    assert.equal(titles.at(-1), "◍ Catalog Title");
  } finally {
    lib.config.model = "";
  }
});

test("an explicit model that answers nothing keeps the current title, with no retry", async () => {
  const free = model("a", "free", 0, 0);
  const paid = model("b", "paid", 5, 15);
  lib.config.model = "a/free";
  try {
    const { emit, streamed, titles } = harness({
      models: [free, paid],
      model: paid,
      fail: ["a/free"],
      replies: ["Never Used"],
    });
    emit("session_start", { reason: "startup" });
    emit("before_agent_start", { messageType: "user", prompt: "please fix the terminal title" });
    emit("agent_start");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(streamed.length, 1, "the named model is the only attempt");
    assert.equal(streamed[0], free);
    assert.equal(titles.at(-1), "◴ please fix the terminal title", "the raw prompt is all that is left");
  } finally {
    lib.config.model = "";
  }
});

test("on opencode-free a failing model moves to the next in the catalog", async () => {
  const chat = model("opencode-free", "big-pickle", 0, 0);
  const next = model("opencode-free", "iceman-free", 0, 0);
  const { emit, streamed, titles } = harness({
    models: [chat, next],
    model: chat,
    fail: ["opencode-free/big-pickle"],
    replies: ["Rotated Title"],
  });
  emit("session_start", { reason: "startup" });
  emit("before_agent_start", { messageType: "user", prompt: "please fix the terminal title" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(streamed.map((m) => m.id), ["iceman-free"]);
  assert.equal(titles.at(-1), "◍ Rotated Title");
});

test("on opencode-free a markup reply moves to the next model", async () => {
  const chat = model("opencode-free", "big-pickle", 0, 0);
  const next = model("opencode-free", "iceman-free", 0, 0);
  const { emit, streamed, titles } = harness({
    models: [chat, next],
    model: model("zen", "paid-model", 1, 1),
    replies: ["<tool_call>bash<arg_key>command</arg_key><arg_value>ls</arg_value></tool_call>", "Markup Guard"],
  });
  emit("session_start", { reason: "startup" });
  emit("before_agent_start", { messageType: "user", prompt: "please fix the terminal title" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(streamed.map((m) => m.id), ["big-pickle", "iceman-free"]);
  assert.equal(titles.at(-1), "◍ Markup Guard");
});

test("without an override a failed call keeps the title the session already has", async () => {
  const { emit, streamed, titles } = zenHarness({ replies: ["First Title", "Never"] });
  emit("session_start", { reason: "startup" });
  emit("before_agent_start", { messageType: "user", prompt: "first prompt" });
  emit("agent_start");
  await new Promise((resolve) => setTimeout(resolve, 0));
  emit("agent_settled", { aborted: false });
  assert.equal(titles.at(-1), "◍ First Title");

  const failing = zenHarness({ fail: ["opencode-free/title"], replies: ["Never"] });
  failing.emit("session_start", { reason: "startup" });
  failing.emit("before_agent_start", { messageType: "user", prompt: "a second subject entirely" });
  failing.emit("agent_start");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(failing.streamed.length, 1, "no override means no second attempt");
  assert.equal(failing.titles.at(-1), "◴ a second subject entirely", "the raw prompt is all that is left");
  assert.equal(streamed.length, 1);
});

// Point 8: the title call rides the session's provider identity but under a key of its own, so a
// rotation drops it together with the session's entry (opencode-free.ts:599-617 keys the map on
// whatever string it is handed, and rotateZenSessions clears the whole map).
test("the topic call carries the session's routing id under a key of its own", async () => {
  const { emit, streamed } = zenHarness({ reply: "Routed Title", sessionId: "sess-42" });
  emit("session_start", { reason: "startup" });
  emit("before_agent_start", { messageType: "user", prompt: "please fix the terminal title" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(streamed.at(-1)?.requestOptions?.sessionId, "sess-42:title");
  assert.notEqual(streamed.at(-1)?.requestOptions?.sessionId, "sess-42", "never the session's own key");
});

test("no session id means no routing id, not a suffixed empty one", async () => {
  const { emit, streamed } = zenHarness({ reply: "Routed Title", sessionId: null });
  emit("session_start", { reason: "startup" });
  emit("before_agent_start", { messageType: "user", prompt: "please fix the terminal title" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(streamed.length, 1, "the title is still generated");
  assert.equal(streamed.at(-1)?.requestOptions?.sessionId, undefined);
});

// Point 7: a failed title waits for the next turn instead of hammering the provider.
test("a failed title is not retried for the same prompt, but a new prompt tries again", async () => {
  const { emit, streamed, titles } = zenHarness({ fail: ["opencode-free/title"], replies: ["Never"] });
  emit("session_start", { reason: "startup" });
  emit("before_agent_start", { messageType: "user", prompt: "a prompt that cannot be titled" });
  emit("agent_start");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(streamed.length, 1);

  // The same prompt arrives again (an auto-retry): no second call, no storm.
  emit("before_agent_start", { messageType: "user", prompt: "a prompt that cannot be titled" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(streamed.length, 1, "the same prompt is not tried twice");
  assert.equal(titles.at(-1), "◴ a prompt that cannot be titled");

  // A new turn asks again.
  emit("before_agent_start", { messageType: "user", prompt: "a different prompt entirely" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(streamed.length, 2, "a new turn gets its own attempt");
});

test("relayId finds this pid's relay record and withRelay prefixes it", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const root = mkdtempSync("/tmp/pi-relay-");
  try {
    mkdirSync(`${root}/sessions`);
    writeFileSync(`${root}/sessions/aaaaa.json`, JSON.stringify({ id: "aaaaa", pid: 1 }));
    writeFileSync(`${root}/sessions/b1c2d.json`, JSON.stringify({ id: "b1c2d", pid: 4242 }));
    assert.equal(lib.relayId(4242, root), "b1c2d");
    assert.equal(lib.relayId(999, root), "");
    assert.equal(lib.relayId(4242, `${root}/missing`), "");
  } finally {
    rmSync(root, { recursive: true });
  }
  assert.equal(lib.compose("◍", lib.withRelay("pi", "b1c2d"), "⏱ bash 1.2s"), "◍ b1c2d · pi · ⏱ bash 1.2s");
  assert.equal(lib.withRelay("pi", ""), "pi");
});
