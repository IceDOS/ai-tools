// Terminal title: "<glyph> <title>", an idle glyph and a working spinner, like Claude Code.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { composeToolTimer } from "./tool-format.ts";

// Substituted at build time; the literals keep the unbuilt source runnable.
const IDLE_RAW = "@idleGlyph@";
const IDLE = IDLE_RAW.startsWith("@") ? "◍" : IDLE_RAW;
const WORKING_RAW = "@workingGlyphs@";
const WORKING: string[] = WORKING_RAW.startsWith("@") ? ["◴", "◷", "◶", "◵"] : JSON.parse(WORKING_RAW);

const TICK_MS = 250;
const MAX_CHARS = 80;
const PROMPT_CHARS = 2000;
const TOPIC_TOKENS = 256;
// A reply like "yes" or "continue" is a follow-up, so it keeps the title the session already has.
const MIN_PROMPT_CHARS = 12;
const TOPIC_SYSTEM =
  "Title the conversation in 3 to 6 words. Answer with the title only, no quotes and no final punctuation." +
  " When the latest message only continues the current title's subject, answer with that title unchanged.";

// The `terminal-title.model` option: empty titles with the session's own model, "provider/id"
// names another one. Tests set it through `lib.config`.
const MODEL_RAW = "@model@";
const MODEL = MODEL_RAW.startsWith("@") ? "" : MODEL_RAW;
const config = { model: MODEL };
// free-models.ts owns this id; importing it would ship the catalog code with every title.
const FREE_PROVIDER = "opencode-free";

type TextBlock = { type: string; text?: string };
type Content = string | readonly TextBlock[] | undefined;
type StartEvent = { messageType?: string; prompt?: string; message?: { content?: Content } };
// Session entries: a user turn is `message`, a relay or extension message is `custom_message`.
type HistoryEntry = { type?: string; message?: { role?: string; content?: Content }; content?: Content };
type Ref = { provider: string; id: string };

