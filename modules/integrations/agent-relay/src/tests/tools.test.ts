import { test } from "node:test";
import assert from "node:assert/strict";
import { TOOLS, owedReminder, runTool } from "../tools.ts";
import { HUMAN_ID, Relay, RelayError, formatMessage, type Limits } from "../core.ts";
import { tmpRelay, tmpRoot } from "./helpers.ts";

const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const os = process.getBuiltinModule("node:os") as typeof import("node:os");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");

function clocked(limits?: Partial<Limits>) {
  const root = tmpRoot("relay-tools-");
  const stateDir = path.join(root, "state");
  let t = Date.parse("2026-11-11T10:00:00Z");
  const clock = { tick: (ms = 1000) => (t += ms) };
  const relay = new Relay({ root, stateDir, limits, isAlive: (p) => p < 1000, now: () => new Date(t), ancestorsOf: (p) => [p] });
  const a = relay.register({ kind: "pi", pid: 100, cwd: "/a", id: "aaaa1" });
  const b = relay.register({ kind: "claude", pid: 200, cwd: "/b", id: "bbbb2" });
  const c = relay.register({ kind: "agy", pid: 300, cwd: "/c", id: "cccc3" });
  relay.link(a.id, b.id);
  relay.link(c.id, a.id);
  return { root, relay, clock, a, b, c };
}

test("TOOLS names and required args match the spec", () => {
  assert.deepEqual(TOOLS.map((t) => t.name), ["relay_send", "relay_link", "relay_peers", "relay_channel", "relay_group", "relay_status", "relay_rename"]);
  assert.deepEqual(TOOLS[0].inputSchema.required, ["to", "text"]);
  assert.deepEqual(TOOLS[1].inputSchema.required, ["peer"]);
  assert.deepEqual(TOOLS[3].inputSchema.required, ["action"]);
  assert.deepEqual(TOOLS[4].inputSchema.required, ["action"]);
  assert.deepEqual(TOOLS[5].inputSchema.required, []);
  assert.ok("in_reply_to" in TOOLS[0].inputSchema.properties);
  assert.ok("supersedes" in TOOLS[0].inputSchema.properties);
  assert.ok("cancels" in TOOLS[0].inputSchema.properties);
  assert.equal(TOOLS[0].inputSchema.properties.expects_reply.type, "boolean");
  assert.ok("dismiss" in TOOLS[5].inputSchema.properties);
});

test("relay_peers before linking explains how to link", () => {
  const { relay } = tmpRelay();
  const a = relay.register({ kind: "pi", pid: 100, cwd: "/a", id: "aaaa1" });
  const out = runTool(relay, a.id, 10, "relay_peers", {});
  assert.match(out, /^you: pi aaaa1/);
  assert.match(out, /not linked/);
});

test("relay_link then relay_send", () => {
  const { relay } = tmpRelay();
  const a = relay.register({ kind: "pi", pid: 100, cwd: "/a", id: "aaaa1" });
  relay.register({ kind: "claude", pid: 200, cwd: "/b", id: "bbbb2" });
  assert.match(runTool(relay, a.id, 10, "relay_link", { peer: "bbbb" }), /- claude bbbb2 cwd=\/b/);
  assert.match(runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "hi" }), /^sent to bbbb2 as [0-9a-f]{4}$/);
});

test("relay_send reports replaces, cancels and duplicates", () => {
  const { relay, a, b } = clocked();
  const first = runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "draft" }).split(" ").pop()!;
  runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "final", supersedes: first });
  assert.deepEqual(relay.pending(b.id).map((m) => m.text), ["final"]);
  assert.deepEqual(relay.pending(b.id)[0].supersedes, [first]);
  const second = relay.pending(b.id)[0].short!;
  runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "typo", cancels: ` ${second}, ` });
  assert.deepEqual(relay.pending(b.id).map((m) => m.text), ["typo"]);
  assert.deepEqual(relay.pending(b.id)[0].cancels, [second]);
  assert.equal(runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "typo" }), "already sent to bbbb2 as " + relay.pending(b.id)[0].short + " (duplicate suppressed)");
});

test("relay_send passes in_reply_to through", () => {
  const { relay, a, b } = clocked();
  const short = runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "q" }).split(" ").pop()!;
  runTool(relay, b.id, 10, "relay_send", { to: "aaaa1", text: "a", in_reply_to: short });
  assert.equal(relay.pending(a.id)[0].inReplyTo, short);
});

