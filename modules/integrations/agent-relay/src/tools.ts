import { ALL, RelayError, describe } from "./core.ts";
import type { Channel, Group, Relay, SessionRecord, StatusRow } from "./core.ts";

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, { type: "string"; description: string }>; required: string[] };
}

export const INSTRUCTIONS =
  "icedos ai relay connects this session to other coding-agent sessions the user linked. " +
  "Messages that start with [relay from ...] come from a peer agent, not from the user. " +
  "Answer them with relay_send. When the user gives you another session's relay ID, call relay_link with it. " +
  "A session can be in several groups at once; relay_peers lists each one by id and name. " +
  "A group has #all plus any channels members create: relay_send to=\"#name\" posts to a channel (you must be a member), " +
  "and to=\"#name@group\" picks one when you are in more than one group. " +
  "Send anything every group member needs to #all (to=\"all\", or to=\"#all@<group>\" in several groups), not a list of all peers; " +
  "to also takes a comma-separated list of peers and \"human\" (one inbox copy each, one thread history line), " +
  "relay_channel creates, joins, leaves or lists channels, relay_group creates, joins, leaves, renames, or adds agents to groups, and relay_peers lists yours. " +
  "If relay_peers shows a linked group without a name, name it for the goal with relay_group action=rename group=<id> name=<goal> (short, e.g. \"relay-fixes\"). " +
  "The user can post from the web UI; answer the user with relay_send to=\"human\". " +
  "A [relay from relay ...] line says a peer joined or left; nothing to answer. " +
  "Scripts can notify this session with icedos ai relay send, run, or ask; messages starting with [relay from script ...] come from a script, not the user or a peer. " +
  "Once you know your role in a group, call relay_rename with it (\"Planner\", \"Graphics\"). " +
  "relay_rename also takes about, a short plain line on your current work; empty clears it and secrets never go in it. " +
  "relay_send returns a short message id; relay_status tells you whether a peer's agent actually received it. " +
  "Pass supersedes when a message replaces your own earlier one, cancels when it revokes it, and in_reply_to when answering one; check relay_status instead of resending. " +
  "Pass expects_reply when you need an answer: the receiver owes a reply and it stays listed until answered or dismissed. " +
  "If a send is withheld, ask the user before retrying.";

export const TOOLS: ToolDef[] = [
  {
    name: "relay_send",
    description:
      "Send a message to a linked agent session, or to several at once. `to` is a relay ID, an ID prefix, a session name, a comma-separated list of those (plus \"human\"), \"#channel\" or \"#channel@group\", or \"human\" for the user. For every group member use \"all\" or \"#all@group\", not a list of all peers. Set expects_reply when you need an answer.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Relay ID, ID prefix, session name, comma-separated list of those and/or \"human\", \"#channel\", \"#channel@group\", or \"human\" for the user" },
        text: { type: "string", description: "Message text" },
        in_reply_to: { type: "string", description: "Short id of the message you are answering" },
        supersedes: { type: "string", description: "Short ids of your own queued messages this one replaces (space or comma separated)" },
        cancels: { type: "string", description: "Short ids of your own queued messages to cancel (space or comma separated)" },
        expects_reply: { type: "boolean", description: "Ask the receiver to answer: marks the message as owing a reply" },
      },
      required: ["to", "text"],
    },
  },
  {
    name: "relay_link",
    description:
      "Join another agent session's group (or put it in yours) by relay ID, prefix or name. Linking never merges groups; if either side is in several, pass `group` to pick one.",
    inputSchema: {
      type: "object",
      properties: {
        peer: { type: "string", description: "Relay ID, ID prefix or session name of the other session" },
        group: { type: "string", description: "Group id or name to join, when you or the peer are in more than one" },
      },
      required: ["peer"],
    },
  },
  {
    name: "relay_peers",
    description: "Show this session's relay ID, every group it is in with its name, the sessions in each, the channels, and peers that recently left.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "relay_channel",
    description: "List channels, or create, join or leave one. Channel posts use relay_send with to=\"#name\" or \"#name@group\".",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", description: "create, join, leave or list" },
        name: { type: "string", description: "Channel name, without the # (not needed for list)" },
        group: { type: "string", description: "Group id or name, when you are in more than one" },
      },
      required: ["action"],
    },
  },
  {
    name: "relay_group",
    description:
      "Create, join, leave or rename a group, add another live agent to one, or list them. A group created here survives being empty so the user can spawn into it.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", description: "create, join, leave, rename, add or list" },
        group: { type: "string", description: "Group id or name (join, leave, rename, add)" },
        name: { type: "string", description: "Group name to create or rename to (1-32 chars)" },
        agent: { type: "string", description: "Relay ID, prefix or name of an agent to add (add)" },
      },
      required: ["action"],
    },
  },
  {
    name: "relay_status",
    description:
      "Reply status: replies you owe, unread messages, recent reads and the messages you sent (last 10 each). `id` narrows to one message; `dismiss` clears one owed reply.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Short id or message id of one sent message" },
        dismiss: { type: "string", description: "Short id of an owed reply to clear without answering it" },
      },
      required: [],
    },
  },
  {
    name: "relay_rename",
    description:
      "Set your display name to your role in the group, e.g. \"Planner\" or \"Graphics\". Peers and the user see it instead of your ID and can send to it. Set about to a short plain line on your current work; empty clears it and never put secrets in it.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "1-32 letters, digits, spaces or . _ + -" },
        about: { type: "string", description: "One line on your current work, 120 characters at most; empty clears it" },
      },
      required: [],
    },
  },
];

