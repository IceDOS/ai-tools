import { test } from "node:test";
import assert from "node:assert/strict";
const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");

import { RelayError } from "../core.ts";
import {
  LAUNCH_BIN,
  SPAWN_SOCKET,
  launchConfig,
  launchConfigPath,
  promptArgs,
  spawn,
  spawnOptions,
} from "../spawn.ts";
import { tmpRoot } from "./helpers.ts";

const AGENTS = {
  claude: { command: ["claude"], label: "Claude Code" },
  "pi-agent": { command: ["pi"], label: "Pi" },
  opencode: { command: ["opencode"] },
  antigravity: { command: ["agy"], label: "Antigravity CLI" },
};

function writeConfig(dir: string, agents: Record<string, unknown> = AGENTS): string {
  const file = path.join(dir, "agent-launch.json");
  fs.writeFileSync(file, JSON.stringify({ agents, defaultAgent: "", relayIds: true }));
  return file;
}

// The nix wrapper shape: the config path lives in the exec line, not in the environment.
function writeWrapper(dir: string, configPath: string): string {
  const file = path.join(dir, "agent-launch");
  fs.writeFileSync(
    file,
    "#! /bin/bash\nexport PATH=/nix/store/fzf/bin\n" +
      `exec /nix/store/py/bin/python3 /nix/store/al/agent_launch.py --config ${configPath} "$@"\n`,
  );
  fs.chmodSync(file, 0o755);
  return file;
}

function capture() {
  const calls: string[][] = [];
  return {
    calls,
    exec: (argv: string[]) => {
      calls.push(argv);
      return { status: 0 };
    },
  };
}

test("promptArgs matches each agent CLI's own flags", () => {
  // claude's wrapper prepends a variadic flag, so the prompt needs an end-of-options marker.
  assert.deepEqual(promptArgs("claude", "hi"), ["--", "hi"]);
  assert.deepEqual(promptArgs("pi", "hi"), ["hi"]);
  assert.deepEqual(promptArgs("pi-agent", "hi"), ["hi"]);
  assert.deepEqual(promptArgs("opencode", "hi"), ["--prompt", "hi"]);
  assert.deepEqual(promptArgs("agy", "hi"), ["-i", "hi"]);
  assert.deepEqual(promptArgs("antigravity", "hi"), ["-i", "hi"]);
  // An unknown agent still gets a positional prompt instead of silently dropping it.
  assert.deepEqual(promptArgs("future-agent", "hi"), ["hi"]);
  assert.deepEqual(promptArgs("claude"), []);
  assert.deepEqual(promptArgs("claude", ""), []);
});

test("launchConfigPath prefers AGENT_LAUNCH_CONFIG", () => {
  assert.equal(launchConfigPath({ AGENT_LAUNCH_CONFIG: "/x/agent-launch.json" }), "/x/agent-launch.json");
});

test("launchConfigPath reads --config out of the agent-launch wrapper", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  const wrapper = writeWrapper(root, cfg);
  assert.equal(launchConfigPath({ PATH: root }), cfg);
  assert.equal(launchConfigPath({ AGENT_LAUNCH_BIN: wrapper }), cfg);
});

test("launchConfigPath ignores a --config mention in a wrapper comment", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  const wrapper = path.join(root, "agent-launch");
  // The nix wrapper explains itself in a comment above the exec line; the comment must not win.
  fs.writeFileSync(
    wrapper,
    "#! /bin/bash\n# spawn reads this instead of parsing the --config flag out of this script.\n" +
      `exec /nix/store/py/bin/python3 /nix/store/al/agent_launch.py --config ${cfg} "$@"\n`,
  );
  fs.chmodSync(wrapper, 0o755);
  assert.equal(launchConfigPath({ AGENT_LAUNCH_BIN: wrapper }), cfg);
});

test("launchConfigPath gives up without agent-launch", () => {
  assert.equal(launchConfigPath({ PATH: "/nonexistent" }), undefined);
});

