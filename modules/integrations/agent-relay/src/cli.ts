import { Relay, RelayError, ancestors, describe, type Message, type SessionRecord, type Watcher } from "./core.ts";
import { channelsText, groupsText } from "./tools.ts";

const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");
const os = process.getBuiltinModule("node:os") as typeof import("node:os");
const net = process.getBuiltinModule("node:net") as typeof import("node:net");
const { fileURLToPath } = process.getBuiltinModule("node:url") as typeof import("node:url");
const { spawn, spawnSync } = process.getBuiltinModule("node:child_process") as typeof import("node:child_process");

export class UsageError extends Error {}

export function parentCommandName(ppid = process.ppid): string {
  try {
    const cmd = fs.readFileSync(`/proc/${ppid}/cmdline`, "utf8").split("\0").filter(Boolean)[0];
    if (cmd) {
      const b = path.basename(cmd);
      if (b) return b;
    }
  } catch {}
  return "script";
}

export class RingBuffer {
  readonly limit: number;
  lines: string[] = [];
  private partial = "";

  constructor(limit = 20) {
    this.limit = limit;
  }

  feed(chunk: Buffer | string): void {
    if (this.limit <= 0) return;
    const str = this.partial + chunk.toString();
    const parts = str.split("\n");
    this.partial = parts.pop() ?? "";
    for (const line of parts) {
      this.lines.push(line);
      if (this.lines.length > this.limit) this.lines.shift();
    }
  }

  finish(): string {
    if (this.limit <= 0) return "";
    if (this.partial) {
      this.lines.push(this.partial);
      if (this.lines.length > this.limit) this.lines.shift();
      this.partial = "";
    }
    return this.lines.join("\n");
  }
}

export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m < 60) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

export function resolveTarget(
  relay: Relay,
  toFlag?: string,
  env: Record<string, string | undefined> = process.env,
  pid: number = process.pid,
  ancestorsOf: (pid: number) => number[] = ancestors,
): string {
  const liveAgents = relay.sessions().filter((s) => s.kind !== "script");
  if (toFlag !== undefined) {
    const matched = relay.match(toFlag, liveAgents);
    if (matched.length === 1) return matched[0].id;
    if (matched.length === 0) throw new RelayError(`no session matches "${toFlag}"`);
    throw new RelayError(`"${toFlag}" is ambiguous: ${matched.map(describe).join(", ")}`);
  }
  if (env.AGENT_RELAY_TARGET) {
    const target = env.AGENT_RELAY_TARGET;
    const matched = relay.match(target, liveAgents);
    if (matched.length === 1) return matched[0].id;
    if (matched.length === 0) throw new RelayError(`no session matches "${target}"`);
    throw new RelayError(`"${target}" is ambiguous: ${matched.map(describe).join(", ")}`);
  }
  const fromAncestor = relay.findByPid(ancestorsOf(pid), (s) => s.kind !== "script");
  if (fromAncestor) return fromAncestor.id;
  throw new RelayError("no target session found; specify --to or run from an agent session");
}

// A script speaks for the nearest agent that spawned it, so its sends share that agent's budget.
export function scriptParent(
  relay: Relay,
  pid: number = process.pid,
  ancestorsOf: (pid: number) => number[] = ancestors,
): SessionRecord | undefined {
  return relay.findByPid(ancestorsOf(pid).filter((p) => p !== pid), (s) => s.kind !== "script");
}

