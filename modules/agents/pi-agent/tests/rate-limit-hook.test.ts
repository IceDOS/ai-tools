import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lib, type Entry } from "../extensions/rate-limit-hook.ts";

const failed = (errorMessage: string, provider = "opencode") => ({
  role: "assistant",
  stopReason: "error",
  errorMessage,
  provider,
  model: "m",
});
const fresh = () => ({ timeouts: 0, retries: 0 });
const entry = (over: Partial<Entry> = {}): Entry => ({
  command: ["true"],
  providers: ["opencode"],
  errorKinds: ["rate_limit"],
  timeoutMs: 120000,
  ...over,
});
const ctx = { cwd: "/w", sessionManager: { getSessionId: () => "s1" }, hasUI: false, ui: { notify() {} } };

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function script(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "rate-limit-hook-"));
  tempDirs.push(dir);
  const path = join(dir, "hook.sh");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return { dir, path };
}

test("classify sorts errors into kinds", () => {
  assert.equal(lib.classify(failed("429 Too Many Requests"), fresh()), "rate_limit");
  assert.equal(lib.classify(failed("Rate limit exceeded"), fresh()), "rate_limit");
  assert.equal(lib.classify(failed("FreeUsageLimitError: 429"), fresh()), "usage_limit");
  assert.equal(lib.classify(failed("HTTP 404 not found"), fresh()), "not_found");
  assert.equal(lib.classify(failed("request id 14290"), fresh()), null);
  assert.equal(lib.classify({ role: "assistant", stopReason: "stop" }, fresh()), null);
  assert.equal(lib.classify({ role: "user", stopReason: "error", errorMessage: "429" }, fresh()), null);
});

test("connection failures are their own kind", () => {
  const reset =
    "Connection error.: TypeError: ECONNRESET: The socket connection was closed unexpectedly. " +
    "For more information, pass `verbose: true` in the second argument to fetch()";
  assert.equal(lib.classify(failed(reset), fresh()), "connection");
  assert.equal(lib.classify(failed("fetch failed"), fresh()), "connection");
  assert.equal(lib.classify(failed("socket hang up"), fresh()), "connection");
  assert.equal(lib.classify(failed("FreeUsageLimitError: connection error"), fresh()), "usage_limit");
  assert.equal(lib.classifyText("Compaction failed: write EPIPE"), "connection");
  assert.equal(lib.classifyText("Summary failed: 429 rate limited"), "rate_limit");
  assert.equal(lib.classifyText("Compaction failed: Already compacted"), null);
});

test("only the second timeout in a prompt counts", () => {
  const state = fresh();
  assert.equal(lib.classify(failed("request timed out"), state), null);
  assert.equal(lib.classify(failed("ETIMEDOUT"), state), "timeout");
  assert.equal(lib.classify(failed("request timed out"), state), null);
});

test("entriesFor filters by provider and kind", () => {
  const hooks = [
    entry({ command: ["a"] }),
    entry({ command: ["b"], providers: ["other"] }),
    entry({ command: ["c"], errorKinds: ["usage_limit", "rate_limit"] }),
  ];
  const names = (provider: string, kind: string) =>
    lib.entriesFor(hooks, provider, kind as any).map((e) => e.command[0]);
  assert.deepEqual(names("opencode", "rate_limit"), ["a", "c"]);
  assert.deepEqual(names("opencode", "usage_limit"), ["c"]);
  assert.deepEqual(names("other", "rate_limit"), ["b"]);
  assert.deepEqual(names("other", "not_found"), []);
});

test("payload has the documented keys", () => {
  assert.deepEqual(lib.payload(ctx, failed("429"), "rate_limit"), {
    hook_event_name: "RateLimit",
    notification_type: "",
    cwd: "/w",
    session_id: "s1",
    permission_mode: "",
    provider: "opencode",
    model: "m",
    errorKind: "rate_limit",
    errorMessage: "429",
    retry: 0,
  });
});

test("runHook passes the payload on stdin and reports exit 0", async () => {
  const { dir, path } = script(`cat > "$(dirname "$0")/stdin"`);
  assert.equal(await lib.runHook(entry({ command: [path] }), '{"x":1}'), true);
  assert.equal(readFileSync(join(dir, "stdin"), "utf8"), '{"x":1}');
});