test("relay_status lists recent sends and one message by id", () => {
  const { relay, clock, a } = clocked();
  assert.equal(runTool(relay, a.id, 10, "relay_status", {}), "no messages sent yet");
  const shorts = ["one", "two", "three"].map((text) => {
    clock.tick();
    return runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text }).split(" ").pop()!;
  });
  assert.deepEqual(runTool(relay, a.id, 10, "relay_status", {}).split("\n"), [
    "owed replies",
    "- none",
    "unread",
    "- none",
    "read recently",
    "- none",
    "sent",
    `- msg ${shorts[2]} to bbbb2 10:00:03 queued`,
    `- msg ${shorts[1]} to bbbb2 10:00:02 queued`,
    `- msg ${shorts[0]} to bbbb2 10:00:01 queued`,
  ]);
  assert.equal(runTool(relay, a.id, 10, "relay_status", { id: shorts[1] }), `msg ${shorts[1]} to bbbb2 10:00:02 queued`);
  assert.throws(() => runTool(relay, a.id, 10, "relay_status", { id: "zzzz" }), /no message matches "zzzz"/);
});

test("relay_peers shows unread counts", () => {
  const { relay, a, b } = clocked();
  runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "one" });
  runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "two" });
  assert.match(runTool(relay, b.id, 10, "relay_peers", {}), /- pi aaaa1 cwd=\/a 2 unread/);
});

test("a withheld send is reported without failing the whole call", () => {
  const { relay, a, b } = clocked({ pairLimit: 1 });
  runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "one" });
  const out = runTool(relay, a.id, 1, "relay_send", { to: "all", text: "two" });
  assert.match(out, /^sent to cccc3 as [0-9a-f]{4}\nwithheld to bbbb2: 1 messages to you not yet delivered$/);
  assert.match(runTool(relay, a.id, 10, "relay_status", {}), /^- msg [0-9a-f]{4} to bbbb2 \S+ withheld \(1 messages to you not yet delivered\)$/m);
  assert.throws(() => runTool(relay, a.id, 1, "relay_send", { to: "bbbb2", text: "three" }), /message withheld: 1 messages to you not yet delivered/);
  assert.equal(relay.pending(b.id).filter((m) => m.notice).length, 1);
});

test("bad arguments and unknown tools throw RelayError", () => {
  const { relay } = tmpRelay();
  const a = relay.register({ kind: "pi", pid: 100, cwd: "/a" });
  assert.throws(() => runTool(relay, a.id, 10, "relay_send", { to: 3 }), RelayError);
  assert.throws(() => runTool(relay, a.id, 10, "relay_send", { to: "x", text: "y", cancels: 7 }), RelayError);
  assert.throws(() => runTool(relay, a.id, 10, "nope", {}), RelayError);
});

test("relay_rename sets a role name, refuses clashes in a shared group and hex-like names", () => {
  const { relay, a, b } = clocked();
  assert.match(runTool(relay, a.id, 10, "relay_rename", { name: "Planner" }), /"Planner"/);
  assert.equal(relay.get(a.id)?.name, "Planner");
  assert.throws(() => runTool(relay, b.id, 10, "relay_rename", { name: "planner" }), /taken/);
  assert.throws(() => runTool(relay, b.id, 10, "relay_rename", { name: "abc" }), RelayError);
  assert.throws(() => runTool(relay, b.id, 10, "relay_rename", { name: "human" }), /reserved/);
  assert.equal(relay.match("planner", relay.sessions())[0]?.id, a.id);
});

test("receipts follow each recipient's copy from queued to delivered", () => {
  const { relay, a, b, c } = clocked();
  relay.send(a.id, "#all", "hello all", 10);
  const [line] = relay.history(relay.get(a.id)!.groups![0], { channel: "all" }).filter((l) => "text" in l) as any[];
  const before = relay.receipts([line])[0];
  assert.deepEqual(before.map((r) => r.state).sort(), ["queued", "queued"]);
  relay.delivered(relay.pending(b.id)[0]);
  const after = Object.fromEntries(relay.receipts([line])[0].map((r) => [r.id, r.state]));
  assert.deepEqual(after, { [b.id]: "delivered", [c.id]: "queued" });
});