export function parseArgs(argv: string[]): {
  cmd: string;
  to?: string;
  name?: string;
  channel?: string;
  group?: string;
  agent?: string;
  cwd?: string;
  prompt?: string;
  timeout?: number;
  tail?: string;
  expectsReply?: boolean;
  dashDash: string[];
  rest: string[];
} {
  const dashDashIdx = argv.indexOf("--");
  const beforeDash = dashDashIdx >= 0 ? argv.slice(0, dashDashIdx) : argv;
  const dashDash = dashDashIdx >= 0 ? argv.slice(dashDashIdx + 1) : [];

  let cmd = "";
  let to: string | undefined;
  let name: string | undefined;
  let channel: string | undefined;
  let group: string | undefined;
  let agent: string | undefined;
  let cwd: string | undefined;
  let prompt: string | undefined;
  let timeout: number | undefined;
  let tail: string | undefined;
  let expectsReply: boolean | undefined;
  const rest: string[] = [];

  for (let i = 0; i < beforeDash.length; i++) {
    const arg = beforeDash[i];
    if (!cmd && !arg.startsWith("-")) {
      cmd = arg;
      continue;
    }
    if (arg === "--to" || arg === "-t") {
      to = beforeDash[++i];
      if (to === undefined) throw new UsageError("--to requires an argument");
    } else if (arg.startsWith("--to=")) {
      to = arg.slice(5);
    } else if (arg === "--name" || arg === "-n") {
      name = beforeDash[++i];
      if (name === undefined) throw new UsageError("--name requires an argument");
    } else if (arg.startsWith("--name=")) {
      name = arg.slice(7);
    } else if (arg === "--channel" || arg === "-c") {
      channel = beforeDash[++i];
      if (channel === undefined) throw new UsageError("--channel requires an argument");
    } else if (arg.startsWith("--channel=")) {
      channel = arg.slice(10);
    } else if (arg === "--group" || arg === "-g") {
      group = beforeDash[++i];
      if (group === undefined) throw new UsageError("--group requires an argument");
    } else if (arg.startsWith("--group=")) {
      group = arg.slice(8);
    } else if (arg === "--agent" || arg === "-a") {
      agent = beforeDash[++i];
      if (agent === undefined) throw new UsageError("--agent requires an argument");
    } else if (arg.startsWith("--agent=")) {
      agent = arg.slice(8);
    } else if (arg === "--cwd" || arg === "-C") {
      cwd = beforeDash[++i];
      if (cwd === undefined) throw new UsageError("--cwd requires an argument");
    } else if (arg.startsWith("--cwd=")) {
      cwd = arg.slice(6);
    } else if (arg === "--prompt" || arg === "-p") {
      prompt = beforeDash[++i];
      if (prompt === undefined) throw new UsageError("--prompt requires an argument");
    } else if (arg.startsWith("--prompt=")) {
      prompt = arg.slice(9);
    } else if (arg === "--timeout") {
      const v = beforeDash[++i];
      if (v === undefined) throw new UsageError("--timeout requires an argument");
      timeout = parseFloat(v);
      if (Number.isNaN(timeout)) throw new UsageError(`invalid --timeout value: ${v}`);
    } else if (arg.startsWith("--timeout=")) {
      timeout = parseFloat(arg.slice(10));
      if (Number.isNaN(timeout)) throw new UsageError(`invalid --timeout value: ${arg.slice(10)}`);
    } else if (arg === "--tail") {
      tail = beforeDash[++i];
      if (tail === undefined) throw new UsageError("--tail requires an argument");
    } else if (arg.startsWith("--tail=")) {
      tail = arg.slice(7);
    } else if (arg === "--expects-reply") {
      expectsReply = true;
    } else if (arg === "--help" || arg === "-h") {
      cmd = "help";
    } else if (arg.startsWith("-") && arg !== "-") {
      throw new UsageError(`unknown option: ${arg}`);
    } else {
      rest.push(arg);
    }
  }

  return { cmd, to, name, channel, group, agent, cwd, prompt, timeout, tail, expectsReply, dashDash, rest };
}

