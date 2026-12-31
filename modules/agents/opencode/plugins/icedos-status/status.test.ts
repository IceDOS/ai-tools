// Unit tests for icedos-status pure helpers using node:test.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_IDLE_GLYPH,
  DEFAULT_WORKING_GLYPHS,
  DEFAULT_FALLBACK_TITLE,
  createToolTracker,
  recordToolName,
  startTool,
  finishTool,
  clearExecutionTools,
  composeVpnRow,
  composeRelayRow,
  groupLabel,
  groupNames,
  recordGroups,
  getOldestRunningTool,
  formatDuration,
  formatTime,
  composeTurnEnd,
  formatToolDuration,
  shortTool,
  composeToolTimer,
  stripControlChars,
  clipTitle,
  pickGlyph,
  composeTitle,
  withRelay,
  composeRlmRow,
  parseChildLog,
  parseRlmChildrenRow,
  readChildLogSample,
  readRelayState,
  updateToolProgress,
  createTopicState,
  inboxPromptText,
  isWorking,
  noteRename,
  noteTitle,
  requestTopic,
  runAgentTitle,
  sessionTitle,
} from "./lib.ts";

test("formatDuration formats seconds under a minute", () => {
  assert.equal(formatDuration(0), "0s");
  assert.equal(formatDuration(1), "1s");
  assert.equal(formatDuration(42), "42s");
  assert.equal(formatDuration(59), "59s");
  assert.equal(formatDuration(42.8), "42s");
  assert.equal(formatDuration(-5), "0s");
});

test("formatDuration formats minutes and seconds under an hour", () => {
  assert.equal(formatDuration(60), "1m");
  assert.equal(formatDuration(77), "1m 17s");
  assert.equal(formatDuration(119), "1m 59s");
  assert.equal(formatDuration(120), "2m");
  assert.equal(formatDuration(3599), "59m 59s");
});

test("formatDuration formats hours and minutes for >= 1 hour", () => {
  assert.equal(formatDuration(3600), "1h");
  assert.equal(formatDuration(3720), "1h 2m");
  assert.equal(formatDuration(3725), "1h 2m");
  assert.equal(formatDuration(7200), "2h");
  assert.equal(formatDuration(7380), "2h 3m");
});

test("formatTime formats 12-hour AM/PM with zero-padded minutes", () => {
  assert.equal(formatTime(new Date(2026, 10, 18, 9, 49)), "9:49 AM");
  assert.equal(formatTime(new Date(2026, 10, 18, 21, 49)), "9:49 PM");
  assert.equal(formatTime(new Date(2026, 10, 18, 0, 0)), "12:00 AM");
  assert.equal(formatTime(new Date(2026, 10, 18, 12, 0)), "12:00 PM");
  assert.equal(formatTime(new Date(2026, 10, 18, 12, 5)), "12:05 PM");
  assert.equal(formatTime(new Date(2026, 10, 18, 23, 59)), "11:59 PM");
});

test("composeTurnEnd builds canonical status message", () => {
  const at = new Date(2026, 10, 18, 21, 49);
  assert.equal(composeTurnEnd(77, at, "▲"), "▲ Worked for 1m 17s · done 9:49 PM");
  assert.equal(composeTurnEnd(42, at, "○"), "○ Worked for 42s · done 9:49 PM");
});

test("formatToolDuration formats ms identical to pi-agent", () => {
  assert.equal(formatToolDuration(4200), "4.2s");
  assert.equal(formatToolDuration(500), "0.5s");
  assert.equal(formatToolDuration(60000), "1m 0s");
  assert.equal(formatToolDuration(90000), "1m 30s");
  assert.equal(formatToolDuration(3661000), "1h 1m 1s");
});

test("shortTool strips mcp prefix", () => {
  assert.equal(shortTool("mcp__server__read_file"), "read_file");
  assert.equal(shortTool("bash"), "bash");
});

test("composeToolTimer formats tool name and duration", () => {
  assert.equal(composeToolTimer("bash", 4200), "⏱ bash 4.2s");
  assert.equal(composeToolTimer("mcp__fs__read", 1500), "⏱ read 1.5s");
});

