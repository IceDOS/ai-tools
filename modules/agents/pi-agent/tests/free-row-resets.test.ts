// Run: node --experimental-transform-types --test tests/free-row-resets.test.ts
// The free row must only count down a 429 it can still believe: a stale reset
// time under `limited: false` is hidden, and a reply served from the pool hides
// a published 429 until the collector republishes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { visibleWidth } from "@earendil-works/pi-tui";

const agentDir = mkdtempSync(join(tmpdir(), "free-row-resets-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

const shared = await import("../extensions/cost-footer/shared.ts");
const costFooter = (await import("../extensions/cost-footer/index.ts")).default;

const MODEL = {
  provider: "opencode-free",
  id: "deepseek-v4.1-flash-free",
  reasoning: true,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
// Two providers, but only one serves this id, so the model cell needs no provider.
const PROVIDERS = [{ provider: "opencode-free", id: "deepseek-v4.1-flash-free" }, { provider: "anthropic", id: "claude" }];
const key = shared.keyOf(MODEL.provider, MODEL.id);
const pool = shared.freePoolOf(MODEL.id);
const RATE_LIMIT = { at: Date.now() - 60_000, retryAfter: 3 * 3600 };
const future = Date.now() + 3 * 3600 * 1000;

const strip = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, "");
const resetText = (line: string) => /resets|limited/.test(line);

async function row(opts: {
  free: any;
  rateLimit?: boolean;
  served?: boolean;
  early429?: boolean;
  late429?: boolean;
  usage?: { input: number; output: number };
}) {
  let widget: any;
  const statuses: Record<string, string | undefined> = {};
  const h: Record<string, Function> = {};
  costFooter({ on: (n: string, f: Function) => { h[n] = f; }, registerCommand: () => {} } as any);
  const entries = [
    {
      type: "message",
      message: {
        role: "assistant",
        usage: { input: opts.usage?.input ?? 0, output: opts.usage?.output ?? 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      },
    },
  ];
  const ctx = {
    hasUI: true,
    model: MODEL,
    thinkingLevel: "max",
    modelRegistry: { getAvailable: () => PROVIDERS },
    sessionManager: {
      getBranch: () => entries,
      getEntries: () => entries,
      getCwd: () => "/tmp",
    },
    ui: {
      setWidget: (_id: string, c: any) => { widget = c; },
      setStatus: (k: string, v: string | undefined) => { statuses[k] = v; },
      // Stands in for pi's theme, so a token shows up as SGR the strip() below removes.
      theme: { fg: (token: string, s: string) => `\u001b[3${token === "dim" ? 2 : 1}m${s}\u001b[0m`, bold: (s: string) => s },
      notify: () => {},
    },
    isIdle: () => true,
  };
  mkdirSync(shared.stateDir(), { recursive: true });
  // Our pid keeps ensureCollector quiet; a real collector would overwrite the state published below.
  writeFileSync(shared.statePidFile(key), String(process.pid));
  await h.session_start({}, ctx);
  const publish = (free: any) =>
    writeFileSync(
      shared.stateFile(key),
      JSON.stringify({
        provider: MODEL.provider,
        model: MODEL.id,
        quota: { usage: null, hist: {}, fetchedAt: Date.now() },
        free,
        updatedAt: Date.now(),
      }),
    );
  publish(opts.free);
  const rtf = shared.rateLimitFile(pool);
  if (opts.rateLimit) writeFileSync(rtf, JSON.stringify(RATE_LIMIT));
  await h.session_start({}, ctx);
  if (opts.early429) {
    h.after_provider_response({ status: 429, headers: { "retry-after": "10800" } }, ctx);
    await h.session_start({}, ctx);
  }
  h.message_end(
    {
      message: opts.served
        ? { role: "assistant", provider: MODEL.provider, usage: { output: 12 } }
        : { role: "assistant", provider: "anthropic", usage: { output: 12 } },
    },
    ctx,
  );
  if (opts.late429) h.after_provider_response({ status: 429, headers: { "retry-after": "10800" } }, ctx);
  if (opts.late429) await h.session_start({}, ctx);
  const raw = widget().render(214)[0];
  const line = strip(raw).trimEnd();
  const pinned = String(process.env.PI_STATUS_RIGHT ?? "").split(",");
  // The sampler interval would keep node alive after the last test.
  await h.session_shutdown({}, ctx);
  return { line, raw, rateLimitFile: existsSync(rtf), statuses, pinned };
}

const base = { pool, cache: 252, since: 0, ip: "134.82.75.167", fetchedAt: Date.now() };
test.after(() => rmSync(agentDir, { recursive: true, force: true }));

test("a stale resetAt under limited:false renders no countdown", async () => {
  const { line } = await row({ free: { ...base, limited: false, resetAt: future } });
  assert.ok(line.includes("reqs 252"), line);
  assert.ok(!resetText(line), line);
});

test("a limited bucket with a reset time still counts down", async () => {
  const { line } = await row({ free: { ...base, limited: true, resetAt: future } });
  assert.match(line, /resets 2h59m|resets 3h0m/);
});

test("limited with no reset time reads 'limited'", async () => {
  const { line } = await row({ free: { ...base, limited: true, resetAt: null } });
  assert.ok(line.includes("limited"), line);
});

test("a cloud reply leaves a published 429 alone", async () => {
  const { line, rateLimitFile } = await row({
    free: { ...base, limited: true, resetAt: future },
    rateLimit: true,
  });
  assert.ok(resetText(line), line);
  assert.equal(rateLimitFile, true);
});

test("a reply served from the pool hides the published 429 and drops the event", async () => {
  const { line, rateLimitFile } = await row({
    free: { ...base, limited: true, resetAt: future },
    rateLimit: true,
    served: true,
  });
  assert.ok(!resetText(line), line);
  assert.equal(rateLimitFile, false);
});

test("our own 429 shows at once, and a later reply clears it", async () => {
  const shown = await row({ free: { ...base, limited: false, resetAt: null }, early429: true });
  assert.ok(resetText(shown.line), shown.line);
  const cleared = await row({
    free: { ...base, limited: false, resetAt: null },
    early429: true,
    served: true,
  });
  assert.ok(!resetText(cleared.line), cleared.line);
});

test("a 429 after a served reply brings the countdown back", async () => {
  const { line, rateLimitFile } = await row({
    free: { ...base, limited: true, resetAt: future },
    rateLimit: true,
    served: true,
    late429: true,
  });
  assert.ok(resetText(line), line);
  assert.equal(rateLimitFile, true);
});

test("the model cell is a status pinned next to the tunnel, not a row of its own", async () => {
  const { raw, statuses, pinned } = await row({ free: { ...base, limited: false, resetAt: future } });
  const model = "deepseek-v4.1-flash-free • max";
  assert.equal(visibleWidth(raw), 214);
  // The status carries the id, the row's dim dot and the level; the footer patch pins it right.
  assert.equal(strip(statuses.model ?? ""), model);
  assert.ok(String(statuses.model).includes("\u001b["), "the dot is themed, not plain text");
  assert.ok(pinned.includes("model"), String(pinned));
  assert.ok(!strip(raw).includes("deepseek"), strip(raw));
});

test("cells read folder, reqs, token totals, and the row ends at the last cell", async () => {
  const { line } = await row({
    free: { ...base, limited: false, resetAt: future },
    usage: { input: 23000, output: 304 },
  });
  assert.equal(line, "tmp • reqs 252 • ↑23k ↓304", line);
});