test("expects_reply owes the receiver a reply once the message is handed over", () => {
  const { relay, a, b } = clocked();
  relay.rename(a.id, "Planner");
  const short = runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "can you check\nthe GPU lock?", expects_reply: true })
    .split(" ")
    .pop()!;
  const [m] = relay.pending(b.id);
  assert.equal(m.expectsReply, true);
  assert.match(formatMessage(m), new RegExp(`, msg ${short} \\d{2}:\\d{2}:\\d{2}, reply expected\\]`));
  assert.deepEqual(relay.owed(b.id), []);
  relay.delivered(m);
  const [row] = relay.owed(b.id);
  assert.deepEqual([row.short, row.from, row.preview], [short, { id: a.id, name: "Planner" }, "can you check the GPU lock?"]);
  assert.equal(
    owedReminder(relay, b.id),
    [
      "<system-reminder>",
      "1 relay message owes you a reply:",
      `msg ${short} from Planner 10:00:00: can you check the GPU lock?`,
      "Answer each with relay_send in_reply_to=<short>, or relay_status dismiss=<short> if no reply makes sense.",
      "If relay withholds your reply, wait for the peer to clear the limit; do not resend.",
      "</system-reminder>",
    ].join("\n"),
  );
  assert.equal(owedReminder(relay, a.id), undefined);
});

test("a channel send with expects_reply is owed by each receiver, and one reply settles only its own", () => {
  const { relay, a, b, c } = clocked();
  runTool(relay, a.id, 10, "relay_send", { to: "all", text: "status?", expects_reply: true });
  for (const id of [b.id, c.id]) for (const m of relay.pending(id)) relay.delivered(m);
  assert.equal(relay.owed(b.id).length, 1);
  assert.equal(relay.owed(c.id).length, 1);
  // Each copy carries its own short, so a reply settles only the debt of the copy it names.
  const short = relay.owed(b.id)[0].short;
  runTool(relay, b.id, 10, "relay_send", { to: "#all", text: "done", in_reply_to: short });
  assert.deepEqual(relay.owed(b.id), []);
  assert.equal(relay.owed(c.id).length, 1);
  assert.notEqual(relay.owed(c.id)[0].short, short);
});

test("relay_status dismiss clears one owed reply and rejects an unknown one", () => {
  const { relay, a, b } = clocked();
  const short = runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "q", expects_reply: true }).split(" ").pop()!;
  relay.delivered(relay.pending(b.id)[0]);
  assert.match(runTool(relay, b.id, 10, "relay_status", { dismiss: short }), new RegExp(`^dismissed msg ${short} from aaaa1\\n`));
  assert.deepEqual(relay.owed(b.id), []);
  assert.throws(() => runTool(relay, b.id, 10, "relay_status", { dismiss: "zzzz" }), /no owed reply matches "zzzz"/);
});

test("relay_status shows owed, unread, read recently and sent rows with the reply flags", () => {
  const { relay, clock, a, b } = clocked();
  const q = runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "q", expects_reply: true }).split(" ").pop()!;
  relay.delivered(relay.pending(b.id)[0]);
  clock.tick();
  const ans = runTool(relay, b.id, 10, "relay_send", { to: "aaaa1", text: "a", in_reply_to: q }).split(" ").pop()!;
  clock.tick();
  const next = runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "next" }).split(" ").pop()!;
  assert.deepEqual(runTool(relay, b.id, 10, "relay_status", {}).split("\n"), [
    "owed replies",
    "- none",
    "unread",
    `- msg ${next} from aaaa1 10:00:02`,
    "read recently",
    `- msg ${q} from aaaa1 10:00:00 answered`,
    "sent",
    `- msg ${ans} to aaaa1 10:00:01 queued, reply to ${q}`,
  ]);
  assert.deepEqual(runTool(relay, a.id, 10, "relay_status", {}).split("\n"), [
    "owed replies",
    "- none",
    "unread",
    `- msg ${ans} from bbbb2 10:00:01`,
    "read recently",
    "- none",
    "sent",
    `- msg ${next} to bbbb2 10:00:02 queued`,
    `- msg ${q} to bbbb2 10:00:00 delivered, expects reply`,
  ]);
  assert.equal(runTool(relay, a.id, 10, "relay_status", { id: q }), `msg ${q} to bbbb2 10:00:00 delivered, expects reply`);
});

