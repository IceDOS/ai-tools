import { useContext, useEffect, useState } from "react";
import {
  Button,
  Chip,
  Kbd,
  Meter,
  ProgressBar,
  Separator,
  Skeleton,
  Spinner,
  TextArea,
  TextField,
  Typography,
} from "@heroui/react";
import { api, ApiError, type AgentCard as AgentCardData, type AgentStatus, type Member } from "../api";
import { CardContext, clock } from "../lib";
import AgentActions from "./AgentActions";
import { Avatar } from "./Avatar";
import { CopyField } from "./dialogs";
import { Dot, type DotTone } from "./Pin";

const STATUS: Record<AgentStatus, { label: string; tone: DotTone }> = {
  gone: { label: "gone", tone: "gone" },
  paused: { label: "paused", tone: "paused" },
  working: { label: "working", tone: "working" },
  idle: { label: "idle", tone: "idle" },
  unknown: { label: "unknown", tone: "unknown" },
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
      <Typography className="block leading-4" type="body-xs" color="muted">
        {title}
      </Typography>
      {children}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2">
      <Typography className="w-20 shrink-0 whitespace-nowrap leading-4" type="body-xs" color="muted">
        {label}
      </Typography>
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
          className="min-h-11 min-w-11 desk:min-h-8 desk:min-w-8"
          onPress={() => void submit()}
          isDisabled={!!disabledReason || sending || !text.trim()}
        >
          {sending ? <Spinner size="sm" aria-label="Sending" /> : "Send"}
        </Button>
      </div>
      {disabledReason && (
        <Typography className="block leading-4" type="body-xs" color="muted">
          {disabledReason}
        </Typography>
      )}
      {error && (
        <Typography className="block leading-4 text-danger" role="alert" type="body-xs">
          {error}
        </Typography>
      )}
      {withheld.map((w) => (
        <Typography key={w.to} className="block text-warning leading-4" type="body-xs">
          withheld for {w.to}: {w.reason}
        </Typography>
      ))}
      {!disabledReason && (
        <div className="flex min-w-0 items-center gap-1.5">
          <Kbd>Enter</Kbd>
          <Typography type="body-xs" color="muted" className="leading-4">
            sends ·
          </Typography>
          <Kbd>Shift</Kbd>
          <Kbd>Enter</Kbd>
          <Typography type="body-xs" color="muted" className="leading-4">
            new line
          </Typography>
        </div>
      )}
    </div>
  );
}