function printUsage(): void {
  const usage = `Usage: icedos ai relay <subcommand> [options]

Subcommands:
  id   [--to <target>]
  send [--to <target>] [--name <name>] [--expects-reply] [TEXT...]
  ask  [--to <target>] [--name <name>] [--timeout <sec>] [TEXT...]
  run  [--to <target>] [--name <name>] [--tail <lines>] -- CMD [ARGS...]
  channel list|create|join|leave [name] [--group <group>]
  group list [group]
  group create [name]        (an explicit group survives being empty)
  group join|leave [group]   (no group on leave = every group)
  group rename <group> <name>
  group add <group> <agent>
  group delete <group>
  spawn --agent <agent> [--group <group>] [--cwd <dir>] [--prompt <text>] [--name <name>]
  web [--port <n>] [--host <name>]   (start the web unit and print its URL; flags start a dev server)
  pause|resume <id>
  kick|ban|unban <id> [--channel <name>]
  delete <id>          (unregister, drop the conversation pin, SIGTERM)

Channels: send to="#name" posts to a channel; send to="all" posts to #all.
`;
  process.stdout.write(usage);
}

function requireArg(v: string | undefined, what: string): string {
  if (!v?.trim()) throw new UsageError(what);
  return v;
}

// Accepts a raw id too: a kicked session has no record left to match against.
function idArg(relay: Relay, raw: string): string {
  const hit = relay.match(raw, relay.sessions());
  if (hit.length === 1) return hit[0].id;
  if (hit.length === 0) return raw.trim().toLowerCase();
  throw new RelayError(`"${raw}" is ambiguous: ${hit.map(describe).join(", ")}`);
}

function groupArg(relay: Relay, selfId: string, target: string): string {
  const gid = relay.groupOf(selfId) ?? relay.groupOf(target);
  if (!gid) throw new RelayError(`${target} is not in a group`);
  return gid;
}