test("stripControlChars replaces control chars with space", () => {
  assert.equal(stripControlChars("foo\x00bar\x1bbaz"), "foo bar baz");
});

test("clipTitle bounds length and trims on word boundary", () => {
  assert.equal(clipTitle("short title"), "short title");
  const long = clipTitle("hello world this is a very long title that exceeds the maximum character count", 30);
  assert.ok(long.length <= 30);
  assert.ok(long.endsWith("…"));
});

test("pickGlyph cycles working glyphs when running and returns idle when not", () => {
  assert.equal(pickGlyph(false, 0, "▲", ["▖", "▘", "▝", "▗"]), "▲");
  assert.equal(pickGlyph(true, 0, "▲", ["▖", "▘", "▝", "▗"]), "▖");
  assert.equal(pickGlyph(true, 1, "▲", ["▖", "▘", "▝", "▗"]), "▘");
  assert.equal(pickGlyph(true, 4, "▲", ["▖", "▘", "▝", "▗"]), "▖");
});

test("composeTitle combines glyph and title with fallback", () => {
  assert.equal(composeTitle("▲", "My Session"), "▲ My Session");
  assert.equal(composeTitle("▲", "", "OpenCode"), "▲ OpenCode");
  assert.equal(composeTitle("▲", undefined, "OpenCode"), "▲ OpenCode");
  assert.equal(composeTitle("▲", "My Session", undefined, "⏱ bash 12s"), "▲ My Session · ⏱ bash 12s");
  assert.equal(composeTitle("▲", "My Session", "OpenCode", "⏱ bash 1.2s"), "▲ My Session · ⏱ bash 1.2s");
  assert.equal(composeTitle("▲", "", "OpenCode", "⏱ read 0.5s"), "▲ OpenCode · ⏱ read 0.5s");
});

test("composeTitle clips long title keeping tool timer within 80 chars", () => {
  const longTitle = "a".repeat(100);
  const title = composeTitle("▲", longTitle, "OpenCode", "⏱ bash 12s");
  assert.equal(title.length, 80);
  assert.ok(title.endsWith("… · ⏱ bash 12s"));
  assert.ok(title.startsWith("▲ aaaa"));
});

test("turn execution duration calculation", () => {
  const start = 100000;
  const end = 177000;
  const elapsed = Math.max(0, Math.round((end - start) / 1000));
  const at = new Date(2026, 10, 18, 21, 49);
  assert.equal(composeTurnEnd(elapsed, at, "▲"), "▲ Worked for 1m 17s · done 9:49 PM");
});

test("tool tracker: id-keying, name recording, start, finish and oldest lookup", () => {
  const tracker = createToolTracker();
  // 1. Tool input started provides id, name and sessionID
  recordToolName(tracker, "call_1", "bash", "ses_1");
  assert.equal(tracker.names["call_1"], "bash");

  // 2. Tool called starts timer keyed by id
  startTool(tracker, "call_1", "ses_1", 1000);
  assert.equal(tracker.running["call_1"]?.tool, "bash");
  assert.equal(tracker.running["call_1"]?.start, 1000);

  // 3. Second tool with unknown name falls back to "tool"
  startTool(tracker, "call_2", "ses_1", 2000);
  assert.equal(tracker.running["call_2"]?.tool, "tool");

  // 4. Oldest running tool selection
  const oldest = getOldestRunningTool(tracker, "ses_1");
  assert.ok(oldest);
  assert.equal(oldest.id, "call_1");
  assert.equal(oldest.tool, "bash");

  // 5. Tool finished clears by id
  finishTool(tracker, "call_1");
  assert.equal(tracker.running["call_1"], undefined);
  assert.equal(tracker.names["call_1"], undefined);

  // 6. Oldest is now call_2
  const nextOldest = getOldestRunningTool(tracker, "ses_1");
  assert.ok(nextOldest);
  assert.equal(nextOldest.id, "call_2");

  // 7. Tool input started for call_3 but never called before execution end
  recordToolName(tracker, "call_3", "read_file", "ses_1");
  assert.equal(tracker.names["call_3"], "read_file");

  // 8. Execution end clears remaining tools and name map for session
  clearExecutionTools(tracker, "ses_1");
  assert.equal(tracker.running["call_2"], undefined);
  assert.equal(tracker.names["call_3"], undefined);
  assert.equal(getOldestRunningTool(tracker, "ses_1"), undefined);
});

