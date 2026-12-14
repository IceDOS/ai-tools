import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { Relay, capText, formatMessage, pidAlive, procState, type Message } from "../core.ts";
import { resolveTarget, runCli, runWeb, scriptParent, RingBuffer, formatDuration } from "../cli.ts";
import { runHook } from "../hook.ts";
import { peersText } from "../tools.ts";
import { tmpRelay } from "./helpers.ts";

const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");

const cliPath = path.resolve(import.meta.dirname, "../cli.ts");

function runCliCmd(args: string[], env: Record<string, string | undefined> = {}, stdinText?: string) {
  const finalEnv = { ...process.env, ...env };
  if (finalEnv.AGENT_RELAY_ROOT && !finalEnv.AGENT_RELAY_STATE) {
    finalEnv.AGENT_RELAY_STATE = path.join(finalEnv.AGENT_RELAY_ROOT, "state");
  }
  try {
    const stdout = execFileSync(process.execPath, [cliPath, ...args], {
      env: finalEnv,
      input: stdinText,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 10_000,
    });
    return { code: 0, stdout, stderr: "" };
  } catch (err: any) {
    return {
      code: err.status ?? (err.signal ? 128 + 15 : 1),
      stdout: err.stdout?.toString() ?? "",
      stderr: err.stderr?.toString() ?? "",
    };
  }
}

test("target resolution order, ambiguous --to, no target exits 1", { timeout: 10_000 }, (t) => {
  const { relay } = tmpRelay(undefined, undefined, t);
  const a = relay.register({ kind: "claude", pid: 100, cwd: "/a", id: "aaaa1", name: "auth" });
  relay.register({ kind: "claude", pid: 200, cwd: "/b", id: "aaaa2", name: "api" });
  const c = relay.register({ kind: "agy", pid: 300, cwd: "/c", id: "cccc3" });
  relay.register({ kind: "script", pid: 400, cwd: "/s", id: "ssss4" });

  assert.equal(resolveTarget(relay, "cccc"), c.id);
  assert.equal(resolveTarget(relay, "auth"), a.id);
  assert.throws(() => resolveTarget(relay, "aaaa"), /"aaaa" is ambiguous/);
  assert.throws(() => resolveTarget(relay, "none"), /no session matches "none"/);
  assert.throws(() => resolveTarget(relay, "ssss"), /no session matches "ssss"/);

  const envWithTarget = { AGENT_RELAY_TARGET: "cccc3" };
  assert.equal(resolveTarget(relay, "auth", envWithTarget), a.id);
  assert.equal(resolveTarget(relay, undefined, envWithTarget), c.id);

  assert.equal(resolveTarget(relay, undefined, {}, 100, (p) => [p]), a.id);
  assert.throws(() => resolveTarget(relay, undefined, {}, 999, (p) => [p]), /no target session found/);
});

test("CLI target lookup via binary exits 1 on ambiguous or missing target", { timeout: 10_000 }, (t) => {
  const { relay, root, stateDir, alive } = tmpRelay(undefined, undefined, t);
  const p1 = spawn("sleep", ["30"]);
  const p2 = spawn("sleep", ["30"]);
  alive.add(p1.pid!);
  alive.add(p2.pid!);
  relay.register({ kind: "claude", pid: p1.pid!, cwd: "/a", id: "aaaa1" });
  relay.register({ kind: "claude", pid: p2.pid!, cwd: "/b", id: "aaaa2" });

  try {
    const amb = runCliCmd(["id", "--to", "aaaa"], { AGENT_RELAY_ROOT: root, AGENT_RELAY_STATE: stateDir });
    assert.equal(amb.code, 1);
    assert.match(amb.stderr, /ambiguous/);

    const missing = runCliCmd(["id", "--to", "zzzz"], { AGENT_RELAY_ROOT: root, AGENT_RELAY_STATE: stateDir });
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /no session matches/);

    const noTarget = runCliCmd(["id"], { AGENT_RELAY_ROOT: root, AGENT_RELAY_STATE: stateDir, AGENT_RELAY_TARGET: "" });
    assert.equal(noTarget.code, 1);
    assert.match(noTarget.stderr, /no target session found/);
  } finally {
    p1.kill();
    p2.kill();
  }
});