test("launchConfig parses agents and rejects a missing or broken config", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  assert.deepEqual(Object.keys(launchConfig({ configPath: cfg }).agents).sort(), Object.keys(AGENTS).sort());
  assert.throws(() => launchConfig({ configPath: path.join(root, "nope.json") }), RelayError);
  fs.writeFileSync(path.join(root, "bad.json"), "not json");
  assert.throws(() => launchConfig({ configPath: path.join(root, "bad.json") }), /not JSON|unreadable/);
  assert.throws(() => launchConfig({ env: { PATH: "/nonexistent" } }), /agent-launch config not found/);
});

test("spawn builds tmux argv with the preassigned id, cwd and prompt", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd);
  const { calls, exec } = capture();
  const res = spawn(undefined, { agent: "claude", cwd, prompt: "hello world" }, { configPath: cfg, id: "abc12", exec, env: {} });
  assert.deepEqual(calls, [[
    "tmux", "-L", SPAWN_SOCKET, "new-session", "-d",
    "-s", "ar-abc12",
    "-c", cwd,
    "-e", "AGENT_RELAY_ID=abc12", "-e", "AGENT_RELAY_PREASSIGN=abc12",
    "--", "bash", "-lc", 'exec "$@"', "agent-relay-spawn",
    LAUNCH_BIN, "--config", cfg, "--agent", "claude", "--auto-account",
    "--", "--", "hello world",
  ]]);
  assert.equal(res.session, "ar-abc12");
  assert.equal(res.id, "abc12");
  assert.equal(res.attach, `tmux -L ${SPAWN_SOCKET} attach -t ar-abc12`);
  assert.equal(res.agent, "claude");
  assert.deepEqual(res.argv, calls[0]);
});

test("spawn without a prompt leaves the agent argv untouched", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  const { calls, exec } = capture();
  spawn(undefined, { agent: "pi-agent", cwd: root }, { configPath: cfg, id: "def34", exec, env: {} });
  const argv = calls[0];
  // Only tmux's own end-of-options marker: no prompt means no `--` before the agent args.
  assert.equal(argv.filter((a) => a === "--").length, 1);
  assert.deepEqual(argv.slice(argv.indexOf("--")), [
    "--", "bash", "-lc", 'exec "$@"', "agent-relay-spawn",
    LAUNCH_BIN, "--config", cfg, "--agent", "pi-agent", "--auto-account",
  ]);
});

test("opencode and agy prompts use their own flags in the tmux argv", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  const { calls, exec } = capture();
  spawn(undefined, { agent: "opencode", cwd: root, prompt: "go" }, { configPath: cfg, id: "aaa11", exec });
  spawn(undefined, { agent: "antigravity", cwd: root, prompt: "go" }, { configPath: cfg, id: "bbb22", exec });
  assert.deepEqual(calls[0].slice(-2), ["--prompt", "go"]);
  assert.deepEqual(calls[1].slice(-2), ["-i", "go"]);
});

test("spawn hands the group and name to addPending before tmux runs", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  const stateDir = path.join(root, "state");
  const seen: string[] = [];
  const relay = {
    addPending(id: string, input: { groups: string[]; name?: string }) {
      seen.push(`pending ${id} ${input.groups.join(",")} ${input.name ?? ""}`);
      fs.mkdirSync(path.join(stateDir, "pending"), { recursive: true });
      fs.writeFileSync(path.join(stateDir, "pending", `${id}.json`), JSON.stringify(input));
    },
  };
  const exec = (argv: string[]) => {
    // The pending entry must already exist: the agent can register before tmux returns.
    seen.push(`exec ${fs.existsSync(path.join(stateDir, "pending", "ccc33.json"))}`);
    return { status: 0 };
  };
  spawn(relay, { agent: "claude", cwd: root, group: "g1", name: "worker" }, { configPath: cfg, id: "ccc33", exec, stateDir });
  assert.deepEqual(seen, ["pending ccc33 g1 worker", "exec true"]);
});