test("runHook counts a non-zero exit and a missing program as failures", async () => {
  const { path } = script("exit 1");
  assert.equal(await lib.runHook(entry({ command: [path] }), "{}"), false);
  assert.equal(await lib.runHook(entry({ command: ["/nonexistent/hook"] }), "{}"), false);
});

test("runHook kills the whole process group on timeout", async () => {
  const { dir, path } = script(`sleep 30 & echo $! > "$(dirname "$0")/child"; wait`);
  const started = Date.now();
  assert.equal(await lib.runHook(entry({ command: [path], timeoutMs: 300 }), "{}"), false);
  assert.ok(Date.now() - started < 5000);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const child = Number(readFileSync(join(dir, "child"), "utf8"));
  assert.throws(() => process.kill(child, 0));
});

async function waitForFile(p: string, timeoutMs = 2000) {
  const start = Date.now();
  while (!existsSync(p) && Date.now() - start < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("runHook kills the whole process group on SIGINT", async () => {
  const { dir, path } = script(`sleep 30 & echo $! > "$(dirname "$0")/child"; wait`);
  const promise = lib.runHook(entry({ command: [path], timeoutMs: 10000 }), "{}");
  await waitForFile(join(dir, "child"));
  process.emit("SIGINT");
  assert.equal(await promise, false);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const child = Number(readFileSync(join(dir, "child"), "utf8"));
  assert.throws(() => process.kill(child, 0));
});

test("runHook kills the whole process group on abort signal", async () => {
  const { dir, path } = script(`sleep 30 & echo $! > "$(dirname "$0")/child"; wait`);
  const controller = new AbortController();
  const promise = lib.runHook(entry({ command: [path], timeoutMs: 10000 }), "{}", controller.signal);
  await waitForFile(join(dir, "child"));
  controller.abort();
  assert.equal(await promise, false);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const child = Number(readFileSync(join(dir, "child"), "utf8"));
  assert.throws(() => process.kill(child, 0));
});

test("graceful SIGKILL escalation kills descendants that ignore SIGTERM even if leader exits", async () => {
  const { dir, path } = script(`(trap '' TERM; exec sleep 20) & echo $! > "$(dirname "$0")/child"; wait`);
  const promise = lib.runHook(entry({ command: [path], timeoutMs: 10000 }), "{}");
  await waitForFile(join(dir, "child"));
  process.emit("SIGINT");
  assert.equal(await promise, false);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const child = Number(readFileSync(join(dir, "child"), "utf8"));
  assert.doesNotThrow(() => process.kill(child, 0));
  await new Promise((resolve) => setTimeout(resolve, 2000));
  assert.throws(() => process.kill(child, 0));
});

test("runHook with already-aborted signal returns false immediately", async () => {
  const controller = new AbortController();
  controller.abort();
  assert.equal(await lib.runHook(entry(), "{}", controller.signal), false);
});

test("SIGINT during hook cancels messageEnd loop without running next hook", async () => {
  const seen: string[] = [];
  const handlers = lib.createHandlers([entry({ command: ["a"] }), entry({ command: ["b"] })], async (e) => {
    seen.push(e.command[0]);
    process.emit("SIGINT");
    return false;
  });
  assert.equal(await handlers.messageEnd({ message: failed("429") }, ctx), undefined);
  assert.deepEqual(seen, ["a"]);
});

test("notification mentions Esc to cancel", async () => {
  const notes: string[] = [];
  const mockCtx = { ...ctx, hasUI: true, ui: { notify(m: string) { notes.push(m); } } };
  const handlers = lib.createHandlers([entry()], async () => true);
  await handlers.messageEnd({ message: failed("429") }, mockCtx);
  assert.ok(notes.some((n) => n.includes("press Esc to cancel")));
});

test("a hook that exits 0 turns an error pi would not retry into one it retries", async () => {
  const { isRetryableAssistantError } = await import(process.env.PI_AI_RETRY!);
  const handlers = lib.createHandlers([entry({ errorKinds: ["usage_limit"] })], async () => true);
  const original = failed("FreeUsageLimitError: free usage exceeded");
  const result = await handlers.messageEnd({ message: original }, ctx);
  assert.equal(result?.message.errorMessage, "rate limit: opencode hook ran (usage_limit), retrying");
  assert.equal(isRetryableAssistantError(original), false);
  assert.equal(isRetryableAssistantError(result!.message), true);
});

test("one hook run per prompt until agent_settled", async () => {
  let runs = 0;
  const handlers = lib.createHandlers([entry()], async () => {
    runs += 1;
    return true;
  });
  assert.ok(await handlers.messageEnd({ message: failed("429") }, ctx));
  assert.equal(await handlers.messageEnd({ message: failed("429") }, ctx), undefined);
  assert.equal(runs, 1);
  handlers.settled();
  assert.ok(await handlers.messageEnd({ message: failed("429") }, ctx));
  assert.equal(runs, 2);
});

test("allows multiple retries up to maxRetries", async () => {
  let runs = 0;
  const handlers = lib.createHandlers([entry()], async () => {
    runs += 1;
    return true;
  }, 3);
  assert.ok(await handlers.messageEnd({ message: failed("429") }, ctx));
  assert.ok(await handlers.messageEnd({ message: failed("429") }, ctx));
  assert.ok(await handlers.messageEnd({ message: failed("429") }, ctx));
  assert.equal(await handlers.messageEnd({ message: failed("429") }, ctx), undefined);
  assert.equal(runs, 3);
});

test("maxRetries 0 retries until the hook fails", async () => {
  let runs = 0;
  const handlers = lib.createHandlers([entry()], async () => {
    runs += 1;
    return runs < 5;
  }, 0);
  assert.ok(await handlers.messageEnd({ message: failed("429") }, ctx));
  assert.ok(await handlers.messageEnd({ message: failed("429") }, ctx));
  assert.ok(await handlers.messageEnd({ message: failed("429") }, ctx));
  assert.ok(await handlers.messageEnd({ message: failed("429") }, ctx));
  assert.equal(await handlers.messageEnd({ message: failed("429") }, ctx), undefined);
  assert.equal(runs, 5);
});

test("failed hooks leave the message alone and every matching entry is tried", async () => {
  const seen: string[] = [];
  const handlers = lib.createHandlers([entry({ command: ["a"] }), entry({ command: ["b"] })], async (e) => {
    seen.push(e.command[0]);
    return false;
  });
  assert.equal(await handlers.messageEnd({ message: failed("429") }, ctx), undefined);
  assert.deepEqual(seen, ["a", "b"]);
});

test("runs in child subagents (PI_RLM_DEPTH set)", async () => {
  process.env.PI_RLM_DEPTH = "1";
  try {
    let runs = 0;
    const handlers = lib.createHandlers([entry()], async () => {
      runs += 1;
      return true;
    });
    assert.ok(await handlers.messageEnd({ message: failed("429") }, ctx));
    assert.equal(runs, 1);
  } finally {
    delete process.env.PI_RLM_DEPTH;
  }
});

test("other providers, other kinds and successes run nothing", async () => {
  let runs = 0;
  const handlers = lib.createHandlers([entry()], async () => {
    runs += 1;
    return true;
  });
  assert.equal(await handlers.messageEnd({ message: failed("429", "anthropic") }, ctx), undefined);
  assert.equal(await handlers.messageEnd({ message: failed("FreeUsageLimitError") }, ctx), undefined);
  assert.equal(await handlers.messageEnd({ message: { role: "assistant", stopReason: "stop" } }, ctx), undefined);
  assert.equal(runs, 0);
});

const model = (id: string, input = 0, provider = "opencode") => ({ provider, id, cost: { input, output: input } });
function fallbackSetup(back = "prompt", models: string[] = ["a", "b"]) {
  const live = { model: model("m") as ReturnType<typeof model> | undefined };
  const registry = [model("m"), model("paid", 3), model("a"), model("b"), model("x", 0, "other")];
  const switched: string[] = [];
  const fctx = {
    ...ctx,
    get model() { return live.model; },
    modelRegistry: { getAvailable: () => registry },
  };
  const handlers = lib.createHandlers([entry({ errorKinds: ["rate_limit", "usage_limit"] })], async () => false, 0, {
    models,
    back,
    switchModel: async (m) => {
      switched.push(`${m.provider}/${m.id}`);
      live.model = registry.find((r) => r.provider === m.provider && r.id === m.id);
      return true;
    },
  });
  return { live, fctx, handlers, switched };
}

test("failed hooks fall back to the next listed model and retry", async () => {
  const { isRetryableAssistantError } = await import(process.env.PI_AI_RETRY!);
  const { fctx, handlers, switched } = fallbackSetup();
  const result = await handlers.messageEnd({ message: failed("FreeUsageLimitError: free usage exceeded") }, fctx);
  assert.deepEqual(switched, ["opencode/a"]);
  assert.equal(isRetryableAssistantError(result!.message), true);
  // a is limited too: b next, then nothing left this prompt.
  await handlers.messageEnd({ message: { ...failed("429"), model: "a" } }, fctx);
  assert.equal(await handlers.messageEnd({ message: { ...failed("429"), model: "b" } }, fctx), undefined);
  assert.deepEqual(switched, ["opencode/a", "opencode/b"]);
});

test("fallback returns to the original model on the next prompt unless the user switched", async () => {
  const s = fallbackSetup();
  await s.handlers.messageEnd({ message: failed("429") }, s.fctx);
  await s.handlers.input();
  assert.deepEqual(s.switched, ["opencode/a", "opencode/m"]);

  const u = fallbackSetup();
  await u.handlers.messageEnd({ message: failed("429") }, u.fctx);
  u.live.model = model("paid", 3);
  await u.handlers.input();
  assert.deepEqual(u.switched, ["opencode/a"]);
});

test("fallback with back=stay keeps the fallback model", async () => {
  const { fctx, handlers, switched } = fallbackSetup("stay");
  await handlers.messageEnd({ message: failed("429") }, fctx);
  await handlers.input();
  assert.deepEqual(switched, ["opencode/a"]);
});

test("an empty fallback list never switches models", async () => {
  const { fctx, handlers, switched } = fallbackSetup("prompt", []);
  assert.equal(await handlers.messageEnd({ message: failed("429") }, fctx), undefined);
  assert.deepEqual(switched, []);
});

test("an explicit fallback list keeps its order, takes provider/id or bare ids, and skips unknown models", () => {
  const available = [model("a"), model("b"), model("x", 0, "other")];
  assert.deepEqual(
    lib.candidates(["other/x", "b", "missing"], "opencode", available).map((m) => `${m.provider}/${m.id}`),
    ["other/x", "opencode/b"],
  );
  assert.equal(lib.returnAfter("15m"), 900_000);
  assert.equal(lib.returnAfter("prompt"), undefined);
});

function compactSetup(fallback?: Parameters<typeof lib.createHandlers>[3], run = async () => true, maxRetries = 0) {
  const calls: { customInstructions?: string }[] = [];
  const notes: string[] = [];
  const available = [model("m"), model("a")];
  const live = { model: model("m") as ReturnType<typeof model> | undefined };
  const cctx = {
    ...ctx,
    get model() { return live.model; },
    modelRegistry: { getAvailable: () => available },
    hasUI: true,
    ui: { notify(m: string) { notes.push(m); } },
    isIdle: () => true,
    compact(options?: { customInstructions?: string }) { calls.push(options ?? {}); },
  };
  const handlers = lib.createHandlers([entry({ errorKinds: ["rate_limit", "connection"] })], run, maxRetries, fallback);
  const failedEvent = (errorMessage: string, more = {}) => ({
    reason: "manual",
    errorMessage,
    aborted: false,
    willRetry: false,
    fromExtension: false,
    ...more,
  });
  return { calls, notes, cctx, handlers, live, failedEvent };
}

test("a rate-limited compaction runs the hook and compacts again", async () => {
  const { calls, cctx, handlers, failedEvent, notes } = compactSetup();
  await handlers.compactFailed(failedEvent("Compaction failed: 429 Too Many Requests"), cctx);
  assert.equal(calls.length, 1);
  assert.ok(notes.some((n) => n.includes("compacting again")));
});

test("a connection failure during compaction rotates too", async () => {
  const seen: string[] = [];
  const { calls, cctx, handlers, failedEvent } = compactSetup({}, async (_e, body) => {
    seen.push(JSON.parse(body).errorKind);
    return true;
  });
  await handlers.compactFailed(failedEvent("Compaction failed: fetch failed"), cctx);
  assert.deepEqual(seen, ["connection"]);
  assert.equal(calls.length, 1);
});

test("aborted, extension-built and unrelated compaction failures do nothing", async () => {
  let runs = 0;
  const { calls, cctx, handlers, failedEvent } = compactSetup({}, async () => {
    runs += 1;
    return true;
  });
  await handlers.compactFailed(failedEvent("Compaction failed: 429", { aborted: true }), cctx);
  await handlers.compactFailed(failedEvent(undefined as any, { aborted: true }), cctx);
  await handlers.compactFailed(failedEvent("Compaction failed: 429", { fromExtension: true }), cctx);
  await handlers.compactFailed(failedEvent("Compaction failed: Nothing to compact (session too small)"), cctx);
  assert.equal(runs, 0);
  assert.equal(calls.length, 0);
});

test("a failed compaction retry falls back to another model", async () => {
  const switched: string[] = [];
  const { calls, cctx, handlers, failedEvent } = compactSetup({
    models: ["a"],
    back: "prompt",
    switchModel: async (m) => { switched.push(m.id); return true; },
  }, async () => false);
  await handlers.compactFailed(failedEvent("Compaction failed: 429"), cctx);
  assert.deepEqual(switched, ["a"]);
  assert.equal(calls.length, 1);
});

test("no fallback and a failed hook leave the compaction alone", async () => {
  const { calls, cctx, handlers, failedEvent } = compactSetup(undefined, async () => false);
  await handlers.compactFailed(failedEvent("Compaction failed: 429"), cctx);
  assert.equal(calls.length, 0);
});

test("compaction retries stop at maxRetries and start over after a success", async () => {
  const { calls, cctx, handlers, failedEvent } = compactSetup(undefined, async () => true, 2);
  const event = failedEvent("Compaction failed: 429");
  await handlers.compactFailed(event, cctx);
  await handlers.compactFailed(event, cctx);
  await handlers.compactFailed(event, cctx);
  assert.equal(calls.length, 2);
  handlers.compacted();
  await handlers.compactFailed(event, cctx);
  assert.equal(calls.length, 3);
});

test("an unlimited retry setting still caps the compaction loop", async () => {
  const { calls, cctx, handlers, failedEvent } = compactSetup(undefined, async () => true, 0);
  const event = failedEvent("Compaction failed: 429");
  for (let i = 0; i < 20; i++) await handlers.compactFailed(event, cctx);
  assert.equal(calls.length, 10);
});

test("compaction retries keep the instructions of the failed attempt", async () => {
  const { calls, cctx, handlers, failedEvent } = compactSetup();
  handlers.beforeCompact({ customInstructions: "keep the plan" });
  await handlers.compactFailed(failedEvent("Compaction failed: 429"), cctx);
  assert.deepEqual(calls, [{ customInstructions: "keep the plan" }]);
});

test("a compaction that fails while the session is busy retries once it settles", async () => {
  const { calls, cctx, handlers, failedEvent } = compactSetup();
  let idle = false;
  const busy = { ...cctx, isIdle: () => idle };
  handlers.beforeCompact({ customInstructions: "keep the plan" });
  await handlers.compactFailed(failedEvent("Compaction failed: 429", { reason: "threshold" }), busy);
  assert.equal(calls.length, 0);
  idle = true;
  handlers.settled();
  assert.deepEqual(calls, [{ customInstructions: "keep the plan" }]);
});

test("another provider's compaction failure runs nothing", async () => {
  const { calls, cctx, handlers, failedEvent } = compactSetup();
  await handlers.compactFailed(failedEvent("Compaction failed: 429"), { ...cctx, model: model("m", 0, "anthropic") });
  assert.equal(calls.length, 0);
});

test("an aborted settle drops the parked compaction retry", async () => {
  const { calls, cctx, handlers, failedEvent } = compactSetup();
  await handlers.compactFailed(failedEvent("Compaction failed: 429"), { ...cctx, isIdle: () => false });
  handlers.settled(true);
  assert.equal(calls.length, 0);
});

test("a session reset drops the parked compaction retry", async () => {
  const { calls, cctx, handlers, failedEvent } = compactSetup();
  await handlers.compactFailed(failedEvent("Compaction failed: 429"), { ...cctx, isIdle: () => false });
  handlers.reset();
  handlers.settled(false);
  assert.equal(calls.length, 0);
});

test("a parked retry is dropped when the session is still busy when it settles", async () => {
  const { calls, cctx, handlers, failedEvent } = compactSetup();
  const busy = { ...cctx, isIdle: () => false };
  await handlers.compactFailed(failedEvent("Compaction failed: 429"), busy);
  handlers.settled(false);
  assert.equal(calls.length, 0);
});

test("a non-aborted settle clears the compaction retry count and the cap notice", async () => {
  const notes: string[] = [];
  const { calls, cctx, handlers, failedEvent } = compactSetup(undefined, async () => true, 1);
  const withNotes = { ...cctx, ui: { notify: (m: string) => notes.push(m), onTerminalInput: () => () => {} } };
  const event = failedEvent("Compaction failed: 429");
  await handlers.compactFailed(event, withNotes);
  await handlers.compactFailed(event, withNotes);
  assert.equal(calls.length, 1);
  assert.ok(notes.some((n) => n.includes("still limited after 1 rotations")));
  handlers.settled(false);
  await handlers.compactFailed(event, withNotes);
  assert.equal(calls.length, 2);
});

test("the Esc predicate takes kitty and modifyOtherKeys forms but not Ctrl+Esc", () => {
  for (const data of ["\u001b", "\x1b[27u", "\x1b[27;1u", "\x1b[27;1:3u", "\x1b[27;65u", "\x1b[27;129u"])
    assert.equal(lib.isEscape(data), true, data);
  for (const data of ["\x1b[27;5u", "\x1b[27;69u", "\x1b[27;2u", "\x1b[A", "a"]) assert.equal(lib.isEscape(data), false, data);
});

test("Esc in every encoding aborts a compaction hook and skips the retry", async () => {
  for (const esc of ["\u001b", "\u001b[27u", "\u001b[27;1u"]) await escAborts(esc);
});

async function escAborts(key: string) {
  let handler: ((d: string) => { consume?: boolean } | undefined) | undefined;
  let unsubscribed = 0;
  const compacts: unknown[] = [];
  const cctx = {
    ...ctx,
    model: { provider: "opencode", id: "m" },
    isIdle: () => true,
    compact(options: unknown) { compacts.push(options); },
    hasUI: true,
    ui: {
      notify() {},
      onTerminalInput(h: typeof handler) { handler = h; return () => { unsubscribed += 1; }; },
    },
  };
  const handlers = lib.createHandlers([entry()], async (_e, _b, signal) => {
    assert.ok(handler?.(key)?.consume);
    assert.equal(signal?.aborted, true);
    return false;
  });
  await handlers.compactFailed({ reason: "manual", errorMessage: "Compaction failed: 429", aborted: false }, cctx);
  assert.equal(unsubscribed, 1);
  // The abort must skip the retry, not just cancel the hook.
  assert.deepEqual(compacts, []);
}

test("each retry rewrites one status line instead of adding chat notices, cleared on settle", async () => {
  const notes: string[] = [];
  const statuses: Array<string | undefined> = [];
  const uiCtx = {
    ...ctx,
    hasUI: true,
    ui: { notify: (m: string) => notes.push(m), setStatus: (key: string, text: string | undefined) => { assert.equal(key, "rate-limit"); statuses.push(text); } },
  };
  const handlers = lib.createHandlers([entry()], async () => true, 0);
  await handlers.messageEnd({ message: failed("429") }, uiCtx);
  await handlers.messageEnd({ message: failed("429") }, uiCtx);
  assert.deepEqual(notes, []);
  assert.ok(statuses.some((s) => s?.includes("press Esc to cancel")));
  assert.equal(statuses.at(-1), "rate-limit hook ran for opencode (rate_limit), retrying");
  handlers.settled(false);
  assert.equal(statuses.at(-1), undefined);
});

test("the retry notice clears when the retried attempt lands, not only at settle", async () => {
  const statuses: Array<string | undefined> = [];
  const uiCtx = {
    ...ctx,
    hasUI: true,
    ui: { notify() {}, setStatus: (key: string, text: string | undefined) => { assert.equal(key, "rate-limit"); statuses.push(text); } },
  };
  const handlers = lib.createHandlers([entry()], async () => true, 0);
  await handlers.messageEnd({ message: failed("429") }, uiCtx);
  assert.equal(statuses.at(-1), "rate-limit hook ran for opencode (rate_limit), retrying");
  // pi emits message_end for the retried attempt; the notice must not outlive it.
  await handlers.messageEnd({ message: { role: "assistant", stopReason: "stop", provider: "opencode", model: "m" } }, uiCtx);
  assert.equal(statuses.at(-1), undefined);
});