// Fetches the card on open and every 2 s while mounted; timers tick locally each second.
export default function AgentCard({ id, close }: { id: string; close?: React.ReactNode }) {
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
        <Typography className="block leading-5" type="body-sm" color="muted">
          Could not load this agent.
        </Typography>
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
          <Avatar id={card.id} name={card.name} kind={card.kind} size="sm" className="shrink-0" />
          <div className="min-w-0 flex-1">
            <Typography className="block truncate leading-5" title={card.name || card.id} type="body-sm">
              {card.name || card.id}
            </Typography>
            <span className="flex items-center gap-1.5">
              <Dot tone={st.tone} />
              <Typography type="body-xs" color="muted" className="leading-4">
                {st.label}
              </Typography>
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
          {close}
        </div>

        <div className="space-y-1.5">
          <CopyField text={card.id} label="relay ID" />
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <Typography type="body-xs" color="muted" className="leading-4">
              kind · {card.kind}
            </Typography>
            {hasUptime && (
              <Typography type="body-xs" color="muted" className="leading-4">
                up {duration(now - startedMs)}
              </Typography>
            )}
          </div>
        </div>

        {card.about && (
          <Typography className="block whitespace-pre-wrap break-words leading-5" type="body-sm">
            {card.about}
          </Typography>
        )}

        {card.gone && (
          <Section title="Gone">
            <Typography className="block leading-5" type="body-sm">
              {card.gone.reason || "gone"}
            </Typography>
            <Typography className="block leading-4" type="body-xs" color="muted">
              at {clock(card.gone.at) || card.gone.at}
            </Typography>
          </Section>
        )}

        {card.tool && (
          <Section title="Running">
            <div className="flex items-baseline gap-2">
              <Typography className="min-w-0 truncate leading-5" title={card.tool.detail ?? undefined} type="body-sm">
                {card.tool.name}
              </Typography>
              <Typography className="ml-auto shrink-0 leading-4" type="body-xs" color="muted">
                {duration(now - card.tool.startedAt)}
              </Typography>
            </div>
            {card.tool.detail && (
              <Typography className="block truncate leading-4" title={card.tool.detail} type="body-xs" color="muted">
                {card.tool.detail}
              </Typography>
            )}
          </Section>
        )}

        {(unread > 0 || owed > 0) && (
          <Section title="Waiting on">
            <Typography className="block leading-5" type="body-sm">
              {[
                unread > 0 ? `${unread} unread message${unread === 1 ? "" : "s"}` : null,
                owed > 0 ? `${owed} owed repl${owed === 1 ? "y" : "ies"}` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </Typography>
          </Section>
        )}

        {card.limits && (
          <Section title={`Limits · ${card.limits.provider} (${card.limits.account})`}>
            {card.limits.windows.map((w, i) => {
              const pct = Math.max(0, Math.min(100, w.util));
              const color = w.exhaustsAt != null ? "warning" : w.stale ? "default" : "accent";
              return (
                <div key={i} className="space-y-0.5">
                  <div className="flex items-center gap-2">
                    <Typography className="min-w-0 flex-1 truncate leading-4" type="body-xs">
                      {w.label}
                    </Typography>
                    {w.stale && (
                      <Chip size="sm" variant="soft" color="warning">
                        stale
                      </Chip>
                    )}
                    <Typography type="body-xs" color="muted" className="leading-4">
                      {Math.round(w.util)}%
                    </Typography>
                  </div>
                  <ProgressBar.Root
                    aria-label={`${w.label} used`}
                    value={pct}
                    minValue={0}
                    maxValue={100}
                    size="sm"
                    color={color}
                    className="w-full"
                  >
                    <ProgressBar.Track>
                      <ProgressBar.Fill />
                    </ProgressBar.Track>
                  </ProgressBar.Root>
                  {(w.resetsAt != null || w.exhaustsAt != null) && (
                    <div className="flex flex-wrap gap-x-2">
                      {w.resetsAt != null && (
                        <Typography type="body-xs" color="muted" className="leading-4">
                          resets {when(w.resetsAt)}
                        </Typography>
                      )}
                      {w.exhaustsAt != null && (
                        <Typography className="text-warning leading-4" type="body-xs">
                          runs out at {when(w.exhaustsAt)}, before the reset
                        </Typography>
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
                <Typography className="min-w-0 truncate leading-5" type="body-sm">
                  {card.model}
                </Typography>
              )}
              {card.effort && (
                <Typography type="body-xs" color="muted" className="leading-4">
                  thinking {card.effort}
                </Typography>
              )}
            </div>
            {card.contextPct != null && (
              <Meter.Root
                aria-label="Context used"
                value={Math.max(0, Math.min(100, card.contextPct))}
                minValue={0}
                maxValue={100}
                size="sm"
                color={card.contextPct >= 90 ? "danger" : card.contextPct >= 70 ? "warning" : "accent"}
                className="w-full gap-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <Typography type="body-xs" color="muted" className="leading-4">
                    context
                  </Typography>
                  <Meter.Output className="leading-4" />
                </div>
                <Meter.Track>
                  <Meter.Fill />
                </Meter.Track>
              </Meter.Root>
            )}
          </Section>
        )}

        {(card.cwd || card.branch || card.groups.length > 0 || card.parent) && (
          <Section title="Details">
            <div className="space-y-1">
              {card.cwd && (
                <Row label="Folder">
                  <Typography className="min-w-0 flex-1 truncate leading-4" title={card.cwd} type="body-xs">
                    {card.cwd}
                  </Typography>
                </Row>
              )}
              {card.branch && (
                <Row label="Branch">
                  <Typography className="min-w-0 flex-1 truncate leading-4" type="body-xs">
                    {card.branch}
                  </Typography>
                </Row>
              )}
              {card.groups.length > 0 && (
                <Row label="Groups">
                  <Typography className="min-w-0 flex-1 truncate leading-4" type="body-xs">
                    {card.groups.map((g) => g.name || g.id).join(", ")}
                  </Typography>
                </Row>
              )}
              {card.parent && (
                <Row label="Spawned by">
                  {card.parent.known ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-auto min-h-11 min-w-11 shrink-0 p-0 text-xs font-normal underline desk:min-h-7 desk:min-w-7"
                      onPress={() => setViewId(card.parent!.id)}
                    >
                      {card.parent.name || card.parent.id}
                    </Button>
                  ) : (
                    <Typography className="min-w-0 flex-1 truncate leading-4" title={card.parent.id} type="body-xs">
                      {card.parent.name || card.parent.id}
                    </Typography>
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
