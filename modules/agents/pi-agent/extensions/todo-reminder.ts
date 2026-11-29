import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Task = { id: number; subject: string; status: string; activeForm?: string };
type Entry = { type?: string; customType?: string; data?: unknown; message?: { role?: string; toolName?: string; details?: unknown } };

const OPEN = new Set(["pending", "in_progress"]);

function tasksOf(value: unknown): Task[] | undefined {
  const tasks = (value as { tasks?: unknown } | undefined)?.tasks;
  if (!Array.isArray(tasks)) return undefined;
  return tasks.every((t) => t && typeof t.id === "number" && typeof t.subject === "string" && typeof t.status === "string")
    ? (tasks as Task[])
    : undefined;
}

// Same last-write-wins replay as rpiv-todo: state entries win over todo tool results once any exist.
function latestTasks(branch: Iterable<unknown>): Task[] {
  let fromEntries: Task[] | undefined;
  let fromResults: Task[] | undefined;
  for (const raw of branch) {
    const e = raw as Entry;
    if (e.type === "custom" && e.customType === "rpiv-todo-state") fromEntries = tasksOf(e.data) ?? fromEntries;
    else if (e.type === "message" && e.message?.role === "toolResult" && e.message.toolName === "todo")
      fromResults = tasksOf(e.message.details) ?? fromResults;
  }
  return fromEntries ?? fromResults ?? [];
}

function reminder(tasks: Task[]): string | undefined {
  const open = tasks.filter((t) => OPEN.has(t.status));
  if (open.length === 0) return undefined;
  const rows = open.map((t) => `#${t.id} [${t.status}] ${t.status === "in_progress" && t.activeForm ? t.activeForm : t.subject}`);
  return [
    "<system-reminder>",
    "Your todo list still has open tasks. Keep it current with the todo tool: mark the task you work on in_progress, mark finished ones completed right away, and delete ones that no longer apply.",
    ...rows,
    "</system-reminder>",
  ].join("\n");
}

// Appends the reminder to the request's last turn without breaking role alternation.
function inject(payload: unknown, text: string): Record<string, unknown> | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const record = payload as Record<string, unknown>;
  if (Array.isArray(record.messages)) {
    const messages = [...record.messages] as Array<Record<string, unknown>>;
    const last = messages.at(-1);
    // Anthropic tool results arrive as a user turn, which must not be followed by another one.
    if (last?.role === "user" && Array.isArray(last.content)) {
      messages[messages.length - 1] = { ...last, content: [...last.content, { type: "text", text }] };
    } else {
      messages.push({ role: "user", content: text });
    }
    return { ...record, messages };
  }
  if (Array.isArray(record.input)) {
    return { ...record, input: [...record.input, { role: "user", content: [{ type: "input_text", text }] }] };
  }
  return undefined;
}

export const lib = { latestTasks, reminder, inject };

// rpiv-todo never shows the list to the model again, so it is lost once pi-clm or compaction drops
// the old todo results. Added at the provider request, after pi-clm, so its prefix digest never sees it.
export default function todoReminder(pi: ExtensionAPI): void {
  pi.on("before_provider_request", (event, ctx) => {
    const text = reminder(latestTasks(ctx.sessionManager.getBranch()));
    return text ? inject(event.payload, text) : undefined;
  });
}