test("spawn still works when core has no addPending yet", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  const { calls, exec } = capture();
  const res = spawn({}, { agent: "claude", cwd: root, group: "g1" }, { configPath: cfg, id: "ddd44", exec });
  assert.equal(res.id, "ddd44");
  assert.equal(calls.length, 1);
});

test("spawn validates the agent against agent-launch's config", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  const { calls, exec } = capture();
  assert.throws(
    () => spawn(undefined, { agent: "nope", cwd: root }, { configPath: cfg, exec }),
    /unknown agent nope; valid: antigravity, claude, opencode, pi-agent/,
  );
  assert.throws(() => spawn(undefined, { agent: "", cwd: root }, { configPath: cfg, exec }), /needs an agent/);
  assert.equal(calls.length, 0);
});

test("spawn rejects a cwd that is not an existing directory", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  const file = path.join(root, "file.txt");
  fs.writeFileSync(file, "");
  const { calls, exec } = capture();
  assert.throws(() => spawn(undefined, { agent: "claude", cwd: path.join(root, "missing") }, { configPath: cfg, exec }), /cwd is not a directory/);
  assert.throws(() => spawn(undefined, { agent: "claude", cwd: file }, { configPath: cfg, exec }), /cwd is not a directory/);
  assert.equal(calls.length, 0);
});

test("spawn rejects a malformed group, prompt or name", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  const { exec } = capture();
  const bad = [
    { agent: "claude", cwd: root, group: "" },
    { agent: "claude", cwd: root, group: 7 as unknown as string },
    { agent: "claude", cwd: root, prompt: 7 as unknown as string },
    { agent: "claude", cwd: root, name: "  " },
  ];
  for (const input of bad) assert.throws(() => spawn(undefined, input, { configPath: cfg, exec }), RelayError);
});

test("a failed tmux throws a RelayError and drops the pending entry", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  const stateDir = path.join(root, "state");
  const pendingFile = path.join(stateDir, "pending", "eee55.json");
  const relay = {
    addPending() {
      fs.mkdirSync(path.dirname(pendingFile), { recursive: true });
      fs.writeFileSync(pendingFile, "{}");
    },
  };
  assert.throws(
    () => spawn(relay, { agent: "claude", cwd: root }, { configPath: cfg, id: "eee55", stateDir, exec: () => ({ status: 1, stderr: "duplicate session: ar-eee55" }) }),
    /tmux new-session failed: duplicate session: ar-eee55/,
  );
  assert.equal(fs.existsSync(pendingFile), false);
});

test("a missing tmux binary surfaces as a RelayError, not a crash", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  const err = Object.assign(new Error("spawn tmux ENOENT"), { code: "ENOENT" });
  assert.throws(
    () => spawn(undefined, { agent: "claude", cwd: root }, { configPath: cfg, exec: () => ({ status: null, error: err }) }),
    /tmux new-session failed: spawn tmux ENOENT \(set AGENT_RELAY_TMUX/,
  );
});

test("spawn carries a temp AGENT_RELAY_ROOT/STATE into the agent's environment", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  const { calls, exec } = capture();
  spawn(undefined, { agent: "claude", cwd: root }, {
    configPath: cfg,
    id: "fff66",
    exec,
    env: { PATH: "/x", AGENT_RELAY_ROOT: "/tmp/r", AGENT_RELAY_STATE: "/tmp/s", AGENT_RELAY_NO_WEB: "1" },
  });
  assert.deepEqual(calls[0].slice(calls[0].indexOf("-e"), calls[0].indexOf("--")), [
    "-e", "AGENT_RELAY_ID=fff66", "-e", "AGENT_RELAY_PREASSIGN=fff66",
    "-e", "AGENT_RELAY_ROOT=/tmp/r", "-e", "AGENT_RELAY_STATE=/tmp/s", "-e", "AGENT_RELAY_NO_WEB=1",
  ]);
});