test("send from args and stdin, message shape, 64 KiB cut", { timeout: 10_000 }, (t) => {
  const { relay, root, stateDir, alive } = tmpRelay(undefined, undefined, t);
  const p = spawn("sleep", ["30"]);
  alive.add(p.pid!);
  const a = relay.register({ kind: "claude", pid: p.pid!, cwd: "/a", id: "aaaa1" });

  try {
    const res1 = runCliCmd(["send", "--to", "aaaa1", "--name", "my-job", "hello", "world"], { AGENT_RELAY_ROOT: root, AGENT_RELAY_STATE: stateDir });
    assert.equal(res1.code, 0);
    assert.equal(res1.stdout.trim(), a.id);

    const inboxA = path.join(root, "inbox", a.id);
    const files1 = fs.readdirSync(inboxA).filter((f) => f.endsWith(".json"));
    assert.equal(files1.length, 1);
    const msg1 = JSON.parse(fs.readFileSync(path.join(inboxA, files1[0]), "utf8")) as Message;
    assert.equal(msg1.v, 1);
    assert.equal(msg1.hop, 0);
    assert.equal(msg1.from.kind, "script");
    assert.equal(msg1.from.name, "my-job");
    assert.equal(msg1.to, a.id);
    assert.equal(msg1.text, "hello world");
    assert.equal(msg1.reply, undefined);
    fs.rmSync(path.join(inboxA, files1[0]));

    const res2 = runCliCmd(["send", "--to", "aaaa1", "-"], { AGENT_RELAY_ROOT: root, AGENT_RELAY_STATE: stateDir }, "piped input");
    assert.equal(res2.code, 0);
    const files2 = fs.readdirSync(inboxA).filter((f) => f.endsWith(".json"));
    assert.equal(files2.length, 1);
    const msg2 = JSON.parse(fs.readFileSync(path.join(inboxA, files2[0]), "utf8")) as Message;
    assert.equal(msg2.text, "piped input");
    fs.rmSync(path.join(inboxA, files2[0]));

    const bigText = "x".repeat(70_000);
    const res3 = runCliCmd(["send", "--to", "aaaa1", bigText], { AGENT_RELAY_ROOT: root, AGENT_RELAY_STATE: stateDir });
    assert.equal(res3.code, 0);
    const files3 = fs.readdirSync(inboxA).filter((f) => f.endsWith(".json"));
    const msg3 = JSON.parse(fs.readFileSync(path.join(inboxA, files3[0]), "utf8")) as Message;
    assert.match(msg3.text, /\[truncated 4464 bytes\]$/);
    assert.equal(msg3.text.length, 65536 + "\n[truncated 4464 bytes]".length);
  } finally {
    p.kill();
  }
});

test("formatMessage with and without reply, and the claude/agy hooks not calling markHuman on it", { timeout: 10_000 }, (t) => {
  const mNoReply: Message = {
    v: 1,
    id: "m1",
    from: { id: "s1234", kind: "script", name: "backup" },
    to: "aaaa1",
    hop: 0,
    ts: "",
    text: "done dumping db",
  };
  const fmtNoReply = formatMessage(mNoReply);
  assert.equal(fmtNoReply, '[relay from script "backup"]\ndone dumping db');

  const mReply: Message = {
    v: 1,
    id: "m2",
    from: { id: "s1234", kind: "script", name: "asker" },
    to: "aaaa1",
    hop: 0,
    ts: "",
    text: "pick a or b",
    reply: true,
  };
  const fmtReply = formatMessage(mReply);
  assert.equal(fmtReply, '[relay from script "asker"]\npick a or b\n(reply with relay_send to="s1234")');

  const { relay } = tmpRelay(undefined, undefined, t);
  const claude = relay.register({ kind: "claude", pid: 200, cwd: "/c", id: "cccc2" });
  const pi = relay.register({ kind: "pi", pid: 100, cwd: "/a", id: "aaaa1" });
  relay.link(pi.id, claude.id);
  const hop = () => relay.pending(claude.id).at(-1)!.hop;

  relay.send(pi.id, claude.id, "one");
  runHook("claude-prompt", JSON.stringify({ prompt: fmtNoReply }), relay, 200, {});
  runHook("claude-prompt", JSON.stringify({ prompt: fmtReply }), relay, 200, {});
  relay.send(pi.id, claude.id, "two");
  assert.equal(hop(), 2);

  runHook("claude-prompt", JSON.stringify({ prompt: "human prompt" }), relay, 200, {});
  relay.send(pi.id, claude.id, "three");
  assert.equal(hop(), 1);
});