// The web UI answers on its own port; a second start would only fight for it.
function portOpen(host: string, port: number): Promise<boolean> {
  const probe = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;
  return new Promise((resolve) => {
    const sock = net.connect({ host: probe, port });
    const done = (open: boolean) => {
      sock.destroy();
      resolve(open);
    };
    sock.setTimeout(500);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

// Starts the web unit and prints the URL. The unit is what the module ships: starting web-server.ts
// behind its back leaves the UI outside the unit's restart and idle-exit rules.
export type WebDeps = {
  parseOptions?: (argv: string[], env: typeof process.env) => { host: string; port: number };
  systemctl?: (args: string[], env: typeof process.env) => { ok: boolean; missing: boolean; error?: string };
  portOpen?: (host: string, port: number) => Promise<boolean>;
  spawnServer?: (argv: string[], env: typeof process.env) => void;
  sleep?: (ms: number) => Promise<void>;
  waitMs?: number;
};

function systemctlUser(args: string[], env: typeof process.env) {
  const r = spawnSync("systemctl", ["--user", ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const text = `${r.stderr ?? ""}${r.stdout ?? ""}`;
  // A missing unit, no systemd (container, dev shell) or a dead user bus all mean: start it directly.
  const missing = !!r.error || r.status === 5 || /not.?found|no such file|failed to connect to bus|not been booted/i.test(text);
  return { ok: r.status === 0, missing: missing && r.status !== 0, error: text.trim().split("\n")[0] };
}

export async function runWeb(argv: string[], env = process.env, deps: WebDeps = {}): Promise<number> {
  const opts = deps.parseOptions ? deps.parseOptions(argv, env) : (await import("./web-server.ts")).parseOptions(argv, env);
  const url = `http://${opts.host}:${opts.port}`;
  const probe = deps.portOpen ?? portOpen;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const startServer = deps.spawnServer ?? ((a: string[], e: typeof process.env) => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const child = spawn(process.execPath, [path.join(here, "web-server.ts"), ...a], {
      detached: true,
      stdio: "ignore",
      env: e,
    });
    child.on("error", () => {});
    child.unref();
  });
  if (await probe(opts.host, opts.port)) {
    process.stdout.write(`${url} (already running)\n`);
    return 0;
  }
  // Any flag is a dev request for a server of our own: the unit reads its config, not argv.
  if (argv.some((a) => a.startsWith("-"))) {
    startServer(argv, env);
    process.stdout.write(`${url} (started directly: ${argv.join(" ")})\n`);
    return 0;
  }
  const unit = (deps.systemctl ?? systemctlUser)(["start", "agent-relay-web.service"], env);
  if (unit.ok) {
    const deadline = Date.now() + (deps.waitMs ?? 8000);
    do {
      if (await probe(opts.host, opts.port)) {
        process.stdout.write(`${url}\n`);
        return 0;
      }
      await sleep(100);
    } while (Date.now() < deadline);
    process.stderr.write(`agent-relay-web.service started, but ${url} stayed closed\n`);
    return 1;
  }
  if (unit.missing) {
    startServer(argv, env);
    process.stdout.write(`${url} (agent-relay-web.service is not installed; started it directly)\n`);
    return 0;
  }
  process.stderr.write(`agent-relay-web.service failed to start: ${unit.error ?? "unknown error"}\n`);
  return 1;
}

export async function runCli(argv: string[], env = process.env, relay = new Relay()): Promise<number> {
  // `web` owns its own flags (--port, --host, --allow-host), so it never goes through parseArgs.
  if (argv[0] === "web") return runWeb(argv.slice(1), env);
  const parsed = parseArgs(argv);
  switch (parsed.cmd) {
    case "help":
      printUsage();
      return 0;

    case "id": {
      const targetId = resolveTarget(relay, parsed.to, env);
      process.stdout.write(`${targetId}\n`);
      return 0;
    }

    case "send": {
      const targetId = resolveTarget(relay, parsed.to, env);
      const name = parsed.name ?? parentCommandName();
      const text = parsed.rest.length === 0 || (parsed.rest.length === 1 && parsed.rest[0] === "-")
        ? fs.readFileSync(0, "utf8")
        : parsed.rest.join(" ");
      relay.sendScript(targetId, text, { name, onBehalfOf: scriptParent(relay)?.id, expectsReply: parsed.expectsReply });
      process.stdout.write(`${targetId}\n`);
      return 0;
    }

    case "ask": {
      const targetId = resolveTarget(relay, parsed.to, env);
      const name = parsed.name ?? parentCommandName();
      const text = parsed.rest.length === 0 || (parsed.rest.length === 1 && parsed.rest[0] === "-")
        ? fs.readFileSync(0, "utf8")
        : parsed.rest.join(" ");

      const behalf = scriptParent(relay)?.id;
      const scriptRec = relay.register({
        kind: "script",
        pid: process.pid,
        cwd: process.cwd(),
        name,
        agent: { awaiting: targetId },
      });

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        relay.unregister(scriptRec.id);
      };

      process.once("exit", cleanup);
      process.once("SIGINT", () => {
        cleanup();
        process.exit(130);
      });
      process.once("SIGTERM", () => {
        cleanup();
        process.exit(143);
      });

      relay.sendScript(targetId, text, { fromId: scriptRec.id, name, reply: true, onBehalfOf: behalf, expectsReply: true });

      return await new Promise<number>((resolve) => {
        let timer: NodeJS.Timeout | undefined;
        let pollTimer: NodeJS.Timeout | undefined;
        let watcher: Watcher | undefined;

        const cleanupAll = () => {
          if (pollTimer) clearInterval(pollTimer);
          if (timer) clearTimeout(timer);
          watcher?.close();
          cleanup();
        };

        if (parsed.timeout !== undefined && parsed.timeout > 0) {
          timer = setTimeout(() => {
            cleanupAll();
            resolve(124);
          }, parsed.timeout * 1000);
          timer.unref?.();
        }

        const pollMs = env.AGENT_RELAY_POLL_MS ? parseInt(env.AGENT_RELAY_POLL_MS, 10) : 3000;
        pollTimer = setInterval(() => {
          if (!relay.get(targetId)) {
            cleanupAll();
            process.stderr.write(`agent ${targetId} exited\n`);
            resolve(1);
          }
        }, pollMs);
        pollTimer.unref?.();

        watcher = relay.watch(scriptRec.id, (m: Message) => {
          process.stdout.write(m.text.endsWith("\n") ? m.text : `${m.text}\n`);
          cleanupAll();
          resolve(0);
          return true;
        });
        void watcher.drain();
      });
    }

    case "run": {
      if (parsed.dashDash.length === 0) {
        throw new UsageError("run requires a command after --");
      }
      const targetId = resolveTarget(relay, parsed.to, env);
      const cmdName = parsed.dashDash[0];
      const cmdStr = parsed.dashDash.join(" ");
      const name = parsed.name ?? path.basename(cmdName);
      const tailLimit = parsed.tail !== undefined ? parseInt(parsed.tail, 10) : 20;
      if (Number.isNaN(tailLimit)) throw new UsageError(`invalid --tail value: ${parsed.tail}`);

      const behalf = scriptParent(relay)?.id;
      const ring = new RingBuffer(tailLimit);
      const startTime = Date.now();

      return await new Promise<number>((resolve) => {
        const child = spawn(parsed.dashDash[0], parsed.dashDash.slice(1), {
          stdio: ["inherit", "pipe", "pipe"],
        });

        const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
        const sigHandlers = new Map<NodeJS.Signals, () => void>();
        let forwardedSig: NodeJS.Signals | undefined;
        for (const sig of signals) {
          const handler = () => {
            forwardedSig = sig;
            try {
              child.kill(sig);
            } catch {}
          };
          sigHandlers.set(sig, handler);
          process.on(sig, handler);
        }

        child.stdout?.on("data", (chunk: Buffer) => {
          process.stdout.write(chunk);
          ring.feed(chunk);
        });

        child.stderr?.on("data", (chunk: Buffer) => {
          process.stderr.write(chunk);
          ring.feed(chunk);
        });

        let finished = false;
        const finish = (exitCode: number, statusText: string) => {
          if (finished) return;
          finished = true;
          for (const [sig, handler] of sigHandlers) {
            process.removeListener(sig, handler);
          }
          const duration = formatDuration(Date.now() - startTime);
          const tail = ring.finish();
          const body = tail ? `${cmdStr} exited ${statusText} after ${duration}\n${tail}` : `${cmdStr} exited ${statusText} after ${duration}`;
          try {
            relay.sendScript(targetId, body, { name, onBehalfOf: behalf });
          } catch (e) {
            process.stderr.write(`agent-relay: ${(e as Error).message}\n`);
          }
          resolve(exitCode);
        };

        child.on("error", (err: Error) => {
          process.stderr.write(`${err.message}\n`);
          finish(127, "127");
        });

        child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
          const effectiveSig = signal ?? forwardedSig;
          if (effectiveSig) {
            const sigNum = os.constants.signals[effectiveSig] ?? 15;
            finish(128 + sigNum, effectiveSig);
          } else if (code !== null) {
            finish(code, String(code));
          } else {
            finish(0, "0");
          }
        });
      });
    }

    case "channel": {
      const action = (parsed.rest[0] ?? "list").toLowerCase();
      const selfId = resolveTarget(relay, parsed.to, env);
      const name = parsed.rest[1];
      const group = parsed.group;
      if (action === "list") {
        process.stdout.write(`${channelsText(relay, selfId, group)}\n`);
        return 0;
      }
      if (!name) throw new UsageError(`channel ${action} requires a channel name`);
      if (action === "create") {
        process.stdout.write(`created #${relay.createChannel(selfId, name, { group }).name}\n`);
      } else if (action === "join") process.stdout.write(`joined #${relay.joinChannel(selfId, name, group).name}\n`);
      else if (action === "leave") process.stdout.write(`left #${relay.leaveChannel(selfId, name, group).name}\n`);
      else throw new UsageError(`unknown channel action: ${action}`);
      return 0;
    }

    case "group": {
      const action = (parsed.rest[0] ?? "list").toLowerCase();
      const ref = parsed.rest[1];
      if (action === "delete") {
        relay.deleteGroup(requireArg(ref, "group delete requires a group"));
        process.stdout.write(`deleted ${ref}\n`);
        return 0;
      }
      const selfId = resolveTarget(relay, parsed.to, env);
      if (action === "list") {
        process.stdout.write(`${groupsText(relay, selfId, ref)}\n`);
      } else if (action === "create") {
        const g = relay.createGroup(selfId, ref);
        process.stdout.write(`created ${g.id}${g.name ? ` "${g.name}"` : ""}\n`);
      } else if (action === "join") {
        process.stdout.write(`joined ${relay.joinGroup(selfId, requireArg(ref, "group join requires a group")).id}\n`);
      } else if (action === "leave") {
        relay.leaveGroup(selfId, ref);
        process.stdout.write(`left ${ref ?? "every group"}\n`);
      } else if (action === "rename") {
        const g = relay.renameGroup(requireArg(ref, "group rename requires a group"), requireArg(parsed.rest[2], "group rename requires a name"));
        process.stdout.write(`renamed ${g.id} "${g.name}"\n`);
      } else if (action === "add") {
        const agent = idArg(relay, requireArg(parsed.rest[2], "group add requires an agent"));
        process.stdout.write(`added ${agent} to ${relay.addToGroup(requireArg(ref, "group add requires a group"), agent).id}\n`);
      } else {
        throw new UsageError(`unknown group action: ${action}`);
      }
      return 0;
    }

    case "spawn": {
      const { spawn: spawnAgent } = await import("./spawn.ts");
      const group = parsed.group ? relay.resolveGroup(parsed.group) : undefined;
      const res = spawnAgent(relay, {
        ...(group ? { group } : {}),
        agent: requireArg(parsed.agent, "spawn requires --agent"),
        cwd: parsed.cwd ?? process.cwd(),
        ...(parsed.prompt ? { prompt: parsed.prompt } : {}),
        ...(parsed.name ? { name: parsed.name } : {}),
      });
      process.stdout.write(`${res.id} ${res.session}\nattach: ${res.attach}\n`);
      return 0;
    }

    case "pause":
    case "resume": {
      const target = idArg(relay, requireArg(parsed.rest[0], "requires an id"));
      if (parsed.cmd === "pause") relay.pause(target);
      else relay.resume(target);
      process.stdout.write(`${target} ${parsed.cmd === "pause" ? "paused" : "resumed"}\n`);
      return 0;
    }

    case "kick":
    case "ban":
    case "unban": {
      const target = idArg(relay, requireArg(parsed.rest[0], `requires an id`));
      const selfId = resolveTarget(relay, parsed.to, env);
      const gid = parsed.group ? relay.resolveGroup(parsed.group) : groupArg(relay, selfId, target);
      if (parsed.cmd === "unban") relay.unban(gid, target, parsed.channel);
      else if (parsed.cmd === "ban") relay.ban(gid, target, parsed.channel);
      else relay.kick(gid, target, parsed.channel);
      process.stdout.write(`${target} ${parsed.cmd}${parsed.channel ? ` #${parsed.channel}` : ""} in ${gid}\n`);
      return 0;
    }

    case "delete": {
      const target = idArg(relay, requireArg(parsed.rest[0], "requires an id"));
      const res = relay.deleteAgent(target, { kill: true });
      process.stdout.write(`${target} deleted${res.reason ? ` (${res.reason})` : ""}\n`);
      return 0;
    }

    default:
      if (!parsed.cmd) {
        printUsage();
        return 2;
      }
      throw new UsageError(`unknown command: ${parsed.cmd}`);
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      if (err instanceof UsageError) {
        process.stderr.write(`agent-relay: ${err.message}\n`);
        process.exit(2);
      }
      if (err instanceof RelayError) {
        process.stderr.write(`${err.message}\n`);
        process.exit(1);
      }
      process.stderr.write(`agent-relay: ${err.message}\n`);
      process.exit(1);
    });
}
