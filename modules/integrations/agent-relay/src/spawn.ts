// Spawn an agent into a relay group in a detached tmux session: id and group are preassigned.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";

import { RelayError, defaultStateDir } from "./core.ts";

export const SPAWN_SOCKET = "agent-relay";
export const LAUNCH_BIN = "agent-launch";

export interface SpawnInput {
  group?: string;
  agent: string;
  cwd: string;
  prompt?: string;
  name?: string;
}

export interface SpawnResult {
  id: string;
  session: string;
  attach: string;
  agent: string;
  cwd: string;
  argv: string[];
}

export interface LaunchAgent {
  command?: string[];
  label?: string;
  resumeArgs?: string[];
  locator?: string;
}

export interface LaunchConfig {
  path: string;
  agents: Record<string, LaunchAgent>;
}

export interface SpawnOptions {
  stateDir?: string;
  configPath?: string;
  env?: Record<string, string | undefined>;
  socket?: string;
  // Login shell that restores home.sessionVariables; defaults to $SHELL.
  shell?: string;
  // tmux binary; defaults to AGENT_RELAY_TMUX, then PATH. A systemd unit has no tmux on PATH.
  tmux?: string;
  // agent-launch to run; defaults to the one on PATH. The login shell may reorder PATH.
  launchBin?: string;
  // Test seam: the id is otherwise random.
  id?: string;
  exec?: (argv: string[]) => { status: number | null; stderr?: string; error?: Error };
}

// What spawn needs from the relay: A7's pending entry. Optional, so spawn also runs before it lands.
export interface SpawnRelay {
  addPending?: (id: string, input: { groups: string[]; name?: string }) => void;
  removePending?: (id: string) => void;
}

// First-prompt flags per agent, from each CLI's own --help; claude gets `--` because the wrapper's
// variadic --dangerously-load-development-channels ate the prompt before icedos.nix used `=value`.
const PROMPT_ARGS: Record<string, (prompt: string) => string[]> = {
  claude: (prompt) => ["--", prompt],
  pi: (prompt) => [prompt],
  "pi-agent": (prompt) => [prompt],
  opencode: (prompt) => ["--prompt", prompt],
  agy: (prompt) => ["-i", prompt],
  antigravity: (prompt) => ["-i", prompt],
};

// A positional prompt is the common convention; an agent this module does not know still starts.
export function promptArgs(agent: string, prompt?: string): string[] {
  if (prompt === undefined || prompt === "") return [];
  const flags = PROMPT_ARGS[agent];
  return flags ? flags(prompt) : [prompt];
}

function which(bin: string, env: Record<string, string | undefined>): string | undefined {
  for (const dir of (env.PATH ?? "").split(":")) {
    if (!dir) continue;
    const file = path.join(dir, bin);
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch {}
  }
  return undefined;
}

// The nix agent-launch wrapper bakes its config path into the argv, so an older build without
// AGENT_LAUNCH_CONFIG still tells us where the config is.
export function launchConfigPath(env: Record<string, string | undefined> = process.env): string | undefined {
  if (env.AGENT_LAUNCH_CONFIG) return env.AGENT_LAUNCH_CONFIG;
  const bin = env.AGENT_LAUNCH_BIN || which(LAUNCH_BIN, env);
  if (!bin) return undefined;
  let text: string;
  try {
    text = fs.readFileSync(bin, "utf8").slice(0, 64 * 1024);
  } catch {
    return undefined;
  }
  // A comment may mention the flag (the nix wrapper explains itself); only command lines count.
  const body = text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  return /--config\s+(\S+)/.exec(body)?.[1];
}

export function launchConfig(opts: { configPath?: string; env?: Record<string, string | undefined> } = {}): LaunchConfig {
  const env = opts.env ?? process.env;
  const file = opts.configPath ?? launchConfigPath(env);
  if (!file) throw new RelayError("agent-launch config not found (set AGENT_LAUNCH_CONFIG or put agent-launch on PATH)");
  let parsed: any;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e: any) {
    throw new RelayError(`agent-launch config unreadable: ${file} (${e?.code ?? "not JSON"})`);
  }
  const agents = parsed?.agents && typeof parsed.agents === "object" ? (parsed.agents as Record<string, LaunchAgent>) : {};
  return { path: file, agents };
}