test("owed replies survive a weekend and drop at the history's day count", () => {
  const { root, relay, clock, a, b } = clocked();
  const short = runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "q", expects_reply: true }).split(" ").pop()!;
  relay.delivered(relay.pending(b.id).find((m) => m.from.id === a.id)!);
  const again = new Relay({
    root,
    stateDir: path.join(root, "state"),
    isAlive: () => true,
    ancestorsOf: (p) => [p],
    now: () => new Date("2026-11-11T10:00:00Z"),
  });
  assert.deepEqual(again.owed(b.id).map((r) => r.short), [short]);
  clock.tick(25 * 60 * 60 * 1000);
  assert.deepEqual(relay.owed(b.id).map((r) => r.short), [short]);
  clock.tick(3 * 24 * 60 * 60 * 1000);
  assert.deepEqual(relay.owed(b.id).map((r) => r.short), [short]);
  clock.tick(31 * 24 * 60 * 60 * 1000);
  assert.deepEqual(relay.owed(b.id), []);
  assert.equal(owedReminder(relay, b.id), undefined);
});
test("a user post with expects_reply owes every receiving agent, and the user never owes", () => {
  const { relay, a, b, c } = clocked();
  const gid = relay.get(a.id)!.groups![0];
  relay.sendHuman(gid, "#all", "please look", { expectsReply: true });
  for (const id of [a.id, b.id, c.id]) {
    const m = relay.pending(id).find((x) => x.from.id === HUMAN_ID)!;
    assert.equal(m.expectsReply, true);
    assert.match(formatMessage(m), /, reply expected\]/);
    relay.delivered(m);
    assert.deepEqual(relay.owed(id).map((r) => r.from), [{ id: HUMAN_ID, name: "human" }]);
  }
  // The user owns no session record, so the row has to survive the liveness check on its own.
  assert.equal(relay.get(HUMAN_ID), undefined);
  const [row] = relay.owed(b.id);
  assert.match(owedReminder(relay, b.id)!, new RegExp(`msg ${row.short} from human \\d{2}:\\d{2}:\\d{2}: please look`));
  // The web UI marks the post from the history line, which carries the same flag.
  const lines = relay.history(gid, { channel: "all" }).filter((l) => "text" in l && l.text === "please look") as any[];
  assert.deepEqual(lines.map((l) => l.expectsReply), [true]);
  assert.deepEqual(relay.owed(HUMAN_ID), []);
});

test("an agent's answer to the user settles a user post's debt", () => {
  const { relay, a, b } = clocked();
  relay.sendHuman(relay.get(a.id)!.groups![0], b.id, "please look", { expectsReply: true });
  const m = relay.pending(b.id).find((x) => x.from.id === HUMAN_ID)!;
  relay.delivered(m);
  assert.equal(relay.owed(b.id).length, 1);
  assert.match(runTool(relay, b.id, 10, "relay_send", { to: "human", text: "on it", in_reply_to: m.short }), /^sent to human as [0-9a-f]{4}$/);
  assert.deepEqual(relay.owed(b.id), []);
});

test("an answer on a channel settles a user post's debt even with no copy addressed to the user", () => {
  const { relay, a, b, c } = clocked();
  const gid = relay.get(a.id)!.groups![0];
  relay.sendHuman(gid, "#all", "please look", { expectsReply: true });
  let short = "";
  for (const id of [a.id, b.id, c.id]) {
    const m = relay.pending(id).find((x) => x.from.id === HUMAN_ID)!;
    relay.delivered(m);
    if (id === b.id) short = m.short!;
  }
  // The user is no session, so b's answer to #all has no copy addressed to them.
  const ans = relay.send(b.id, "#all", "seen", undefined, { inReplyTo: short });
  assert.equal(ans.msgs.some((x) => x.to === HUMAN_ID), false);
  assert.deepEqual(relay.owed(b.id), []);
  // Answering once speaks only for b: a and c still owe the user.
  assert.deepEqual(relay.owed(a.id).map((r) => r.from.id), [HUMAN_ID]);
  assert.deepEqual(relay.owed(c.id).map((r) => r.from.id), [HUMAN_ID]);
  // The user still reads the answer on the channel line.
  assert.ok(relay.history(gid, { channel: "all" }).some((l) => "text" in l && l.text === "seen" && l.from?.id === b.id));
});

