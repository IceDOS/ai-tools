import type { Relay } from "./core.ts";
import { owedReminder } from "./tools.ts";

export type Nudge = { text: string; ids: string[] };

// One nudge per owed id: an answered id leaves relay.owed, so the returned list stays bounded to it.
export function nudgeDue(relay: Relay, selfId: string, nudged: readonly string[]): Nudge | undefined {
  const owed = relay.owed(selfId).map((r) => r.short);
  const fresh = owed.filter((s) => !nudged.includes(s));
  if (!fresh.length) return undefined;
  const text = owedReminder(relay, selfId);
  return text ? { text, ids: [...owed.filter((s) => nudged.includes(s)), ...fresh] } : undefined;
}