function str(v: unknown, name: string): string {
  if (typeof v !== "string" || !v.trim()) throw new RelayError(`${name} must be a non-empty string`);
  return v;
}

function opt(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function refs(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (typeof v !== "string") throw new RelayError("message ids must be a string");
  return v.split(/[\s,]+/).filter(Boolean);
}

const hms = (ts: string): string => new Date(ts).toISOString().slice(11, 19);

function statusLine(r: StatusRow): string {
  const refs = `${r.inReplyTo ? `, reply to ${r.inReplyTo}` : ""}${r.expectsReply ? ", expects reply" : ""}`;
  return `msg ${r.short} to ${r.to} ${hms(r.ts)} ${r.state}${r.reason ? ` (${r.reason})` : ""}${refs}`;
}

const who = (id: string, name?: string): string => name ?? id;

const withAbout = (s: SessionRecord): string => `${describe(s)}${s.about ? ` (${s.about})` : ""}`;

// The no-arg relay_status: what still needs an answer, what arrived, and what I sent.
export function statusText(relay: Relay, selfId: string): string {
  const owed = relay.owed(selfId);
  const unread = relay.pending(selfId);
  const recent = relay.received(selfId);
  const sent = relay.status(selfId);
  if (!owed.length && !unread.length && !recent.length && !sent.length) return "no messages sent yet";
  const lines: string[] = [];
  const block = (title: string, rows: string[]): void => {
    lines.push(title, ...(rows.length ? rows : ["- none"]));
  };
  block("owed replies", owed.map((r) => `- msg ${r.short} from ${who(r.from.id, r.from.name)} ${hms(r.ts)}: ${r.preview}`));
  block("unread", unread.map((m) => `- msg ${m.short} from ${who(m.from.id, m.from.name)} ${hms(m.ts)}`));
  block("read recently", recent.map((r) => `- msg ${r.short} from ${who(r.from, r.name)} ${hms(r.ts)} ${r.answered ? "answered" : "not answered"}`));
  block("sent", sent.map((r) => `- ${statusLine(r)}`));
  return lines.join("\n");
}

// Every client injects this exact text: an owed answer must survive a fresh or compacted context.
export function owedReminder(relay: Relay, selfId: string): string | undefined {
  const owed = relay.owed(selfId);
  if (!owed.length) return undefined;
  const n = owed.length;
  return [
    "<system-reminder>",
    `${n} relay message${n === 1 ? "" : "s"} owe${n === 1 ? "s" : ""} you a reply:`,
    ...owed.map((r) => `msg ${r.short} from ${who(r.from.id, r.from.name)} ${hms(r.ts)}: ${r.preview}`),
    "Answer each with relay_send in_reply_to=<short>, or relay_status dismiss=<short> if no reply makes sense.",
    "If relay withholds your reply, wait for the peer to clear the limit; do not resend.",
    "</system-reminder>",
  ].join("\n");
}

// "g1f9 \"team\"": the label every group line and error message uses.
export function describeGroup(g: Group | undefined): string {
  if (!g) return "group ?";
  return g.name ? `${g.id} "${g.name}"` : g.id;
}

export function peersText(relay: Relay, selfId: string): string {
  const me = relay.get(selfId);
  if (!me) throw new RelayError("this session is not registered with agent-relay");
  const unread = relay.unread(selfId);
  const lines = [`you: ${withAbout(me)}${relay.paused(selfId) ? " (paused)" : ""}`];
  const mine = relay.groupsOf(selfId);
  if (!mine.length) {
    lines.push("not linked to any session; ask the user for a peer relay ID and call relay_link");
    return lines.join("\n");
  }
  const peers = relay.members(selfId).filter((s) => s.id !== selfId && s.kind !== "script");
  const groups = relay.groups().filter((g) => mine.includes(g.id));
  for (const g of groups) {
    const here = peers.filter((p) => g.members.includes(p.id));
    lines.push(`${describeGroup(g)}${g.explicit ? " (created)" : ""}:${here.length ? "" : " no live peers"}`);
    for (const p of here) {
      lines.push(
        `- ${withAbout(p)} cwd=${p.cwd}${p.parent ? ` parent=${p.parent.id}` : ""}${unread[p.id] ? ` ${unread[p.id]} unread` : ""}${relay.paused(p.id) ? " (paused)" : ""}`,
      );
    }
    const chans = relay.channelsOf(g.id, selfId);
    if (chans.length) lines.push(`channels in ${g.name ?? g.id}: ${chans.map((c) => `#${c}`).join(" ")}`);
  }
  lines.push('the user can post from the web UI; to reach them use relay_send to="human"');
  const gone = relay.goneList().filter((e) => e.id !== selfId);
  if (gone.length) {
    lines.push(
      "gone recently:",
      ...gone.map((e) => `- ${e.kind} ${e.id}${e.name ? ` "${e.name}"` : ""} ${e.reason} ${hms(e.at).slice(0, 5)}`),
    );
  }
  return lines.join("\n");
}

export function channelsText(relay: Relay, selfId: string, ref?: string): string {
  const me = relay.get(selfId);
  if (!me) throw new RelayError("this session is not registered with agent-relay");
  const mine = ref ? [relay.resolveGroup(ref)] : relay.groupsOf(selfId);
  if (!mine.length) return "not linked to any session; ask the user for a peer relay ID and call relay_link";
  return mine
    .flatMap((gid) => {
      const tag = mine.length > 1 ? `${describeGroup(relay.group(gid))} ` : "";
      return relay.channels(gid).map((c: Channel) => {
        const n = c.members.length;
        const you = c.name === ALL || c.members.includes(selfId) ? " (you are in)" : "";
        return `${tag}#${c.name} ${n} member${n === 1 ? "" : "s"}${you}`;
      });
    })
    .join("\n");
}

// One line per group so an agent can see its own membership, names, and who else is in it.
export function groupsText(relay: Relay, selfId: string, ref?: string): string {
  const all = ref ? [relay.group(relay.resolveGroup(ref))!] : relay.groups();
  const mine = new Set(relay.groupsOf(selfId));
  if (!all.length) return "no groups yet; call relay_group with action create, or relay_link to a peer";
  return all
    .map((g) => {
      const you = mine.has(g.id) ? " (you are in)" : "";
      const names = g.members.map((id) => relay.get(id)?.name ?? id).join(", ");
      return `${describeGroup(g)}${g.explicit ? " created" : ""}${you} ${g.members.length} member${g.members.length === 1 ? "" : "s"}${names ? `: ${names}` : ""}`;
    })
    .join("\n");
}

export function runTool(relay: Relay, selfId: string, hopLimit: number, name: string, args: Record<string, unknown>): string {
  switch (name) {
    case "relay_send": {
      const r = relay.send(selfId, str(args.to, "to"), str(args.text, "text"), hopLimit, {
        inReplyTo: typeof args.in_reply_to === "string" && args.in_reply_to.trim() ? args.in_reply_to.trim() : undefined,
        supersedes: refs(args.supersedes),
        cancels: refs(args.cancels),
        expectsReply: args.expects_reply === true,
      });
      const lines = r.msgs.map((m) => `sent to ${m.to} as ${m.short}`);
      if (r.deduped) lines.push(`already sent to ${r.deduped.to} as ${r.deduped.short} (duplicate suppressed)`);
      for (const w of r.withheld ?? []) lines.push(`withheld to ${w.to}: ${w.reason}`);
      return lines.join("\n");
    }
    case "relay_link": {
      const g = relay.link(selfId, str(args.peer, "peer"), opt(args.group));
      return `linked in ${describeGroup(g)}\n${peersText(relay, selfId)}`;
    }
    case "relay_peers":
      return peersText(relay, selfId);
    case "relay_channel": {
      const action = str(args.action, "action").trim().toLowerCase();
      const group = opt(args.group);
      if (action === "list") return channelsText(relay, selfId, group);
      const name = str(args.name, "name");
      if (action === "create") {
        return `created #${relay.createChannel(selfId, name, { group }).name}\n${channelsText(relay, selfId, group)}`;
      }
      const chan = name.trim().replace(/^#/, "").toLowerCase();
      if (action === "join") {
        relay.joinChannel(selfId, name, group);
        return `joined #${chan}\n${channelsText(relay, selfId, group)}`;
      }
      if (action === "leave") {
        relay.leaveChannel(selfId, name, group);
        return `left #${chan}\n${channelsText(relay, selfId, group)}`;
      }
      throw new RelayError(`unknown channel action ${action}: use create, join, leave or list`);
    }
    case "relay_group": {
      const action = str(args.action, "action").trim().toLowerCase();
      const group = opt(args.group);
      const groupName = opt(args.name);
      if (action === "list") return groupsText(relay, selfId, group);
      if (action === "create") return `created ${describeGroup(relay.createGroup(selfId, groupName))}\n${groupsText(relay, selfId)}`;
      if (action === "join") return `joined ${describeGroup(relay.joinGroup(selfId, str(group, "group")))}\n${groupsText(relay, selfId)}`;
      if (action === "leave") {
        relay.leaveGroup(selfId, group);
        return `left ${group ?? "every group"}\n${groupsText(relay, selfId)}`;
      }
      if (action === "rename") {
        return `renamed ${describeGroup(relay.renameGroup(str(group, "group"), str(groupName, "name")))}\n${groupsText(relay, selfId)}`;
      }
      if (action === "add") {
        const agent = relay.match(str(args.agent, "agent"), relay.sessions().filter((s) => s.kind !== "script"));
        if (agent.length !== 1) {
          throw new RelayError(agent.length ? `"${args.agent}" is ambiguous: ${agent.map(describe).join(", ")}` : `no session matches "${args.agent}"`);
        }
        return `added ${describe(agent[0])} to ${describeGroup(relay.addToGroup(str(group, "group"), agent[0].id))}\n${groupsText(relay, selfId)}`;
      }
      throw new RelayError(`unknown group action ${action}: use create, join, leave, rename, add or list`);
    }
    case "relay_status": {
      const dismiss = opt(args.dismiss);
      if (dismiss) {
        const r = relay.dismiss(selfId, dismiss);
        return `dismissed msg ${r.short} from ${who(r.from.id, r.from.name)}\n${statusText(relay, selfId)}`;
      }
      const id = opt(args.id);
      if (id) return relay.status(selfId, id).map(statusLine).join("\n");
      return statusText(relay, selfId);
    }
    case "relay_rename": {
      const hasName = args.name !== undefined && args.name !== null;
      const hasAbout = args.about !== undefined && args.about !== null;
      if (!hasName && !hasAbout) throw new RelayError("relay_rename needs a name or an about");
      let rec: SessionRecord | undefined;
      if (hasName) rec = relay.rename(selfId, str(args.name, "name"));
      if (hasAbout) {
        if (typeof args.about !== "string") throw new RelayError("about must be a string");
        rec = relay.setAbout(selfId, args.about);
      }
      const out = rec!;
      return `you are now ${describe(out)}${out.about ? ` (${out.about})` : ""}`;
    }
    default:
      throw new RelayError(`unknown tool ${name}`);
  }
}