export function validateSpawn(input: SpawnInput, agents: Record<string, LaunchAgent>): void {
  const agent = typeof input?.agent === "string" ? input.agent.trim() : "";
  if (!agent) throw new RelayError("spawn needs an agent");
  if (!(agent in agents)) {
    const valid = Object.keys(agents).sort().join(", ");
    throw new RelayError(`unknown agent ${agent}${valid ? `; valid: ${valid}` : "; agent-launch has no agents configured"}`);
  }
  const cwd = typeof input.cwd === "string" ? input.cwd : "";
  if (!cwd) throw new RelayError("spawn needs a cwd");
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(cwd);
  } catch {}
  if (!stat?.isDirectory()) throw new RelayError(`cwd is not a directory: ${cwd}`);
  if (input.group !== undefined && (typeof input.group !== "string" || input.group.trim() === "")) {
    throw new RelayError("group must be a non-empty string");
  }
  if (input.prompt !== undefined && typeof input.prompt !== "string") throw new RelayError("prompt must be a string");
  if (input.name !== undefined && (typeof input.name !== "string" || input.name.trim() === "")) {
    throw new RelayError("name must be a non-empty string");
  }
}

function defaultExec(argv: string[]) {
  const r = spawnSync(argv[0], argv.slice(1), { encoding: "utf8" });
  return { status: r.status, stderr: r.stderr ?? undefined, error: r.error ?? undefined };
}

function hexId(): string {
  return randomBytes(3).toString("hex").slice(0, 5);
}

function dropPending(relay: SpawnRelay | undefined, id: string, opts: SpawnOptions, env: Record<string, string | undefined>): void {
  try {
    relay?.removePending?.(id);
  } catch {}
  try {
    fs.rmSync(path.join(opts.stateDir ?? defaultStateDir(env), "pending", `${id}.json`), { force: true });
  } catch {}
}

export function spawn(relay: SpawnRelay | undefined, input: SpawnInput, opts: SpawnOptions = {}): SpawnResult {
  const env = opts.env ?? process.env;
  const cfg = launchConfig({ ...(opts.configPath ? { configPath: opts.configPath } : {}), env });
  validateSpawn(input, cfg.agents);
  const agent = input.agent.trim();
  const socket = opts.socket ?? SPAWN_SOCKET;
  const id = opts.id ?? hexId();
  const session = `ar-${id}`;
  const agentArgs = promptArgs(agent, input.prompt);
  // tmux copies the server's environment, not ours: a temp root/state must be handed to the agent.
  const carried = ["AGENT_RELAY_ROOT", "AGENT_RELAY_STATE", "AGENT_RELAY_NO_WEB"]
    .filter((key) => env[key])
    .flatMap((key) => ["-e", `${key}=${env[key]}`]);
  // A tmux server keeps whoever started it: from the web service that is the systemd user manager,
  // without home.sessionVariables. A login shell restores them; exec keeps the process tree flat.
  const shell = opts.shell ?? env.SHELL ?? "bash";
  const tmux = opts.tmux ?? env.AGENT_RELAY_TMUX ?? "tmux";
  // Resolve agent-launch here: the login shell may put another agent-launch first on PATH.
  const launch = opts.launchBin ?? env.AGENT_LAUNCH_BIN ?? which(LAUNCH_BIN, env) ?? LAUNCH_BIN;
  const argv = [
    tmux, "-L", socket, "new-session", "-d",
    "-s", session,
    "-c", input.cwd,
    "-e", `AGENT_RELAY_ID=${id}`,
    // agent-launch mints its own relay ID unless this marker says the ID is already ours.
    "-e", `AGENT_RELAY_PREASSIGN=${id}`,
    ...carried,
    "--", shell, "-lc", 'exec "$@"', "agent-relay-spawn", launch, "--config", cfg.path,
    "--agent", agent, "--auto-account",
    ...(agentArgs.length ? ["--", ...agentArgs] : []),
  ];
  relay?.addPending?.(id, { groups: input.group ? [input.group] : [], ...(input.name ? { name: input.name } : {}) });
  const res = (opts.exec ?? defaultExec)(argv);
  if (res.error || res.status !== 0) {
    dropPending(relay, id, opts, env);
    const why = res.error?.message ?? ((res.stderr ?? "").trim() || `exit ${res.status}`);
    const hint = (res.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? " (set AGENT_RELAY_TMUX or put tmux on PATH)" : "";
    throw new RelayError(`tmux new-session failed: ${why}${hint}`);
  }
  return { id, session, attach: `tmux -L ${socket} attach -t ${session}`, agent, cwd: input.cwd, argv };
}

// GET /api/spawn-options: the agents agent-launch knows and the cwd a spawn dialog starts in.
export function spawnOptions(opts: { configPath?: string; env?: Record<string, string | undefined> } = {}): {
  agents: { id: string; label: string }[];
  cwd: string;
} {
  const env = opts.env ?? process.env;
  const cfg = launchConfig({ ...(opts.configPath ? { configPath: opts.configPath } : {}), env });
  const agents = Object.entries(cfg.agents)
    .map(([id, a]) => ({ id, label: typeof a?.label === "string" && a.label !== "" ? a.label : id }))
    .sort((x, y) => x.label.localeCompare(y.label) || x.id.localeCompare(y.id));
  return { agents, cwd: env.AGENT_RELAY_SPAWN_CWD || process.cwd() };
}
