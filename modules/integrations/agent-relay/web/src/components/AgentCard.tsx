import { useContext, useEffect, useState } from "react";
import { Avatar, Button, Chip, Kbd, Separator, Skeleton, Spinner, Text, TextArea, TextField } from "@heroui/react";
import { api, ApiError, type AgentCard as AgentCardData, type AgentStatus, type Member } from "../api";
import { CardContext, clock } from "../lib";
import AgentActions from "./AgentActions";
import { CopyField } from "./dialogs";
import { colorOf, Dot, type DotTone, type PinColor } from "./Pin";

const STATUS: Record<AgentStatus, { label: string; tone: DotTone }> = {
  gone: { label: "gone", tone: "gone" },
  paused: { label: "paused", tone: "paused" },
  working: { label: "working", tone: "working" },
  idle: { label: "idle", tone: "idle" },
  unknown: { label: "unknown", tone: "unknown" },
};

const KIND_COLOR: Record<string, PinColor> = {
  pi: "accent",
  claude: "warning",
  agy: "danger",
  opencode: "success",
};

const FILL: Record<PinColor, string> = {
  accent: "bg-accent text-accent-foreground",
  success: "bg-success text-success-foreground",
  warning: "bg-warning text-warning-foreground",
  danger: "bg-danger text-danger-foreground",
  default: "bg-foreground text-background",
};

function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

// resetsAt and exhaustsAt are epoch ms; past today include the short weekday and date.
function when(ts: number): string {
  const d = new Date(ts);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  const now = new Date();
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return time;
  }
  return `${d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })} ${time}`;
}

function goneCard(id: string, prev: AgentCardData | null): AgentCardData {
  return {
    id,
    kind: prev?.kind ?? "unknown",
    name: prev?.name ?? null,
    about: null,
    status: "gone",
    started: null,
    cwd: null,
    branch: null,
    groups: [],
    parent: null,
    tool: null,
    waiting: { unread: 0, owed: 0 },
    model: null,
    effort: null,
    contextPct: null,
    limits: null,
    attach: null,
    gone: null,
  };
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <Text size="xs" variant="muted" className="block">
        {title}
      </Text>
      {children}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2">
      <Text size="xs" variant="muted" className="w-20 shrink-0 whitespace-nowrap">
        {label}
      </Text>
      {children}
    </div>
  );
}

function CardComposer({ agentId, disabledReason }: { agentId: string; disabledReason: string | null }) {
  const ctx = useContext(CardContext);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [withheld, setWithheld] = useState<{ to: string; reason: string }[]>([]);
  if (!ctx) return null;

  const submit = async () => {
    if (disabledReason || sending || !text.trim()) return;
    setSending(true);
    setError(null);
    setWithheld([]);
    const res = await ctx.sendCard(agentId, text.trim());
    setSending(false);
    if (!res.ok) {
      setError(res.error ?? "Could not send");
      return;
    }
    setText("");
    setWithheld(res.withheld ?? []);
  };

  return (
    <div className="shrink-0 space-y-1.5 p-3">
      <div className="flex items-end gap-2">
        <TextField
          value={text}
          onChange={setText}
          isDisabled={!!disabledReason}
          className="w-full"
          aria-label={`Message ${agentId}`}
        >
          <TextArea
            rows={2}
            className="w-full resize-none"
            placeholder="Message this agent…"
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submit();
              }
            }}
          />
        </TextField>
        <Button
          variant="primary"
          onPress={() => void submit()}
          isDisabled={!!disabledReason || sending || !text.trim()}
        >
          {sending ? <Spinner size="sm" aria-label="Sending" /> : "Send"}
        </Button>
      </div>
      {disabledReason && (
        <Text size="xs" variant="muted" className="block">
          {disabledReason}
        </Text>
      )}
      {error && (
        <Text size="xs" variant="danger" className="block" role="alert">
          {error}
        </Text>
      )}
      {withheld.map((w) => (
        <Text key={w.to} size="xs" className="block text-warning">
          withheld for {w.to}: {w.reason}
        </Text>
      ))}
      {!disabledReason && (
        <div className="flex min-w-0 items-center gap-1.5">
          <Kbd>Enter</Kbd>
          <Text size="xs" variant="muted">
            sends ·
          </Text>
          <Kbd>Shift</Kbd>
          <Kbd>Enter</Kbd>
          <Text size="xs" variant="muted">
            new line
          </Text>
        </div>
      )}
    </div>
  );
}