test("ask: agent relay_send to the script ID works without a group, a third session cannot send to it, timeout exits 124, record removed afterwards", { timeout: 10_000 }, async (t) => {
  const { relay, root, stateDir, alive } = tmpRelay(undefined, undefined, t);
  const a = relay.register({ kind: "claude", pid: 100, cwd: "/a", id: "aaaa1" });
  const c = relay.register({ kind: "agy", pid: 300, cwd: "/c", id: "cccc3" });

  const script = relay.register({
    kind: "script",
    pid: 200,
    cwd: "/s",
    id: "ssss1",
    agent: { awaiting: a.id },
  });

  const sent = relay.send(a.id, script.id, "approved", 10);
  assert.deepEqual(sent.targets, [script.id]);
  const scriptInbox = path.join(root, "inbox", script.id);
  const files = fs.readdirSync(scriptInbox).filter((f) => f.endsWith(".json"));
  assert.equal(files.length, 1);
  const m = JSON.parse(fs.readFileSync(path.join(scriptInbox, files[0]), "utf8")) as Message;
  assert.equal(m.text, "approved");

  assert.throws(() => relay.send(c.id, script.id, "intruder", 10), /not linked/);

  relay.unregister(script.id);
  assert.equal(relay.get(script.id), undefined);
  assert.ok(!fs.existsSync(scriptInbox));

  const p = spawn("sleep", ["30"]);
  alive.add(p.pid!);
  // kind "pi": no other record in this test is a pi, so a real pid that collides with the fake
  // ones (small pid namespace) cannot rebind this registration to another session.
  const reg = relay.register({ kind: "pi", pid: p.pid!, cwd: "/live", id: "11111" });

  try {
    const rec = relay.get("11111");
    const files = fs.readdirSync(path.join(root, "sessions")).join(",");
    assert.equal(reg.id, "11111", `register rebound to ${reg.id} (pid ${p.pid}, alive ${[...alive]}, files ${files})`);
    assert.ok(rec, `record 11111 missing (got ${reg.id}, pid ${p.pid}, alive ${[...alive]}, files ${files})`);
    assert.ok(pidAlive(rec.pid), `pid ${rec.pid} not alive, state ${procState(rec.pid)}`);
    const timeoutRes = runCliCmd(["ask", "--to", "11111", "--timeout", "0.05", "quick question"], { AGENT_RELAY_ROOT: root, AGENT_RELAY_STATE: stateDir });
    assert.equal(timeoutRes.code, 124, timeoutRes.stderr);

    const remainingScripts = relay.sessions().filter((s) => s.kind === "script");
    assert.equal(remainingScripts.length, 0);
  } finally {
    p.kill();
  }
});