test("a reply to another agent leaves the user's debt owed", () => {
  const { relay, a, b } = clocked();
  relay.sendHuman(relay.get(a.id)!.groups![0], b.id, "please look", { expectsReply: true });
  const m = relay.pending(b.id).find((x) => x.from.id === HUMAN_ID)!;
  relay.delivered(m);
  assert.equal(relay.owed(b.id).length, 1);
  // b answers a instead: no copy reached the user and no channel line carries it.
  const ans = relay.send(b.id, a.id, "on it", undefined, { inReplyTo: m.short });
  assert.equal(ans.msgs.some((x) => x.to === HUMAN_ID), false);
  assert.deepEqual(relay.owed(b.id).map((r) => r.from.id), [HUMAN_ID]);
  // Answering the user clears it.
  assert.match(runTool(relay, b.id, 10, "relay_send", { to: "human", text: "on it", in_reply_to: m.short }), /^sent to human as [0-9a-f]{4}$/);
  assert.deepEqual(relay.owed(b.id), []);
});

test("a user post without expects_reply creates nothing", () => {
  const { relay, a, b } = clocked();
  const gid = relay.get(a.id)!.groups![0];
  relay.sendHuman(gid, b.id, "fyi");
  const m = relay.pending(b.id).find((x) => x.from.id === HUMAN_ID)!;
  relay.delivered(m);
  assert.deepEqual(relay.owed(b.id), []);
  const [line] = relay.history(gid, { dm: [b.id, HUMAN_ID] }).filter((l) => "text" in l && l.text === "fyi") as any[];
  assert.equal("expectsReply" in line, false);
});
test("a script's expects_reply is owed to the agent it acts for, and outlives the script", () => {
  const { relay, a, b } = clocked();
  relay.rename(a.id, "Planner");
  const shell = relay.register({ kind: "script", pid: 400, cwd: "/s", name: "send" });
  const m = relay.sendScript(b.id, "did the build pass?", { fromId: shell.id, name: "send", onBehalfOf: a.id, expectsReply: true });
  // The header already sends the answer to the agent, so the debt has to name that same session.
  assert.match(formatMessage(m), new RegExp(`\\(reply with relay_send to="${a.id}" in_reply_to="${m.short}"\\)$`));
  relay.delivered(relay.pending(b.id).find((x) => x.id === m.id)!);
  assert.deepEqual(relay.owed(b.id).map((r) => r.from), [{ id: a.id, name: "Planner" }]);
  relay.unregister(shell.id);
  assert.deepEqual(relay.owed(b.id).map((r) => r.short), [m.short]);
  assert.match(owedReminder(relay, b.id)!, new RegExp(`^msg ${m.short} from Planner \\d{2}:\\d{2}:\\d{2}: did the build pass\\?$`, "m"));
  runTool(relay, b.id, 10, "relay_send", { to: a.id, text: "yes", in_reply_to: m.short });
  assert.deepEqual(relay.owed(b.id), []);
});

test("an ask script keeps its own debt while it waits, and a reply settles it", () => {
  const { relay, a, b } = clocked();
  const ask = relay.register({ kind: "script", pid: 400, cwd: "/s", name: "ask", agent: { awaiting: b.id } });
  const m = relay.sendScript(b.id, "which branch?", { fromId: ask.id, name: "ask", reply: true, onBehalfOf: a.id, expectsReply: true });
  relay.delivered(relay.pending(b.id).find((x) => x.id === m.id)!);
  assert.deepEqual(relay.owed(b.id).map((r) => r.from), [{ id: ask.id, name: "ask" }]);
  runTool(relay, b.id, 10, "relay_send", { to: ask.id, text: "main", in_reply_to: m.short });
  assert.deepEqual(relay.owed(b.id), []);
});

test("owed drops a row once its sender is gone, and a script that cannot be answered owes nothing", () => {
  const { relay, a, b } = clocked();
  const short = runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "q", expects_reply: true }).split(" ").pop()!;
  relay.delivered(relay.pending(b.id).find((x) => x.from.id === a.id)!);
  assert.deepEqual(relay.owed(b.id).map((r) => r.short), [short]);
  relay.unregister(a.id);
  assert.deepEqual(relay.owed(b.id), []);
  assert.equal(owedReminder(relay, b.id), undefined);

  // A shell with no agent parent and no reply channel has no address the receiver could answer.
  const shell = relay.register({ kind: "script", pid: 400, cwd: "/s" });
  const m = relay.sendScript(b.id, "question", { fromId: shell.id, name: "backup", expectsReply: true });
  assert.doesNotMatch(formatMessage(m), /\(reply with relay_send/);
  relay.delivered(relay.pending(b.id).find((x) => x.id === m.id)!);
  assert.deepEqual(relay.owed(b.id), []);
});