// Fetches the card on open and every 2 s while mounted; timers tick locally each second.
export default function AgentCard({ id }: { id: string }) {
  const ctx = useContext(CardContext);
  const [viewId, setViewId] = useState(id);
  const [card, setCard] = useState<AgentCardData | null>(null);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => setViewId(id), [id]);

  useEffect(() => {
    let stale = false;
    setCard(null);
    setFailed(false);
    const load = () => {
      api<AgentCardData>(`/api/agents/${encodeURIComponent(viewId)}/card`)
        .then((next) => {
          if (stale) return;
          setCard(next);
          setFailed(false);
        })
        .catch((e: unknown) => {
          if (stale) return;
          if (e instanceof ApiError && e.status === 404) {
            setCard((prev) => goneCard(viewId, prev));
            setFailed(false);
          } else {
            setFailed(true);
          }
        });
    };
    load();
    const timer = window.setInterval(load, 2000);
    return () => {
      stale = true;
      window.clearInterval(timer);
    };
  }, [viewId]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  if (!card) {
    return failed ? (
      <div className="p-3">
        <Text size="sm" variant="muted" className="block">
          Could not load this agent.
        </Text>
      </div>
    ) : (
      <div className="w-full space-y-2 p-3">
        <div className="flex items-center gap-2">
          <Skeleton className="size-8 shrink-0 rounded-full" />
          <div className="flex-1 space-y-1">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-3 w-20" />
          </div>
        </div>
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-3 w-48" />
        <Skeleton className="h-3 w-full" />
      </div>
    );
  }

  const st = STATUS[card.status];
  const fill = FILL[KIND_COLOR[card.kind] ?? colorOf(card.id)];
  const initials = card.kind ? card.kind.slice(0, 2).toUpperCase() : "?";
  const base = ctx?.memberOf(card.id);
  const member: Member = {
    id: card.id,
    kind: card.kind,
    name: card.name,
    about: card.about,
    busy: card.status === "working" ? true : card.status === "idle" ? false : null,
    cwd: card.cwd,
    paused: card.status === "paused",
    banned: base?.banned ?? false,
    alive: card.status !== "gone",
    started: card.started,
    reason: card.gone?.reason ?? null,
  };
  const startedMs = card.started ? Date.parse(card.started) : NaN;
  const hasUptime = Number.isFinite(startedMs);
  const unread = card.waiting.unread;
  const owed = card.waiting.owed;
  const inOpenGroup = !!ctx?.groupId && card.groups.some((g) => g.id === ctx.groupId);
  const disabledReason = ctx && !inOpenGroup ? "Not in the open group" : null;

  return (
    <div className="flex min-h-0 w-full flex-1 flex-col">
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        <div className="flex items-start gap-2">
          <Avatar size="sm" aria-label={`${card.kind} agent`} className="shrink-0">
            <Avatar.Fallback className={`uppercase ${fill}`}>{initials}</Avatar.Fallback>
          </Avatar>
          <div className="min-w-0 flex-1">
            <Text size="base" className="block truncate" title={card.name || card.id}>
              {card.name || card.id}
            </Text>
            <span className="flex items-center gap-1.5">
              <Dot tone={st.tone} />
              <Text size="xs" variant="muted">
                {st.label}
              </Text>
            </span>
          </div>
          {ctx && card.status !== "gone" && (
            <AgentActions
              member={member}
              channel={ctx.channel}
              onAction={ctx.onAction}
              onDelete={ctx.onDelete}
            />
          )}
        </div>

        <div className="space-y-1.5">
          <CopyField text={card.id} label="relay ID" />
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <Text size="xs" variant="muted">
              kind · {card.kind}
            </Text>
            {hasUptime && (
              <Text size="xs" variant="muted">
                up {duration(now - startedMs)}
              </Text>
            )}
          </div>
        </div>

        {card.about && (
          <Text size="sm" className="block whitespace-pre-wrap break-words">
            {card.about}
          </Text>
        )}

        {card.gone && (
          <Section title="Gone">
            <Text size="sm" className="block">
              {card.gone.reason || "gone"}
            </Text>
            <Text size="xs" variant="muted" className="block">
              at {clock(card.gone.at) || card.gone.at}
            </Text>
          </Section>
        )}

        {card.tool && (
          <Section title="Running">
            <div className="flex items-baseline gap-2">
              <Text size="sm" className="min-w-0 truncate" title={card.tool.detail ?? undefined}>
                {card.tool.name}
              </Text>
              <Text size="xs" variant="muted" className="ml-auto shrink-0">
                {duration(now - card.tool.startedAt)}
              </Text>
            </div>
            {card.tool.detail && (
              <Text size="xs" variant="muted" className="block truncate" title={card.tool.detail}>
                {card.tool.detail}
              </Text>
            )}
          </Section>
        )}

        {(unread > 0 || owed > 0) && (
          <Section title="Waiting on">
            <Text size="sm" className="block">
              {[
                unread > 0 ? `${unread} unread message${unread === 1 ? "" : "s"}` : null,
                owed > 0 ? `${owed} owed repl${owed === 1 ? "y" : "ies"}` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          </Section>
        )}

        {card.limits && (
          <Section title={`Limits · ${card.limits.provider} (${card.limits.account})`}>
            {card.limits.windows.map((w, i) => {
              const pct = Math.max(0, Math.min(100, w.util));
              const bar = w.exhaustsAt != null ? "bg-warning" : w.stale ? "bg-muted" : "bg-accent";
              return (
                <div key={i} className="space-y-0.5">
                  <div className="flex items-center gap-2">
                    <Text size="xs" className="min-w-0 flex-1 truncate">
                      {w.label}
                    </Text>
                    {w.stale && (
                      <Chip size="sm" variant="soft" color="warning">
                        stale
                      </Chip>
                    )}
                    <Text size="xs" variant="muted">
                      {Math.round(w.util)}%
                    </Text>
                  </div>
                  <div
                    className="h-1.5 w-full overflow-hidden rounded-full bg-default"
                    role="progressbar"
                    aria-label={`${w.label} used`}
                    aria-valuenow={Math.round(pct)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <div className={`h-full rounded-full ${bar}`} style={{ width: `${pct}%` }} />
                  </div>
                  {(w.resetsAt != null || w.exhaustsAt != null) && (
                    <div className="flex flex-wrap gap-x-2">
                      {w.resetsAt != null && (
                        <Text size="xs" variant="muted">
                          resets {when(w.resetsAt)}
                        </Text>
                      )}
                      {w.exhaustsAt != null && (
                        <Text size="xs" className="text-warning">
                          runs out at {when(w.exhaustsAt)}, before the reset
                        </Text>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </Section>
        )}

        {(card.model || card.effort || card.contextPct != null) && (
          <Section title="Model and context">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {card.model && (
                <Text size="sm" className="min-w-0 truncate">
                  {card.model}
                </Text>
              )}
              {card.effort && (
                <Text size="xs" variant="muted">
                  thinking {card.effort}
                </Text>
              )}
              {card.contextPct != null && (
                <Text size="xs" variant="muted">
                  context {card.contextPct}%
                </Text>
              )}
            </div>
          </Section>
        )}

        {(card.cwd || card.branch || card.groups.length > 0 || card.parent) && (
          <Section title="Details">
            <div className="space-y-1">
              {card.cwd && (
                <Row label="Folder">
                  <Text size="xs" className="min-w-0 flex-1 truncate" title={card.cwd}>
                    {card.cwd}
                  </Text>
                </Row>
              )}
              {card.branch && (
                <Row label="Branch">
                  <Text size="xs" className="min-w-0 flex-1 truncate">
                    {card.branch}
                  </Text>
                </Row>
              )}
              {card.groups.length > 0 && (
                <Row label="Groups">
                  <Text size="xs" className="min-w-0 flex-1 truncate">
                    {card.groups.map((g) => g.name || g.id).join(", ")}
                  </Text>
                </Row>
              )}
              {card.parent && (
                <Row label="Spawned by">
                  {card.parent.known ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-auto min-h-0 min-w-0 p-0 text-xs font-normal underline"
                      onPress={() => setViewId(card.parent!.id)}
                    >
                      {card.parent.name || card.parent.id}
                    </Button>
                  ) : (
                    <Text size="xs" className="min-w-0 flex-1 truncate" title={card.parent.id}>
                      {card.parent.name || card.parent.id}
                    </Text>
                  )}
                </Row>
              )}
            </div>
          </Section>
        )}

        {card.attach && <CopyField text={card.attach} label="attach command" />}
      </div>
      {card.status !== "gone" && ctx && (
        <>
          <Separator />
          <CardComposer key={viewId} agentId={viewId} disabledReason={disabledReason} />
        </>
      )}
    </div>
  );
}