test("composeVpnRow mirrors pi's vpn row", () => {
  assert.equal(composeVpnRow(null, 0), undefined);
  assert.equal(composeVpnRow({ rotating: true }, 0), "vpn rotating…");
  assert.equal(composeVpnRow({ rotating: true, model: "m-free" }, 0), "vpn rotating for m-free…");
  const limited = { allRateLimited: true, refreshIn: 30, at: 1000_000, model: "m-free", mode: "direct" };
  assert.equal(composeVpnRow(limited, 1010), "vpn all rate-limited for m-free (refresh in 20s)");
  assert.equal(composeVpnRow(limited, 1031), "vpn direct");
  assert.equal(
    composeVpnRow({ mode: "tunnel", server: "CH#524", country: "CH", egressIp: "1.2.3.4" }, 0),
    "vpn tunnel CH#524 CH 1.2.3.4",
  );
  assert.equal(composeVpnRow({ mode: "direct", hostIpFlaggedUntil: 100 }, 50), "vpn direct (host ip flagged)");
  assert.equal(composeVpnRow({ mode: "direct", hostIpFlaggedUntil: 100 }, 150), "vpn direct");
  assert.equal(composeVpnRow({ mode: "direct", signedOut: true }, 0), "vpn signed out (run protonvpn signin)");
});

test("parseChildLog: identifies running, ended, and dead pid child logs", () => {
  const runningLog = JSON.stringify({ type: "rlm_child_start", id: "c1", ts: 1000, pid: 1234 }) + "\n";
  assert.deepEqual(parseChildLog(runningLog, () => true), { running: true, started: 1000, pid: 1234 });

  const endedLog =
    JSON.stringify({ type: "rlm_child_start", id: "c1", ts: 1000, pid: 1234 }) +
    "\n" +
    JSON.stringify({ type: "step_update", text: "step 1" }) +
    "\n" +
    JSON.stringify({ type: "rlm_child_end", id: "c1", ok: true, ts: 1025 }) +
    "\n";
  assert.deepEqual(parseChildLog(endedLog, () => true), { running: false, started: 1000, pid: 1234 });

  const deadPidLog = JSON.stringify({ type: "rlm_child_start", id: "c2", ts: 1000, pid: 99999 }) + "\n";
  assert.deepEqual(parseChildLog(deadPidLog, (pid) => pid !== 99999), { running: false, started: 1000, pid: 99999 });

  assert.deepEqual(parseChildLog(""), { running: false });
});

test("composeRlmRow formats live child status", () => {
  assert.equal(composeRlmRow(0), undefined);
  assert.equal(composeRlmRow(-1), undefined);
  assert.equal(composeRlmRow(1), "rlm 1 running");
  assert.equal(composeRlmRow(1, 15), "rlm 1 running (15s)");
  assert.equal(composeRlmRow(2, 75), "rlm 2 running (1m 15s)");
});

test("parseRlmChildrenRow aggregates running logs with oldest elapsed time", () => {
  const child1 = JSON.stringify({ type: "rlm_child_start", id: "c1", ts: 1000 }) + "\n";
  const child2 = JSON.stringify({ type: "rlm_child_start", id: "c2", ts: 1010 }) + "\n";
  const child3 =
    JSON.stringify({ type: "rlm_child_start", id: "c3", ts: 990 }) +
    "\n" +
    JSON.stringify({ type: "rlm_child_end", id: "c3", ok: true, ts: 1005 }) +
    "\n";

  const row = parseRlmChildrenRow([child1, child2, child3], 1020);
  assert.equal(row, "rlm 2 running (20s)");

  assert.equal(parseRlmChildrenRow([child3], 1020), undefined);
  assert.equal(parseRlmChildrenRow([], 1020), undefined);
});