test("a withheld reply copy settles nothing; a copy that reaches the sender does", () => {
  const { relay, a, b, c } = clocked({ pairLimit: 1 });
  const q = runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "q", expects_reply: true }).split(" ").pop()!;
  relay.delivered(relay.pending(b.id).find((m) => m.from.id === a.id)!);
  // Spend b's one hop to a, so the answer's copy to a is withheld while the copy to c goes out.
  relay.send(b.id, a.id, "filler");
  const res = relay.send(b.id, `${a.id},${c.id}`, "answer", undefined, { inReplyTo: q });
  assert.deepEqual(res.withheld?.map((w) => w.to), [a.id]);
  assert.deepEqual(res.targets, [c.id]);
  assert.deepEqual(relay.owed(b.id).map((r) => r.short), [q]);

  // A person spoke, so the run against a is over; a channel reply now includes a real copy for it.
  relay.markHuman(a.id);
  relay.send(b.id, "all", "answer again", undefined, { inReplyTo: q });
  assert.deepEqual(relay.owed(b.id), []);
});

test("a superseded or cancelled brief stops owing a reply", () => {
  const { relay, a, b } = clocked();
  const q = runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "draft brief", expects_reply: true }).split(" ").pop()!;
  relay.delivered(relay.pending(b.id).find((m) => m.from.id === a.id)!);
  assert.equal(relay.owed(b.id).length, 1);
  const q2 = runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "final brief", expects_reply: true, supersedes: q }).split(" ").pop()!;
  assert.deepEqual(relay.owed(b.id), []);
  relay.delivered(relay.pending(b.id).find((m) => m.from.id === a.id)!);
  assert.deepEqual(relay.owed(b.id).map((r) => r.short), [q2]);
  runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "never mind", cancels: q2 });
  assert.deepEqual(relay.owed(b.id), []);
});

test("a reply never gets suppressed as a duplicate of an earlier send", () => {
  const { relay, clock, a, b } = clocked();
  runTool(relay, b.id, 10, "relay_send", { to: "aaaa1", text: "on it" });
  clock.tick();
  const q = runTool(relay, a.id, 10, "relay_send", { to: "bbbb2", text: "status?", expects_reply: true }).split(" ").pop()!;
  relay.delivered(relay.pending(b.id).find((m) => m.from.id === a.id)!);
  assert.equal(relay.owed(b.id).length, 1);
  assert.match(runTool(relay, b.id, 10, "relay_send", { to: "aaaa1", text: "on it", in_reply_to: q }), /^sent to aaaa1 as [0-9a-f]{4}$/);
  assert.deepEqual(relay.owed(b.id), []);
});

test("relay_rename accepts about alone, keeps the name, and requires one of the two", () => {
  const { relay, a, b } = clocked();
  const rename = TOOLS.find((t) => t.name === "relay_rename")!;
  assert.deepEqual(rename.inputSchema.required, []);
  assert.ok("about" in rename.inputSchema.properties);
  runTool(relay, a.id, 10, "relay_rename", { name: "Planner" });
  assert.match(runTool(relay, a.id, 10, "relay_rename", { about: "Testing things" }), /Testing things/);
  assert.equal(relay.get(a.id)?.name, "Planner");
  assert.equal(relay.get(a.id)?.about, "Testing things");
  assert.throws(() => runTool(relay, b.id, 10, "relay_rename", {}), RelayError);
  runTool(relay, a.id, 10, "relay_rename", { about: "" });
  assert.equal(relay.get(a.id)?.about, undefined);
});

test("relay_peers prints the description after the name", () => {
  const { relay, a, b } = clocked();
  runTool(relay, a.id, 10, "relay_rename", { name: "Planner", about: "planning the card" });
  const out = runTool(relay, b.id, 10, "relay_peers", {});
  const peer = out.split("\n").find((l) => l.includes("aaaa1"))!;
  assert.match(peer, /pi aaaa1 "Planner" \(planning the card\)/);
  const own = runTool(relay, a.id, 10, "relay_peers", {});
  assert.match(own, /^you: pi aaaa1 "Planner" \(planning the card\)/);
});