test("ask: receives reply, prints it, and unregisters cleanly", { timeout: 10_000 }, async (t) => {
  const { relay, root, stateDir, alive } = tmpRelay(undefined, undefined, t);
  const p = spawn("sleep", ["30"]);
  alive.add(p.pid!);
  const a = relay.register({ kind: "claude", pid: p.pid!, cwd: "/a", id: "aaaa1" });

  const child = spawn(process.execPath, [cliPath, "ask", "--to", "aaaa1", "--timeout", "5", "question"], {
    env: { ...process.env, AGENT_RELAY_ROOT: root, AGENT_RELAY_STATE: stateDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  alive.add(child.pid!);

  try {
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));

    let scriptId = "";
    for (let i = 0; i < 50; i++) {
      const s = relay.sessions().find((rec) => rec.kind === "script" && rec.agent?.awaiting === a.id);
      if (s) {
        scriptId = s.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(scriptId, "script record should be registered");

    relay.send(a.id, scriptId, "yes proceed", 10);

    const exitCode = await new Promise<number>((resolve) => child.on("close", resolve));
    assert.equal(exitCode, 0);
    assert.equal(stdout.trim(), "yes proceed");

    assert.equal(relay.get(scriptId), undefined);
  } finally {
    p.kill();
    child.kill();
  }
});

test("scriptParent finds the nearest registered non-script ancestor", { timeout: 10_000 }, (t) => {
  const { relay } = tmpRelay(undefined, undefined, t);
  const a = relay.register({ kind: "pi", pid: 100, cwd: "/a", id: "aaaa1" });
  relay.register({ kind: "script", pid: 200, cwd: "/s", id: "ssss1" });
  assert.equal(scriptParent(relay, 300, () => [300, 200, 100])?.id, a.id);
  assert.equal(scriptParent(relay, 300, () => [300, 200]), undefined);
  assert.equal(scriptParent(relay, 300, () => []), undefined);
});

test("send inside an agent speaks on its behalf and shares its budget", { timeout: 10_000 }, (t) => {
  const { relay, root, stateDir, alive } = tmpRelay(undefined, undefined, t);
  const p = spawn("sleep", ["30"]);
  alive.add(process.pid);
  alive.add(p.pid!);
  const me = relay.register({ kind: "pi", pid: process.pid, cwd: "/a", id: "aaaa1" });
  const peer = relay.register({ kind: "claude", pid: p.pid!, cwd: "/b", id: "bbbb2" });
  relay.link(me.id, peer.id);

  try {
    const res = runCliCmd(["send", "--to", "bbbb2", "--name", "make", "build ok"], { AGENT_RELAY_ROOT: root, AGENT_RELAY_STATE: stateDir });
    assert.equal(res.code, 0);
    assert.equal(res.stdout.trim(), peer.id);
    const [m] = relay.pending(peer.id);
    assert.deepEqual(m.from.onBehalfOf, { id: me.id, kind: "pi" });
    assert.equal(m.hop, 1);
    assert.equal(m.expectsReply, undefined);
    assert.match(formatMessage(m), /^\[relay from script "make" on behalf of pi aaaa1, msg /);
    const asked = runCliCmd(["send", "--to", "bbbb2", "--name", "make", "--expects-reply", "build done"], {
      AGENT_RELAY_ROOT: root,
      AGENT_RELAY_STATE: stateDir,
    });
    assert.equal(asked.code, 0);
    const [held] = relay.pending(peer.id).slice(1);
    assert.equal(held.expectsReply, true);
    assert.match(formatMessage(held), /, reply expected\]/);
    // The shell has exited, so the debt holds only because it names the agent an answer reaches.
    relay.delivered(held);
    assert.deepEqual(relay.owed(peer.id).map((r) => r.from.id), [me.id]);
  } finally {
    p.kill();
  }
});

test("ask inside an agent speaks on its behalf but keeps its own reply id", { timeout: 10_000 }, async (t) => {
  const { relay, root, stateDir, alive } = tmpRelay(undefined, undefined, t);
  alive.add(process.pid);
  const me = relay.register({ kind: "pi", pid: process.pid, cwd: "/a", id: "aaaa1" });
  const p = spawn("sleep", ["30"]);
  alive.add(p.pid!);
  const peer = relay.register({ kind: "claude", pid: p.pid!, cwd: "/b", id: "bbbb2" });
  relay.link(me.id, peer.id);

  const child = spawn(process.execPath, [cliPath, "ask", "--to", peer.id, "--timeout", "5", "question"], {
    env: { ...process.env, AGENT_RELAY_ROOT: root, AGENT_RELAY_STATE: stateDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  alive.add(child.pid!);

  try {
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));

    // The script registers before it sends, so wait for the message as well as the record.
    let scriptId = "";
    let q: Message | undefined;
    for (let i = 0; i < 50 && !q; i++) {
      scriptId = relay.sessions().find((rec) => rec.kind === "script" && rec.agent?.awaiting === peer.id)?.id ?? "";
      if (scriptId) q = relay.pending(peer.id).find((m) => m.reply && m.from.id === scriptId);
      if (!q) await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(scriptId, "script record should be registered");
    assert.ok(q, "the question is queued");
    assert.equal(q.from.id, scriptId);
    assert.deepEqual(q.from.onBehalfOf, { id: me.id, kind: "pi" });
    assert.equal(q.expectsReply, true);
    assert.match(formatMessage(q), new RegExp(`\\(reply with relay_send to="${scriptId}" in_reply_to="${q.short}"\\)$`));

    relay.send(peer.id, scriptId, "yes", 10);
    const exitCode = await new Promise<number>((resolve) => child.on("close", resolve));
    assert.equal(exitCode, 0);
    assert.equal(stdout.trim(), "yes");
  } finally {
    p.kill();
    child.kill();
  }
});

test("ask exits 1 when the target agent exits while waiting", { timeout: 10_000 }, async (t) => {
  const { relay, root, stateDir, alive } = tmpRelay(undefined, undefined, t);
  const agentProc = spawn("sleep", ["30"]);
  alive.add(agentProc.pid!);
  const a = relay.register({ kind: "claude", pid: agentProc.pid!, cwd: "/a", id: "aaaa1" });

  const child = spawn(process.execPath, [cliPath, "ask", "--to", "aaaa1", "question"], {
    env: { ...process.env, AGENT_RELAY_ROOT: root, AGENT_RELAY_STATE: stateDir, AGENT_RELAY_POLL_MS: "50" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  alive.add(child.pid!);

  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d.toString()));

  try {
    let scriptId = "";
    for (let i = 0; i < 50; i++) {
      const s = relay.sessions().find((rec) => rec.kind === "script" && rec.agent?.awaiting === a.id);
      if (s) {
        scriptId = s.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(scriptId, "script record should be registered");

    agentProc.kill("SIGKILL");
    alive.delete(agentProc.pid!);

    const exitCode = await new Promise<number>((resolve) => child.on("close", resolve));
    assert.equal(exitCode, 1);
    assert.match(stderr, /agent aaaa1 exited/);
    assert.equal(relay.get(scriptId), undefined);
  } finally {
    agentProc.kill("SIGKILL");
    child.kill("SIGKILL");
  }
});

test("run: exit code passthrough, signal code, tail content", { timeout: 10_000 }, (t) => {
  const { relay, root, stateDir, alive } = tmpRelay(undefined, undefined, t);
  const p = spawn("sleep", ["30"]);
  alive.add(p.pid!);
  const a = relay.register({ kind: "claude", pid: p.pid!, cwd: "/a", id: "aaaa1" });
  const inboxA = path.join(root, "inbox", a.id);

  try {
    const resCode = runCliCmd(
      ["run", "--to", "aaaa1", "--", process.execPath, "-e", "console.log('out line'); process.exit(3);"],
      { AGENT_RELAY_ROOT: root, AGENT_RELAY_STATE: stateDir },
    );
    assert.equal(resCode.code, 3);
    let files = fs.readdirSync(inboxA).filter((f) => f.endsWith(".json"));
    assert.equal(files.length, 1);
    let msg = JSON.parse(fs.readFileSync(path.join(inboxA, files[0]), "utf8")) as Message;
    assert.match(msg.text, /exited 3 after/);
    assert.match(msg.text, /out line/);
    fs.rmSync(path.join(inboxA, files[0]));

    const resSig = runCliCmd(
      ["run", "--to", "aaaa1", "--", process.execPath, "-e", "process.kill(process.pid, 'SIGTERM');"],
      { AGENT_RELAY_ROOT: root, AGENT_RELAY_STATE: stateDir },
    );
    assert.equal(resSig.code, 128 + 15);
    files = fs.readdirSync(inboxA).filter((f) => f.endsWith(".json"));
    assert.equal(files.length, 1);
    msg = JSON.parse(fs.readFileSync(path.join(inboxA, files[0]), "utf8")) as Message;
    assert.match(msg.text, /exited SIGTERM after/);
    fs.rmSync(path.join(inboxA, files[0]));

    const scriptCode = "for(let i=1;i<=25;i++) console.log('line ' + i);";
    const resTail = runCliCmd(
      ["run", "--to", "aaaa1", "--tail", "5", "--", process.execPath, "-e", scriptCode],
      { AGENT_RELAY_ROOT: root, AGENT_RELAY_STATE: stateDir },
    );
    assert.equal(resTail.code, 0);
    files = fs.readdirSync(inboxA).filter((f) => f.endsWith(".json"));
    assert.equal(files.length, 1);
    msg = JSON.parse(fs.readFileSync(path.join(inboxA, files[0]), "utf8")) as Message;
    const lines = msg.text.split("\n");
    assert.equal(lines.length, 6);
    assert.equal(lines[1], "line 21");
    assert.equal(lines[5], "line 25");
  } finally {
    p.kill();
  }
});

test("run sends notification when the wrapper process receives a signal", { timeout: 10_000 }, async (t) => {
  const { relay, root, stateDir, alive } = tmpRelay(undefined, undefined, t);
  const p = spawn("sleep", ["30"]);
  alive.add(p.pid!);
  const a = relay.register({ kind: "claude", pid: p.pid!, cwd: "/a", id: "aaaa1" });
  const inboxA = path.join(root, "inbox", a.id);

  const wrapper = spawn(
    process.execPath,
    [cliPath, "run", "--to", "aaaa1", "--name", "sigtest", "--", process.execPath, "-e", "console.log('ready'); setInterval(()=>{}, 1000);"],
    {
      env: { ...process.env, AGENT_RELAY_ROOT: root, AGENT_RELAY_STATE: stateDir },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  alive.add(wrapper.pid!);

  try {
    await new Promise<void>((resolve, reject) => {
      wrapper.stdout.on("data", (d) => {
        if (d.toString().includes("ready")) resolve();
      });
      wrapper.on("error", reject);
      wrapper.on("close", (code) => {
        reject(new Error(`wrapper exited early with code ${code}`));
      });
    });

    wrapper.kill("SIGTERM");
    const exitCode = await new Promise<number>((resolve) => wrapper.on("close", resolve));
    assert.equal(exitCode, 128 + 15);

    const files = fs.readdirSync(inboxA).filter((f) => f.endsWith(".json"));
    assert.equal(files.length, 1);
    const msg = JSON.parse(fs.readFileSync(path.join(inboxA, files[0]), "utf8")) as Message;
    assert.match(msg.text, /exited SIGTERM after/);
    assert.equal(msg.from.name, "sigtest");
  } finally {
    p.kill("SIGKILL");
    wrapper.kill("SIGKILL");
  }
});

test("link and relay_peers ignore script records; nested send under an ask resolves the agent", { timeout: 10_000 }, (t) => {
  const { relay, root, stateDir } = tmpRelay(undefined, undefined, t);
  const a = relay.register({ kind: "claude", pid: 100, cwd: "/a", id: "aaaa1", name: "planner" });
  const s = relay.register({ kind: "script", pid: 200, cwd: "/s", id: "ssss1" });

  assert.throws(() => relay.link(a.id, "ssss"), /no session matches/);
  assert.throws(() => relay.link(a.id, s.id), /no session matches/);

  const peers = peersText(relay, a.id);
  assert.ok(!peers.includes("ssss1"));
  assert.ok(peers.includes("not linked to any session"));

  const targetFromNested = resolveTarget(relay, undefined, { AGENT_RELAY_ROOT: root, AGENT_RELAY_STATE: stateDir }, 300, () => [300, 200, 100]);
  assert.equal(targetFromNested, a.id);
});

test("RingBuffer edge cases and formatDuration helper", { timeout: 10_000 }, () => {
  const r0 = new RingBuffer(0);
  r0.feed("abc\n");
  assert.equal(r0.finish(), "");

  const r2 = new RingBuffer(2);
  r2.feed("one\ntwo\nthree\n");
  assert.equal(r2.finish(), "two\nthree");

  assert.equal(formatDuration(0), "0s");
  assert.equal(formatDuration(2100), "2s");
  assert.equal(formatDuration(65_000), "1m 5s");
  assert.equal(formatDuration(3600_000), "1h");
});

async function capture(fn: () => Promise<number>): Promise<string> {
  const chunks: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  (process.stdout as any).write = (c: unknown) => {
    chunks.push(String(c));
    return true;
  };
  try {
    await fn();
  } finally {
    (process.stdout as any).write = orig;
  }
  return chunks.join("");
}

test("channel and moderation subcommands", async () => {
  const { relay } = tmpRelay();
  const a = relay.register({ kind: "pi", pid: 100, cwd: "/a", id: "aaaa1", name: "planner" });
  const b = relay.register({ kind: "claude", pid: 200, cwd: "/b", id: "bbbb2" });
  const g = relay.link(a.id, b.id);
  const env = { AGENT_RELAY_TARGET: a.id };
  const run = (argv: string[]) => capture(() => runCli(argv, env, relay));

  assert.equal(await run(["channel", "list"]), "#all 2 members (you are in)\n");
  assert.equal(await run(["channel", "create", "dev"]), "created #dev\n");
  assert.equal(await run(["channel", "join", "dev"]), "joined #dev\n");
  assert.equal(await run(["channel", "leave", "dev"]), "left #dev\n");
  await assert.rejects(() => run(["channel", "create"]), /requires a channel name/);
  assert.equal(await run(["pause", "bbbb2"]), "bbbb2 paused\n");
  assert.equal(relay.paused(b.id), true);
  assert.equal(await run(["resume", b.id]), `${b.id} resumed\n`);
  assert.equal(await run(["ban", b.id, "--channel", "dev"]), `${b.id} ban #dev in ${g.id}\n`);
  assert.deepEqual(relay.channel(g.id, "dev")!.banned, [b.id]);
  assert.equal(await run(["unban", b.id, "--channel", "dev"]), `${b.id} unban #dev in ${g.id}\n`);
  assert.deepEqual(relay.channel(g.id, "dev")!.banned, []);
  assert.equal(await run(["kick", b.id]), `${b.id} kick in ${g.id}\n`);
  assert.deepEqual(relay.get(b.id)?.groups, []);
});

// A10: `web` starts the user unit, and spawns a server of its own only when the unit is absent.
async function runWebCase(argv: string[], deps: Parameters<typeof runWeb>[2]) {
  const out: string[] = [];
  const err: string[] = [];
  const o1 = process.stdout.write.bind(process.stdout);
  const o2 = process.stderr.write.bind(process.stderr);
  (process.stdout as any).write = (c: unknown) => (out.push(String(c)), true);
  (process.stderr as any).write = (c: unknown) => (err.push(String(c)), true);
  let code = -1;
  try {
    code = await runWeb(argv, {} as typeof process.env, deps);
  } finally {
    (process.stdout as any).write = o1;
    (process.stderr as any).write = o2;
  }
  return { code, out: out.join(""), err: err.join("") };
}

test("A10 web starts the user unit and falls back only when it is missing", async () => {
  const calls: string[][] = [];
  const spawned: string[][] = [];
  const parseOptions = (a: string[]) => ({ host: "127.0.0.1", port: a.includes("--port") ? Number(a[a.indexOf("--port") + 1]) : 7810 });
  const unit = (ok: boolean, missing = false) => ({
    parseOptions,
    systemctl: (args: string[]) => (calls.push(args), { ok, missing, error: missing ? "Unit agent-relay-web.service not found." : "boom" }),
    spawnServer: (argv: string[]) => spawned.push(argv),
    sleep: async () => {},
  });
  // Port closed, then open once the unit starts.
  let probes = 0;
  const unitPath = { ...unit(true), portOpen: async () => ++probes > 1, waitMs: 0 };

  const started = await runWebCase([], unitPath);
  assert.equal(started.code, 0);
  assert.equal(started.out, "http://127.0.0.1:7810\n");
  assert.deepEqual(calls, [["start", "agent-relay-web.service"]], "the unit is started, not a bare server");
  assert.deepEqual(spawned, [], "no server is spawned behind the unit");

  probes = 0;
  const missing = await runWebCase([], { ...unit(false, true), portOpen: async () => false });
  assert.equal(missing.code, 0);
  assert.deepEqual(calls.at(-1), ["start", "agent-relay-web.service"], "the unit is tried first");
  assert.deepEqual(spawned, [[]], "without a unit the CLI serves it itself");
  assert.match(missing.out, /\(agent-relay-web\.service is not installed; started it directly\)\n$/);

  spawned.length = 0;
  calls.length = 0;
  const broken = await runWebCase([], { ...unit(false), portOpen: async () => false });
  assert.equal(broken.code, 1);
  assert.deepEqual(spawned, [], "a unit that exists but fails is reported, not bypassed");
  assert.match(broken.err, /failed to start: boom/);

  const slow = await runWebCase([], { ...unit(true), portOpen: async () => false, waitMs: 0 });
  assert.equal(slow.code, 1);
  assert.match(slow.err, /started, but http:\/\/127\.0\.0\.1:7810 stayed closed/);
  assert.deepEqual(spawned, []);

  probes = 99;
  const running = await runWebCase([], { ...unit(true), portOpen: async () => true });
  assert.equal(running.out, "http://127.0.0.1:7810 (already running)\n");
  assert.deepEqual(spawned, []);

  // A flag is a dev server on that port; the unit is neither started nor consulted.
  const dev = await runWebCase(["--port", "7999"], { ...unit(true), portOpen: async () => false });
  assert.equal(dev.code, 0);
  assert.deepEqual(spawned, [["--port", "7999"]]);
  assert.match(dev.out, /:7999 \(started directly: --port 7999\)\n$/);
});
