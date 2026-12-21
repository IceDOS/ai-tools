import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { clearTool, livePath, parseAccounts, readLive, readTool, saveTool, toolPath, writeLive } from "../live.ts";
import { tmpRelay, tmpRoot } from "./helpers.ts";

const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");

test("toolPath sanitizes the session name and stays under tools/", () => {
  const state = tmpRoot("title-state-");
  const env: Record<string, string | undefined> = { AGENT_TITLE_STATE_DIR: state };
  const p = toolPath("../../etc/x", env)!;
  assert.equal(p, path.join(state, "tools", ".._.._etc_x.json"));
  assert.equal(path.dirname(p), path.join(state, "tools"));
  assert.equal(toolPath("a b/c.d-e_f", env), path.join(state, "tools", "a_b_c.d-e_f.json"));
  assert.equal(toolPath("", env), undefined);
  const xdg = tmpRoot("title-xdg-");
  assert.equal(toolPath("s", { XDG_RUNTIME_DIR: xdg }), path.join(xdg, "antigravity-title", "tools", "s.json"));
});

test("readTool rejects bad JSON, a missing tool and a dead pid", async () => {
  const state = tmpRoot("title-state-");
  const env: Record<string, string | undefined> = { AGENT_TITLE_STATE_DIR: state };
  const toolFile = toolPath("sess", env)!;
  fs.mkdirSync(path.dirname(toolFile), { recursive: true });
  fs.writeFileSync(toolFile, "{nope");
  assert.equal(readTool("sess", env), undefined);
  fs.writeFileSync(toolFile, JSON.stringify({ start_ts: 1 }));
  assert.equal(readTool("sess", env), undefined);
  const child = spawn("true");
  const dead = await new Promise<number>((res) => child.on("exit", () => res(child.pid!)));
  fs.writeFileSync(toolFile, JSON.stringify({ tool: "Bash", start_ts: 1, pid: dead }));
  assert.equal(readTool("sess", env), undefined);
  assert.ok(!fs.existsSync(toolFile));
  fs.writeFileSync(toolFile, JSON.stringify({ tool: "Bash", start_ts: 1, pid: process.pid }));
  assert.equal(readTool("sess", env)?.tool, "Bash");
});

test("clearTool with a different id keeps the record", () => {
  const state = tmpRoot("title-state-");
  const env: Record<string, string | undefined> = { AGENT_TITLE_STATE_DIR: state };
  const rec = { tool: "Bash", start_ts: 123, id: "c1", detail: "run", pid: process.pid };
  saveTool("sess", rec, env);
  clearTool("sess", "c2", env);
  assert.deepEqual(readTool("sess", env), rec);
  clearTool("sess", "c1", env);
  assert.equal(readTool("sess", env), undefined);
});

test("writeLive writes once while the rounded context is unchanged, and forget removes it", async () => {
  const { root, relay, alive } = tmpRelay();
  const r = relay.register({ kind: "claude", pid: 100, cwd: "/x" });
  writeLive(root, r.id, { model: "opus", provider: "claude", contextPct: 61.6 });
  const file = livePath(root, r.id);
  assert.equal(file, `${root}-live/${r.id}.json`);
  assert.equal(readLive(root, r.id)?.contextPct, 62);
  const first = fs.readFileSync(file, "utf8");
  await new Promise((res) => setTimeout(res, 5));
  writeLive(root, r.id, { model: "opus", provider: "claude", contextPct: 62.4 });
  assert.equal(fs.readFileSync(file, "utf8"), first);
  try {
    writeLive(root, r.id, { model: "sonnet", provider: "claude", contextPct: 62 });
    assert.equal(readLive(root, r.id)?.model, "sonnet");
    writeLive(root, r.id, { model: "sonnet", provider: "claude", contextPct: 62, effort: "high" });
    assert.equal(readLive(root, r.id)?.effort, "high");
    alive.delete(100);
    relay.sessions();
    assert.ok(!fs.existsSync(file));
  } finally {
    fs.rmSync(`${root}-live`, { recursive: true, force: true });
  }
});

test("parseAccounts reads provider=tag pairs and skips bad entries", () => {
  assert.deepEqual(parseAccounts("claude=work,bad,opencode-go=opencode.x"), { claude: "work", "opencode-go": "opencode.x" });
  assert.deepEqual(parseAccounts(undefined), {});
  assert.deepEqual(parseAccounts(" =x,a="), {});
});