test("parseChildLog: identifies end record in a large tail after thousands of intermediate lines", () => {
  const start = JSON.stringify({ type: "rlm_child_start", id: "c_large", ts: 1000, pid: 1234 }) + "\n";
  const intermediate = ('{"type":"step_update","text":"' + "x".repeat(100) + '"}\n').repeat(500);
  const end = JSON.stringify({ type: "rlm_child_end", id: "c_large", ok: true, ts: 1060 }) + "\n";

  const fullLog = start + intermediate + end;
  const sampled = start + fullLog.slice(-4096);
  assert.deepEqual(parseChildLog(sampled, () => true), { running: false, started: 1000, pid: 1234 });
});

test("readChildLogSample: reads head and tail bounded from large file (>8 KB)", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "icedos-test-"));
  const tmpFile = path.join(tmpDir, "child.jsonl");
  const start = JSON.stringify({ type: "rlm_child_start", id: "c_bounded", ts: 1000, pid: 1234 }) + "\n";
  const intermediate = ('{"type":"step_update","text":"' + "y".repeat(100) + '"}\n').repeat(100);
  const end = JSON.stringify({ type: "rlm_child_end", id: "c_bounded", ok: true, ts: 1050 }) + "\n";
  const content = start + intermediate + end;
  assert.ok(content.length > 8192);
  writeFileSync(tmpFile, content);
  try {
    const sampled = readChildLogSample(tmpFile);
    assert.ok(sampled.length < content.length);
    assert.ok(sampled.startsWith(start));
    assert.ok(sampled.endsWith(end));
    assert.deepEqual(parseChildLog(sampled, () => true), { running: false, started: 1000, pid: 1234 });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("readChildLogSample: reads start line exceeding 4 KB of escaped unicode chars (>8 KB file)", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "icedos-test-"));
  const tmpFile = path.join(tmpDir, "child-unicode.jsonl");
  const start = '{"type":"rlm_child_start","id":"c_uni","ts":1000,"pid":1234,"prompt":"' + "\\u03b1".repeat(1500) + '"}\n';
  const intermediate = ('{"type":"step_update","text":"' + "z".repeat(100) + '"}\n').repeat(50);
  const end = JSON.stringify({ type: "rlm_child_end", id: "c_uni", ok: true, ts: 1060 }) + "\n";
  const content = start + intermediate + end;
  assert.ok(start.length > 4096);
  assert.ok(content.length > 8192);
  writeFileSync(tmpFile, content);
  try {
    const sampled = readChildLogSample(tmpFile);
    assert.ok(sampled.startsWith(start));
    assert.ok(sampled.endsWith(end));
    assert.deepEqual(parseChildLog(sampled, () => true), { running: false, started: 1000, pid: 1234 });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("updateToolProgress: updates tool name for nested CodeMode calls and reverts on completion", () => {
  const tracker = createToolTracker();
  recordToolName(tracker, "call_exec", "execute", "sess_1");
  startTool(tracker, "call_exec", "sess_1", 1000);

  const t1 = getOldestRunningTool(tracker, "sess_1");
  assert.ok(t1);
  assert.equal(t1.tool, "execute");
  assert.equal(composeToolTimer(t1.tool, 12000), "⏱ execute 12.0s");

  // CodeMode tool.before emits progress with running nested tool
  updateToolProgress(tracker, "call_exec", {
    toolCalls: [{ tool: "kernel.ipython", status: "running" }],
  });
  const t2 = getOldestRunningTool(tracker, "sess_1");
  assert.ok(t2);
  assert.equal(t2.tool, "kernel.ipython");
  assert.equal(composeToolTimer(t2.tool, 12000), "⏱ kernel.ipython 12.0s");

  // CodeMode tool.after emits progress with completed nested tool -> reverts to execute
  updateToolProgress(tracker, "call_exec", {
    toolCalls: [{ tool: "kernel.ipython", status: "completed" }],
  });
  const t3 = getOldestRunningTool(tracker, "sess_1");
  assert.ok(t3);
  assert.equal(t3.tool, "execute");
  assert.equal(composeToolTimer(t3.tool, 15000), "⏱ execute 15.0s");

  // finishTool clears the tracker
  finishTool(tracker, "call_exec");
  assert.equal(getOldestRunningTool(tracker, "sess_1"), undefined);
});

test("title keeps changing while working and stands still when idle", () => {
  const working = ["◰", "◳", "◲", "◱"];
  const running = new Set<string>();
  for (let tick = 0; tick < 8; tick++) {
    running.add(composeTitle(pickGlyph(true, tick, "◫", working), "ses_1", "OpenCode"));
  }
  assert.equal(running.size, 4);

  const idle = new Set<string>();
  for (let tick = 0; tick < 8; tick++) {
    idle.add(composeTitle(pickGlyph(false, tick, "◫", working), "ses_1", "OpenCode"));
  }
  assert.deepEqual([...idle], ["◫ ses_1"]);

  // A running tool keeps changing the title even while the glyph repeats.
  const early = composeTitle("◰", "ses_1", "OpenCode", composeToolTimer("bash", 0));
  const later = composeTitle("◰", "ses_1", "OpenCode", composeToolTimer("bash", 1200));
  assert.notEqual(early, later);
  assert.equal(later, "◰ ses_1 · ⏱ bash 1.2s");
});

test("composeRelayRow shows the group next to the relay id", () => {
  assert.equal(composeRelayRow({ id: "abc12", groups: [], peers: 0 }), "relay abc12");
  assert.equal(composeRelayRow({ id: "abc12", groups: ["gb04"], peers: 0 }), "relay abc12 · g gb04");
  assert.equal(composeRelayRow({ id: "abc12", groups: ["gb04"], peers: 1 }), "relay abc12 · g gb04 · 1 peer");
  assert.equal(composeRelayRow({ id: "abc12", groups: ["gb04"], peers: 2 }), "relay abc12 · g gb04 · 2 peers");
});

test("composeRelayRow lists up to two groups by name and counts the rest", () => {
  assert.equal(composeRelayRow({ id: "abc12", groups: ["g1", "g2"], peers: 0 }), "relay abc12 · g g1,g2");
  assert.equal(
    composeRelayRow({ id: "abc12", groups: ["g1", "g2"], names: { g1: "planner" }, peers: 0 }),
    "relay abc12 · g planner,g2",
  );
  assert.equal(
    composeRelayRow({ id: "abc12", groups: ["g1", "g2", "g3"], names: { g1: "planner" }, peers: 3 }),
    "relay abc12 · g planner+2 · 3 peers",
  );
});

test("recordGroups reads the new list and falls back to the old single group", () => {
  assert.deepEqual(recordGroups({ groups: ["g1", "g2"], group: "old" }), ["g1", "g2"]);
  assert.deepEqual(recordGroups({ group: "old" }), ["old"]);
  assert.deepEqual(recordGroups({ groups: [] , group: "old" }), ["old"]);
  assert.deepEqual(recordGroups({}), []);
  assert.deepEqual(recordGroups(undefined), []);
});

test("groupNames reads names from the state dir and skips anything unsafe", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "icedos-test-"));
  try {
    mkdirSync(path.join(tmpDir, "groups"), { recursive: true });
    writeFileSync(path.join(tmpDir, "groups", "g1.json"), JSON.stringify({ id: "g1", name: "planner" }));
    writeFileSync(path.join(tmpDir, "groups", "g2.json"), JSON.stringify({ id: "g2" }));
    assert.deepEqual(groupNames(tmpDir, ["g1", "g2", "../../etc/passwd", "missing"]), { g1: "planner" });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("readRelayState keeps a group that only the group file records", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "icedos-test-"));
  try {
    const roots = path.join(tmpDir, "opencode", "roots");
    const sessions = path.join(tmpDir, "sessions");
    mkdirSync(roots, { recursive: true });
    mkdirSync(sessions, { recursive: true });
    writeFileSync(path.join(roots, "ses_root.json"), JSON.stringify({ relayId: "abc12" }));
    // The record never learned its group; the group file still lists the session.
    writeFileSync(path.join(sessions, "abc12.json"), JSON.stringify({ id: "abc12", kind: "opencode", pid: 1 }));
    mkdirSync(path.join(tmpDir, "state", "groups"), { recursive: true });
    writeFileSync(path.join(tmpDir, "state", "groups", "gf1a.json"), JSON.stringify({ id: "gf1a", members: ["abc12"] }));
    assert.deepEqual(readRelayState(tmpDir, "ses_root", () => true, path.join(tmpDir, "state")), {
      id: "abc12",
      groups: ["gf1a"],
      peers: 0,
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("readRelayState reads the relay id, group and live peers from agent-relay files", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "icedos-test-"));
  try {
    const roots = path.join(tmpDir, "opencode", "roots");
    const sessions = path.join(tmpDir, "sessions");
    mkdirSync(roots, { recursive: true });
    mkdirSync(sessions, { recursive: true });
    writeFileSync(path.join(roots, "ses_root.json"), JSON.stringify({ rootSessionID: "ses_root", relayId: "abc12" }));
    const rec = (id: string, pid: number, group?: string) =>
      writeFileSync(path.join(sessions, `${id}.json`), JSON.stringify({ id, kind: "opencode", pid, group }));
    rec("abc12", 1, "gb04");
    rec("def34", 2, "gb04");
    rec("zzz99", 3, "gb04");
    rec("out01", 4, "other");

    const alive = (pid: number) => pid !== 3;
    assert.deepEqual(readRelayState(tmpDir, "ses_root", alive), { id: "abc12", groups: ["gb04"], peers: 1 });
    assert.deepEqual(readRelayState(tmpDir, "ses_root", () => true), { id: "abc12", groups: ["gb04"], peers: 2 });

    // A session outside any group shows the bare ID.
    rec("abc12", 1);
    assert.deepEqual(readRelayState(tmpDir, "ses_root", alive), { id: "abc12", groups: [], peers: 0 });

    // agent-relay writes the roots entry on the first model request, so there is no row before it.
    assert.equal(readRelayState(tmpDir, "ses_unknown", alive), undefined);

    // Several groups: peers are the union and names come from the state dir.
    rec("abc12", 1, "g1");
    const both = path.join(sessions, "abc12.json");
    writeFileSync(both, JSON.stringify({ id: "abc12", kind: "opencode", pid: 1, groups: ["g1", "g2"] }));
    rec("def34", 2, "g2");
    rec("out01", 4, "other");
    mkdirSync(path.join(tmpDir, "state", "groups"), { recursive: true });
    writeFileSync(path.join(tmpDir, "state", "groups", "g1.json"), JSON.stringify({ id: "g1", name: "planner" }));
    assert.deepEqual(readRelayState(tmpDir, "ses_root", alive, path.join(tmpDir, "state")), {
      id: "abc12",
      groups: ["g1", "g2"],
      names: { g1: "planner" },
      peers: 1,
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("withRelay puts the relay ID between the glyph and the title", () => {
  assert.equal(composeTitle("▲", withRelay("My Session", "49bcd"), "OpenCode", "⏱ bash 2s"), "▲ 49bcd · My Session · ⏱ bash 2s");
  assert.equal(withRelay("My Session", ""), "My Session");
});

test("sessionTitle: user name beats topic beats OpenCode's title beats fallback", () => {
  const s = createTopicState();
  assert.equal(sessionTitle(s, "a", undefined), DEFAULT_FALLBACK_TITLE);
  assert.equal(sessionTitle(s, "a", "New session - 2026-12-15T10:00:00.000Z"), DEFAULT_FALLBACK_TITLE);
  noteTitle(s, "a", undefined);
  noteRename(s, "a", "Auto title"); // OpenCode's one-time title, from the fallback
  assert.equal(sessionTitle(s, "a", "Auto title"), "Auto title");
  s.topics.a = "Generated topic";
  assert.equal(sessionTitle(s, "a", "Auto title"), "Generated topic");
  noteRename(s, "a", "My name");
  assert.equal(sessionTitle(s, "a", "My name"), "My name");
});

test("noteRename: a resumed session's first rename is the user's", () => {
  const s = createTopicState();
  noteTitle(s, "b", "Existing title");
  noteRename(s, "b", "Existing title");
  assert.equal(s.userNamed.b, undefined);
  noteRename(s, "b", "Renamed");
  assert.equal(s.userNamed.b, true);
});

test("inboxPromptText takes typed prompts and relay messages only", () => {
  assert.equal(inboxPromptText({ type: "user", payload: { text: "hi there" } }), "hi there");
  assert.equal(inboxPromptText({ type: "synthetic", payload: { text: "relay", description: "agent-relay" } }), "relay");
  assert.equal(inboxPromptText({ type: "synthetic", payload: { text: "x" } }), "");
  assert.equal(inboxPromptText({ type: "compaction", payload: {} }), "");
});

test("requestTopic passes --current and skips short follow-ups once a topic exists", async () => {
  const s = createTopicState();
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    return `topic ${calls.length}`;
  };
  assert.equal(await requestTopic(s, "a", "yes", run), true); // no topic yet: short prompts still count
  assert.deepEqual(calls[0], []);
  assert.equal(await requestTopic(s, "a", "continue", run), false);
  assert.equal(calls.length, 1);
  assert.equal(await requestTopic(s, "a", "now refactor the parser", run), true);
  assert.deepEqual(calls[1], ["--current", "topic 1"]);
  assert.equal(s.topics.a, "topic 2");
});

test("requestTopic: a late result for an older prompt or a renamed session does not land", async () => {
  const s = createTopicState();
  const resolvers: Array<(t: string) => void> = [];
  const run = () => new Promise<string | undefined>((r) => resolvers.push(r));
  const first = requestTopic(s, "a", "first long prompt here", run);
  const second = requestTopic(s, "a", "second long prompt here", run);
  const other = requestTopic(s, "b", "other session prompt", run);
  resolvers[1]("Second");
  resolvers[0]("First");
  resolvers[2]("Other");
  assert.deepEqual(await Promise.all([first, second, other]), [false, true, true]);
  assert.equal(s.topics.a, "Second");
  assert.equal(s.topics.b, "Other");

  const late = requestTopic(s, "b", "another long prompt", run);
  noteRename(s, "b", "Real title");
  noteRename(s, "b", "User name");
  resolvers[3]("Late");
  assert.equal(await late, false);
  assert.equal(sessionTitle(s, "b", "User name"), "User name");
});

test("runAgentTitle reads stdin, prints the title, and treats exit 1 as no title", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agent-title-"));
  try {
    const bin = path.join(dir, "agent-title");
    writeFileSync(bin, '#!/bin/sh\nin=$(cat)\n[ "$in" = fail ] && exit 1\necho "$* | $in"\n', { mode: 0o755 });
    const run = runAgentTitle(bin);
    assert.equal(await run(["--current", "Old"], "hello"), "--current Old | hello");
    assert.equal(await run([], "fail"), undefined);
    assert.equal(await runAgentTitle(path.join(dir, "missing"))([], "x"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isWorking: a running child counts, a member waiting on the user wins", () => {
  const has = (...ids: string[]) => (id: string) => ids.includes(id);
  assert.equal(isWorking(["root", "kid"], has(), has()), false);
  assert.equal(isWorking(["root", "kid"], has("kid"), has()), true);
  assert.equal(isWorking(["root", "kid"], has("root", "kid"), has("kid")), false);
});

test("topics outlive the TUI, and a user's name still wins after a resume", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "topics-"));
  try {
    const fallback = "New session - 2026-12-31T00:00:00.000Z";
    const first = createTopicState(`${dir}/topics`);
    for (const id of ["a", "b", "c"]) {
      noteTitle(first, id, fallback);
      await requestTopic(first, id, "a long enough prompt", async () => `Topic ${id}`);
      noteRename(first, id, "Native title");
    }
    noteRename(first, "b", "Mine");

    const second = createTopicState(`${dir}/topics`);
    noteTitle(second, "a", "Native title");
    assert.equal(sessionTitle(second, "a", "Native title"), "Topic a");
    noteTitle(second, "b", "Mine");
    assert.equal(sessionTitle(second, "b", "Mine"), "Mine");
    // Renamed while no TUI was open.
    noteTitle(second, "c", "Renamed elsewhere");
    assert.equal(sessionTitle(second, "c", "Renamed elsewhere"), "Renamed elsewhere");
    assert.equal(await requestTopic(second, "c", "another long prompt", async () => "Nope"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