function clip(text: string, max = MAX_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

// A model that answers the title request with tool-call markup instead of a title is skipped
// line by line: the first plain line wins, and an all-markup reply yields no title, so the
// caller moves on to the next model.
const MARKUP = /<\/?(?:tool_call|tool_use|tool_response|function_call|arg_key|arg_value|think)\b|<\/?(?:function|parameter)[\s=>]/i;

function normalizeTopic(raw: string): string | undefined {
  const line = raw.split("\n").find((l) => l.trim() && !MARKUP.test(l));
  if (!line) return undefined;
  const text = line
    .replace(/^[\s"'`#*_-]+/, "")
    .replace(/[\s"'`.,:;!]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
  return text ? clip(text) : undefined;
}

// The current title rides along with the latest message, so a follow-up keeps the subject
// instead of titling "yes" on its own.
function topicRequest(prompt: string, current: string | undefined): string {
  const latest = prompt.slice(0, PROMPT_CHARS);
  // A bare prompt gets answered instead of titled, so it is always wrapped.
  if (!current) return [`Latest message: ${latest}`, "", "Title the conversation this message starts."].join("\n");
  return [
    `Current title: ${current}`,
    `Latest message: ${latest}`,
    "",
    "Title the conversation as it stands now. Keep the current title if the latest message does not change the subject.",
  ].join("\n");
}

// pi spells a model "provider/id", the pair settings.json keeps in defaultProvider/defaultModel.
function modelRef(ref: string): Ref | undefined {
  const text = ref.trim();
  const cut = text.indexOf("/");
  if (cut <= 0 || cut === text.length - 1) return undefined;
  return { provider: text.slice(0, cut), id: text.slice(cut + 1) };
}

function resolveModel(registry: any, ref: string): Ref | undefined {
  const named = modelRef(ref);
  if (!named) return undefined;
  try {
    const found = registry?.find?.(named.provider, named.id);
    if (found) return found;
  } catch {}
  const known: Ref[] = [...(registry?.getAvailable?.() ?? []), ...(registry?.getAll?.() ?? [])];
  return known.find((model) => model.provider === named.provider && model.id === named.id);
}

// A title is worth a provider call only when it costs nothing or the user asked for one: an explicit
// `terminal-title.model` is the one model tried, and an unknown name falls through. Otherwise any
// session, paid ones included, titles over the opencode-free catalog minus the model being chatted
// with, since its limits are per model. With no free model available nothing is called.
function topicModels(session: Ref | undefined, registry: any, override: string): Ref[] {
  const named = override ? resolveModel(registry, override) : undefined;
  if (named) return [named];
  return (registry?.getAvailable?.() ?? []).filter(
    (model: Ref) => model.provider === FREE_PROVIDER && !(session?.provider === FREE_PROVIDER && model.id === session.id),
  );
}

function textOf(content: readonly TextBlock[]): string {
  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join(" ")
    .trim();
}

function contentText(content: Content): string {
  if (typeof content === "string") return content;
  return content ? textOf(content) : "";
}

// A typed prompt arrives as `prompt`; a relay or extension message as `message.content`.
function promptText(event: StartEvent): string {
  return contentText(event.message?.content) || (event.prompt ?? "");
}

// A resumed session already has its first prompt in its history.
function firstUserPrompt(entries: readonly HistoryEntry[]): string | undefined {
  for (const entry of entries) {
    const custom = entry.type === "custom_message" ? entry.content : undefined;
    const user = entry.message?.role === "user" ? entry.message.content : undefined;
    const text = contentText(custom ?? user).trim();
    if (text) return text;
  }
  return undefined;
}

function compose(glyph: string, title: string, timer?: string): string {
  const suffix = timer ? ` · ${timer}` : "";
  const prefix = glyph ? `${glyph} ` : "";
  const room = MAX_CHARS - prefix.length - suffix.length;
  if (room <= 0) return `${prefix}${title}`.trim();
  const text = clip(title, room);
  return `${prefix}${text}${suffix}`.trim();
}

const RELAY_MS = 2000;
const relayRoot = () =>
  process.env.AGENT_RELAY_ROOT ||
  join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`, "agent-relay");

// agent-relay registers pi with its own pid, in <root>/sessions/<id>.json.
function relayId(pid = process.pid, root = relayRoot()): string {
  let files: string[];
  try {
    files = readdirSync(join(root, "sessions")).filter((f) => f.endsWith(".json"));
  } catch {
    return "";
  }
  for (const file of files) {
    try {
      const rec = JSON.parse(readFileSync(join(root, "sessions", file), "utf8"));
      if (rec?.pid === pid && rec.id) return String(rec.id);
    } catch {}
  }
  return "";
}

const withRelay = (title: string, id: string) => (id ? `${id} · ${title}` : title);

export const lib = {
  clip,
  compose,
  relayId,
  withRelay,
  config,
  firstUserPrompt,
  modelRef,
  normalizeTopic,
  promptText,
  resolveModel,
  textOf,
  topicModels,
  topicRequest,
};

export default function terminalTitle(pi: ExtensionAPI) {
  let ctx: any;
  let running = false;
  let prompts = 0;
  let tick = 0;
  let firstPrompt = "";
  // The latest turn's prompt, the fallback title only until the session has its first topic.
  let turnPrompt = "";
  let topic: string | undefined;
  // The prompt the current topic came from, and the one a request is in flight for.
  let topicPrompt = "";
  let pendingPrompt = "";
  // Bumps per session so a slow topic from a previous session cannot land in this one.
  let generation = 0;
  // The prompt whose title request failed, so the same prompt is not tried again.
  let failedPrompt = "";
  // The spinner needs a timer; an idle title only changes on events.
  let timer: ReturnType<typeof setInterval> | undefined;
  let shown: string | undefined;
  let relay = "";
  let relayRetry: ReturnType<typeof setTimeout> | undefined;
  // The relay may register after this session_start, so retry until the ID shows up.
  function lookupRelay() {
    clearTimeout(relayRetry);
    const next = relayId();
    if (next !== relay) {
      relay = next;
      render();
    }
    if (!next) {
      relayRetry = setTimeout(lookupRelay, RELAY_MS);
      relayRetry.unref?.();
    }
  }

  const working = () => running && prompts === 0;

  // opencode-free keys its per-session identity on this string, so the suffix gives the title
  // call a key of its own that still rotates with the session (opencode-free.ts:601-617).
  function sessionId(): string | undefined {
    try {
      const id = ctx?.sessionManager?.getSessionId?.();
      return id ? `${id}:title` : undefined;
    } catch {
      return undefined;
    }
  }

  function title(): string {
    let name: string | undefined;
    try {
      name = pi.getSessionName();
    } catch {}
    // The last topic stays until a new one lands, so a raw prompt only shows before the first topic.
    return clip(name || topic || turnPrompt || firstPrompt || "pi");
  }

  // pi's own title writer is blanked at build time, so this is the only caller of setTitle.
  const runningTools = new Map<string, { tool: string; start: number }>();

  function activeTimer(): string | undefined {
    let oldest: { tool: string; start: number } | undefined;
    for (const entry of runningTools.values()) {
      if (!oldest || entry.start < oldest.start) oldest = entry;
    }
    return oldest ? composeToolTimer(oldest.tool, Math.max(0, Date.now() - oldest.start)) : undefined;
  }

  function render() {
    if (!ctx || ctx.mode !== "tui") return;
    const frame = working() ? (WORKING[tick % WORKING.length] || IDLE) : IDLE;
    const timerText = working() ? activeTimer() : undefined;
    const next = compose(frame, withRelay(title(), relay), timerText);
    if (next === shown) return;
    try {
      ctx.ui.setTitle(next);
      shown = next;
    } catch {}
  }

  function stopTimer() {
    if (timer) clearInterval(timer);
    timer = undefined;
  }

  function sync() {
    if (working() && !timer) {
      timer = setInterval(() => {
        tick++;
        render();
      }, TICK_MS);
      timer.unref?.();
    } else if (!working()) {
      stopTimer();
    }
    render();
  }

  function reset(context: any) {
    ctx = context;
    running = false;
    prompts = 0;
    tick = 0;
    firstPrompt = "";
    turnPrompt = "";
    topic = undefined;
    topicPrompt = "";
    pendingPrompt = "";
    failedPrompt = "";
    shown = undefined;
    runningTools.clear();
    generation++;
  }

  // The models a title may spend, empty when none may be spent.
  const titleModels = () => topicModels(ctx?.model, ctx?.modelRegistry, config.model);

  // A user session name wins over the generated topic, so skip the request entirely.
  function titleTopic(prompt: string, models: Ref[]) {
    // A failed prompt waits for the next turn instead of retrying the same one.
    if (!prompt || !models.length || prompt === topicPrompt || prompt === pendingPrompt || prompt === failedPrompt)
      return;
    try {
      if (pi.getSessionName()) return;
    } catch {}
    // A short follow-up keeps the current topic; with no topic yet the request still runs.
    if (topic && prompt.length < MIN_PROMPT_CHARS) return;
    pendingPrompt = prompt;
    void generateTopic(prompt, models, generation);
  }

  async function generateTopic(prompt: string, models: Ref[], gen: number) {
    try {
      for (const model of models) {
        const stream = ctx.modelRegistry.streamSimple(
          model,
          {
            systemPrompt: TOPIC_SYSTEM,
            messages: [{ role: "user", content: topicRequest(prompt, topic), timestamp: Date.now() }],
          },
          {
            // A thinking model can spend a small budget on reasoning and return no text at all.
            maxTokens: TOPIC_TOKENS,
            reasoning: "off",
            // A key of the session's own, so the call shares the session's provider identity
            // and rolls with it instead of showing up as a second, stable client.
            sessionId: sessionId(),
          },
        );
        const reply = await stream.result();
        if (gen !== generation) return;
        const generated = reply.stopReason === "error" ? undefined : normalizeTopic(textOf(reply.content));
        if (!generated) continue;
        topic = generated;
        topicPrompt = prompt;
        render();
        return;
      }
      // Every candidate failed: the current title stands until the next turn asks again.
      if (gen === generation) failedPrompt = prompt;
    } catch {
      // The prompt itself is the fallback title.
      if (gen === generation) failedPrompt = prompt;
    } finally {
      if (gen === generation) pendingPrompt = "";
    }
  }

  pi.on("session_start", (_event, context) => {
    stopTimer();
    reset(context);
    try {
      firstPrompt = firstUserPrompt(context?.sessionManager?.getBranch?.() ?? []) ?? "";
    } catch {
      firstPrompt = "";
    }
    turnPrompt = firstPrompt;
    sync();
    lookupRelay();
    // The resumed title is the old prompt, so it gets the same topic call as a first turn.
    if (ctx.mode === "tui" && firstPrompt) titleTopic(firstPrompt, titleModels());
  });

  pi.on("session_info_changed", (_event, context) => {
    ctx = context;
    sync();
  });

  pi.on("agent_start", (_event, context) => {
    ctx = context;
    running = true;
    tick = 0;
    sync();
    lookupRelay();
  });

  pi.on("agent_settled", (_event, context) => {
    ctx = context;
    running = false;
    prompts = 0;
    runningTools.clear();
    sync();
  });

  pi.on("tool_execution_start", (event: any) => {
    runningTools.set(event.toolCallId, { tool: event.toolName, start: Date.now() });
    render();
  });

  pi.on("tool_execution_end", (event: any) => {
    runningTools.delete(event.toolCallId);
    render();
  });

  // A blocking prompt means pi is waiting on the user, so show the idle glyph.
  pi.on("ui_prompt_start", (_event, context) => {
    ctx = context;
    prompts++;
    sync();
  });

  pi.on("ui_prompt_end", (_event, context) => {
    ctx = context;
    prompts = Math.max(0, prompts - 1);
    sync();
  });

  // A relay or extension turn starts a run without an input event, so the run start is the hook.
  // Every turn re-derives the title while a title model is there to spend, so it never stands on the
  // session's first prompt; with none, the first prompt stays the title for the whole session.
  pi.on("before_agent_start", (event, context) => {
    ctx = context;
    // The title is terminal-only, so no provider call in print, json or rpc mode.
    if (ctx.mode !== "tui") return;
    const prompt = promptText(event).trim();
    if (!prompt) return;
    firstPrompt ||= prompt;
    const models = titleModels();
    if (!models.length) {
      // Nothing to spend on a title: the first prompt is the title, shown as soon as it is known.
      sync();
      return;
    }
    turnPrompt = prompt;
    titleTopic(prompt, models);
  });

  pi.on("session_shutdown", (event) => {
    stopTimer();
    generation++;
    if (event.reason !== "quit") return;
    clearTimeout(relayRetry);
    try {
      ctx?.ui?.setTitle("");
      shown = "";
    } catch {}
  });
}