test("spawn honours a socket override", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  const { calls, exec } = capture();
  const res = spawn(undefined, { agent: "claude", cwd: root }, { configPath: cfg, id: "ggg77", exec, socket: "ar-test" });
  assert.deepEqual(calls[0].slice(0, 3), ["tmux", "-L", "ar-test"]);
  assert.equal(res.attach, "tmux -L ar-test attach -t ar-ggg77");
});

test("spawn runs the agent under a login shell so home.sessionVariables survive tmux", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  const { calls, exec } = capture();
  spawn(undefined, { agent: "claude", cwd: root }, { configPath: cfg, id: "hhh88", exec, env: { SHELL: "/run/current-system/sw/bin/zsh" } });
  const argv = calls[0];
  const start = argv.indexOf("--") + 1;
  assert.deepEqual(argv.slice(start, start + 5), ["/run/current-system/sw/bin/zsh", "-lc", 'exec "$@"', "agent-relay-spawn", LAUNCH_BIN]);
  // A systemd user manager has no $SHELL; bash is always on the profile.
  spawn(undefined, { agent: "claude", cwd: root }, { configPath: cfg, id: "iii99", exec, env: {} });
  assert.deepEqual(calls[1].slice(calls[1].indexOf("--") + 1, calls[1].indexOf("--") + 2), ["bash"]);
  // An explicit shell wins over the environment.
  spawn(undefined, { agent: "claude", cwd: root }, { configPath: cfg, id: "jjj00", exec, env: { SHELL: "zsh" }, shell: "fish" });
  assert.equal(calls[2][calls[2].indexOf("--") + 1], "fish");
});

test("spawn takes tmux from AGENT_RELAY_TMUX, as a systemd unit must", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  const { calls, exec } = capture();
  spawn(undefined, { agent: "claude", cwd: root }, { configPath: cfg, id: "kkk11", exec, env: { AGENT_RELAY_TMUX: "/nix/store/x/bin/tmux" } });
  assert.equal(calls[0][0], "/nix/store/x/bin/tmux");
  spawn(undefined, { agent: "claude", cwd: root }, { configPath: cfg, id: "lll22", exec, env: {}, tmux: "/opt/tmux" });
  assert.equal(calls[1][0], "/opt/tmux");
  assert.equal(calls[2] ?? undefined, undefined);
});

test("spawn runs the agent-launch it resolved, not whatever the login shell finds first", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  const bin = writeWrapper(root, cfg);
  const { calls, exec } = capture();
  // The wrapper on PATH is both the config source and the binary to run.
  spawn(undefined, { agent: "claude", cwd: root, group: undefined }, { configPath: cfg, id: "mmm33", exec, env: { PATH: root } });
  assert.equal(calls[0][calls[0].indexOf("agent-relay-spawn") + 1], bin);
  spawn(undefined, { agent: "claude", cwd: root }, { configPath: cfg, id: "nnn44", exec, env: {}, launchBin: "/opt/agent-launch" });
  assert.equal(calls[1][calls[1].indexOf("agent-relay-spawn") + 1], "/opt/agent-launch");
});

test("spawnOptions lists agents with labels and the default cwd", () => {
  const root = tmpRoot("spawn-");
  const cfg = writeConfig(root);
  const opts = spawnOptions({ configPath: cfg, env: { AGENT_RELAY_SPAWN_CWD: "/work" } });
  assert.deepEqual(opts.agents, [
    { id: "antigravity", label: "Antigravity CLI" },
    { id: "claude", label: "Claude Code" },
    { id: "opencode", label: "opencode" },
    { id: "pi-agent", label: "Pi" },
  ]);
  assert.equal(opts.cwd, "/work");
  assert.equal(spawnOptions({ configPath: cfg, env: {} }).cwd, process.cwd());
});
