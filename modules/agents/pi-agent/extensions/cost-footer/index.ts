// Session cost + opencode plan usage as a setWidget. A background collector per
// (provider, model) builds the shared state every window renders.

import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { WidgetRows } from "../widget-rows.ts";
import {
  FREE_PROVIDERS,
  LOCK_STALE_MS,
  OGO_PROVIDER,
  OGO_WINDOWS,
  RUNNING_TTL_MS,
  SAMPLE_MS,
  collectorScript,
  costDir,
  freePoolOf,
  heartbeatFile,
  keyOf,
  lockBase,
  lockFile,
  rateLimitFile,
  readState,
  stateDir,
  statePidFile,
  writeAtomic,
  type CollectorMode,
  type FreeState,
  type RateLimitEvent,
  type SharedState,
} from "./shared.ts";
import {
  createPowerMeter,
  isMetered,
  isMeteredProvider,
  meteringEnabled,
} from "./power.ts";

export default function (pi: ExtensionAPI) {
  let enabled = true;
  // Electricity for locally-served models. A local model has no per-token
  // price, so without this its row would just read "free".
  const power = createPowerMeter(() => {
    if (lastCtx) refresh(lastCtx);
  });
  let sampler: ReturnType<typeof setInterval> | null = null;
  let repainter: ReturnType<typeof setTimeout> | null = null;
  let lastCtx: any = null;
  let currentKey: string | null = null;
  // Reset time from this window's own 429, shown until the collector's next
  // publish. Keyed by pool: a 429 on any group-A model applies to the shared bucket.
  let localReset: { pool: string; resetAt: number } | null = null;
  // A reply this window got from the pool its row counts: the published 429 it
  // still carries is disproven, so the row hides the countdown until the next
  // collector publish (which drops the event and republishes `limited: false`).
  let servedFree: { pool: string; at: number } | null = null;
  // Watch the state dir: the collector's atomic publish repaints every window
  // immediately, so footers converge instead of on independently-phased 30s polls.
  let stateWatcher: FSWatcher | null = null;
  let lastWatchRefresh = 0;

  const stopWatcher = () => {
    if (stateWatcher) {
      stateWatcher.close();
      stateWatcher = null;
    }
  };
  const startWatcher = () => {
    if (stateWatcher) return;
    try {
      mkdirSync(stateDir(), { recursive: true });
      stateWatcher = watch(stateDir(), (_ev, fname) => {
        if (!currentKey || !lastCtx) return;
        if (String(fname ?? "") !== `${currentKey}.json`) return;
        // Coalesce the rename+change pair into one repaint.
        const nowMs = Date.now();
        if (nowMs - lastWatchRefresh < 500) return;
        lastWatchRefresh = nowMs;
        refresh(lastCtx);
      });
    } catch {
      stateWatcher = null; // watcher unavailable: the 30s sampler still covers us
    }
  };

  // Colours come from the live pi theme (a stylix base16 theme in this config), so the row
  // follows the desktop palette instead of raw SGR codes. A context without a theme renders
  // plain text.
  let uiTheme: any = null;
  const fg = (token: string, s: string) => (uiTheme?.fg ? uiTheme.fg(token, s) : s);
  const dim = (s: string) => fg("dim", s);
  const sev = (p: number) => (p >= 80 ? "error" : p >= 50 ? "warning" : "success");
  // The model cell rides the right edge of pi's status row next to the vpn status, so
  // PI_STATUS_RIGHT has to name it too; the footer patch sorts the pinned keys.
  const pinRight = (key: string) => {
    const keys = new Set(
      String(process.env.PI_STATUS_RIGHT ?? "")
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean),
    );
    keys.add(key);
    process.env.PI_STATUS_RIGHT = [...keys].join(",");
  };
  const BAR_CELLS = 10;
  const bar = (p: number) => {
    const filled = Math.max(0, Math.min(BAR_CELLS, Math.round((p / 100) * BAR_CELLS)));
    return fg(sev(p), "▰".repeat(filled)) + dim("▱".repeat(BAR_CELLS - filled));
  };
  const fmtCost = (n: number) =>
    n > 0 && n < 1 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`;
  // The model name and thinking level own the right end of pi's status row, next to the vpn
  // status. Same text pi's own footer printed there: the id, the level when the model reasons,
  // and the provider in parentheses only when another provider serves the same id. The dot is
  // the row's dim separator, so the cell reads as one more status.
  const modelStatus = (ctx: any): string => {
    const m = ctx?.model;
    if (!m?.id) return "";
    const level = ctx?.thinkingLevel;
    const dot = ` ${dim("•")} `;
    const name = m.reasoning
      ? level && level !== "off"
        ? `${m.id}${dot}${level}`
        : `${m.id}${dot}thinking off`
      : m.id;
    let providers = 0;
    try {
      const same = (ctx?.modelRegistry?.getAvailable?.() ?? []).filter((x: any) => x.id === m.id);
      providers = new Set(same.map((x: any) => x.provider)).size;
    } catch {
    }
    return providers > 1 ? `(${m.provider}) ${name}` : name;
  };

  const isFreeModel = (m: any) => {
    if (!m?.cost) return true;
    return !m.cost.input && !m.cost.output && !m.cost.cacheRead && !m.cost.cacheWrite;
  };

  const usage = (ctx: any) => {
    let cost = 0;
    for (const e of ctx.sessionManager.getBranch()) {
      if (e.type !== "message" || e.message.role !== "assistant") continue;
      const m = e.message as AssistantMessage;
      cost += m.usage.cost.total;
    }
    return cost;
  };

  // The footer patch (patches/pi-footer-stats.mjs) drops pi's cwd row and its ↑in/↓out
  // parts, so this row carries them. pi totals every entry that holds usage, not just
  // assistant messages; match that or the numbers drift from the session's own.
  const fmtTokens = (n: number): string =>
    n < 1000
      ? String(n)
      : n < 10_000
        ? `${(n / 1000).toFixed(1)}k`
        : n < 1_000_000
          ? `${Math.round(n / 1000)}k`
          : n < 10_000_000
            ? `${(n / 1_000_000).toFixed(1)}M`
            : `${Math.round(n / 1_000_000)}M`;
  const sessionTokens = (ctx: any) => {
    const totals = { input: 0, output: 0 };
    for (const e of ctx.sessionManager?.getEntries?.() ?? []) {
      const u =
        e.type === "usage"
          ? e.usage
          : e.type === "message"
            ? e.message?.usage
            : e.type === "branch_summary" || e.type === "compaction"
              ? e.usage
              : null;
      if (!u) continue;
      totals.input += u.input ?? 0;
      totals.output += u.output ?? 0;
    }
    return totals;
  };
  // The folder name only: the terminal title already carries the session, and the row is tight.
  const cwdLabel = (ctx: any): string => {
    const cwd = String(ctx.sessionManager?.getCwd?.() ?? process.cwd());
    const home = process.env.HOME || process.env.USERPROFILE;
    if (home && cwd.replace(/\/+$/, "") === home.replace(/\/+$/, "")) return "~";
    return cwd.replace(/\/+$/, "").split("/").pop() || "/";
  };

  // The endpoint reports the GO-plan quota of the key's account; the free
  // zen plan's limits are not exposed there, so only opencode-go gets rows.
  const quotaProvider = (p: any) => p === OGO_PROVIDER;

  const modeOf = (m: any): CollectorMode | null => {
    const plan =
      quotaProvider(m?.provider) &&
      (m?.provider !== OGO_PROVIDER || !isFreeModel(m));
    if (plan) return "plan";
    if (FREE_PROVIDERS.includes(m?.provider) && m?.id && isFreeModel(m)) return "free";
    return null;
  };

  // -- collector lifecycle --------------------------------------------------
  const readPid = (key: string): number | null => {
    try {
      const pid = Number(readFileSync(statePidFile(key), "utf8"));
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    } catch {
      return null;
    }
  };
  const collectorAlive = (key: string): boolean => {
    const pid = readPid(key);
    if (pid == null) return false;
    let live = false;
    try {
      process.kill(pid, 0);
      live = true;
    } catch (e: any) {
      live = e?.code === "EPERM"; // exists but belongs to another user
    }
    if (!live) return false;
    // Guard against pid reuse: a live pid whose published state is grossly
    // stale belongs to some unrelated process, not our collector.
    const st = readState(key);
    if (st && Date.now() - st.updatedAt > RUNNING_TTL_MS) return false;
    return true;
  };
  const spawnCollector = (provider: string, modelId: string, key: string, mode: CollectorMode) => {
    try {
      mkdirSync(costDir(), { recursive: true });
      const logFile = join(costDir(), `collector-${key}.log`);
      const logFd = openSync(logFile, "a");
      try {
        const child = spawn(
          process.execPath,
          [collectorScript(), provider, modelId, key, mode],
          { detached: true, stdio: ["ignore", logFd, logFd], env: process.env },
        );
        child.unref();
        // Publish the pid before the collector's own startup so a sibling window
        // can't double-spawn; the collector overwrites it anyway.
        if (child.pid) writeAtomic(statePidFile(key), String(child.pid));
      } finally {
        closeSync(logFd);
      }
    } catch {
      // Log unavailable; collector cannot start this tick, will be retried.
    }
  };
  const ensureCollector = (provider: string, modelId: string, mode: CollectorMode) => {
    const key = keyOf(provider, modelId);
    if (collectorAlive(key)) return;
    // Exactly one window may spawn at a time. A crash can leave a stale lock.
    try {
      mkdirSync(lockBase(), { recursive: true });
    } catch {
    }
    const lock = lockFile(key);
    try {
      const fd = openSync(lock, "wx");
      try {
        // Double-check: another window may have spawned while we queued.
        if (collectorAlive(key)) return;
        spawnCollector(provider, modelId, key, mode);
      } finally {
        closeSync(fd);
        try {
          unlinkSync(lock);
        } catch {
        }
      }
    } catch (e: any) {
      if (e?.code === "EEXIST") {
        // The lock exists; if it was left by a crashed spawner we may take it.
        try {
          if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
            unlinkSync(lock);
            ensureCollector(provider, modelId, mode); // retry once
          }
        } catch {
        }
      }
    }
  };

  // -- heartbeat (lets the collector know at least one window is watching) --
  const writeHeartbeat = (key: string) => {
    try {
      mkdirSync(dirname(heartbeatFile(key)), { recursive: true });
      writeFileSync(heartbeatFile(key), String(Date.now()));
    } catch {
    }
  };
  const removeHeartbeat = (key: string) => {
    try {
      unlinkSync(heartbeatFile(key));
    } catch {
    }
  };

  // -- render from shared state (burn-rate helpers read state, not local cache) --
  const fmtDur = (ms: number): string | null => {
    if (!Number.isFinite(ms) || ms < 0) return null;
    const m = Math.round(ms / 60_000);
    if (m < 1) return "<1m";
    if (m < 60) return `${m}m`;
    if (m < 24 * 60) return `${Math.floor(m / 60)}h${m % 60}m`;
    const d = Math.floor(m / 1440);
    const h = Math.floor((m % 1440) / 60);
    return h ? `${d}d${h}h` : `${d}d`;
  };
  const fmtReset = (iso: string | undefined) => {
    const ms = iso ? Date.parse(iso) - Date.now() : NaN;
    if (!Number.isFinite(ms)) return null;
    return ms <= 0 ? "now" : fmtDur(ms);
  };
  // Burn-rate time to 100%, shown only when it lands before the window resets.
  const endsIn = (state: SharedState, windowKey: string): string | null => {
    const hist = state.quota.hist[windowKey];
    const w = state.quota.usage?.[windowKey];
    if (!hist || hist.length < 2 || !w) return null;
    const first = hist[0];
    const last = hist[hist.length - 1];
    const dt = (last.t - first.t) / 1000;
    const dp = last.percent - first.percent;
    if (dt < 60 || dp <= 0) return null;
    const etaMs = ((100 - w.percent) / (dp / dt)) * 1000;
    if (!Number.isFinite(etaMs) || etaMs <= 0) return null;
    const resetMs = w.resetsAt ? Date.parse(w.resetsAt) - Date.now() : Infinity;
    if (etaMs >= resetMs) return null;
    return fmtDur(etaMs);
  };
  const budgetLines = (state: SharedState) =>
    OGO_WINDOWS.map(([key, label]) => {
      const w = state.quota.usage?.[key];
      if (!w) return `${label} ${dim("…")}`;
      const alert = w.status !== "ok" ? dim("!") : "";
      const ends = endsIn(state, key);
      const pct = fg(sev(w.percent), `${String(Math.round(w.percent)).padStart(3)}%`);
      const endsCell =
        w.status === "rate-limited"
          ? fg("error", "limited").padEnd(11)
          : ends
            ? `ends ${ends}`.padEnd(11)
            : " ".repeat(11);
      return [
        `${alert}${label}`,
        bar(w.percent),
        pct,
        endsCell,
        `${dim("resets")} ${fmtReset(w.resetsAt) ?? "?"}`,
      ].join("  ");
    });
  // Free row: the local per-IP request count, plus the reset time from the 429's
  // Retry-After. opencode serves one cap per server and won't state it, so the
  // count stands alone instead of masquerading as a fraction of 1000.
  const freeRow = (f: FreeState): string => {
    const parts = [dim("reqs"), `${f.cache}`];
    // Only a limited bucket gets a note: a reset time left over from an old 429
    // would otherwise count down while the server answers requests fine.
    if (f.limited) {
      const ms = f.resetAt ? f.resetAt - Date.now() : null;
      parts.push(fg("error", ms != null ? `resets ${fmtDur(ms) ?? "soon"}` : "limited"));
    }
    return parts.join(" ");
  };

  const fmtPower = (n: number, cur: string) =>
    n > 0 && n < 0.01 ? `${cur}${n.toFixed(4)}` : `${cur}${n.toFixed(2)}`;

  const costLine = (cost: number, free: boolean, metered: boolean) => {
    // Electricity is a property of the machine, not of a session: one sensor
    // cannot attribute a shared draw, so the meter reports live draw only.
    const p = metered ? power.snapshot() : null;
    // A metered model has no per-token price to state; the rolling costs below
    // are the answer, so it leads with the bolt. A free model has no figure to
    // state either and the request row already names what it is, so it leads with
    // nothing; a priced model leads with the bold figure alone.
    const parts = p
      ? [fg("warning", "⚡")]
      : free
        ? []
        : [uiTheme?.bold ? uiTheme.bold(fmtCost(cost)) : fmtCost(cost)];
    if (p) {
      if (p.sampling) parts.push(`${p.watts.toFixed(0)}W`);
      if (p.windows.length) {
        parts.push(dim("·"));
        for (const [label, cost] of p.windows) {
          parts.push(`${dim(label)} ${fmtPower(cost, p.currency)}`);
        }
      }
    }
    return parts.join(" ");
  };

  // -- refresh: render from local usage + shared-state budget rows -----------
  const speedDefault: string = "@speed@";
  let speedOn = speedDefault === "true";
  let firstDeltaAt = 0;
  let lastRate: number | null = null;
  let speedTokens = 0;
  let speedMs = 0;

  const refresh = (ctx: any) => {
    if (!ctx.hasUI) return;
    lastCtx = ctx;
    uiTheme = ctx?.ui?.theme ?? null;
    // The model cell shows even with the meter off, so it is set before that branch.
    const model = modelStatus(ctx);
    ctx.ui.setStatus?.("model", model || undefined);
    if (model) pinRight("model");
    if (!enabled) {
      // Release the claim too: leaving it held would keep accruing joules for a
      // meter the user has switched off.
      power.drain();
      // The model name is a status now, so the meter being off leaves no row to keep.
      ctx.ui.setWidget("cost", undefined);
      if (currentKey) {
        removeHeartbeat(currentKey);
        currentKey = null;
      }
      if (sampler) {
        clearInterval(sampler);
        sampler = null;
      }
      stopWatcher();
      if (repainter) {
        clearTimeout(repainter);
        repainter = null;
      }
      return;
    }
    const cost = usage(ctx);
    const metered = meteringEnabled() && isMetered(ctx);
    // First-row cells right of the cwd, in reading order: the request count, the token totals,
    // then the speed. They are split by the same dot that splits the model from its thinking
    // level; budget rows go below the first row.
    const cells: string[] = [];
    const lines: string[] = [];
    const append = (cell: string) => {
      if (cell) cells.push(cell);
    };

    const m = ctx.model;
    const mode = modeOf(m);
    const newKey = mode ? keyOf(m.provider, m.id) : null;
    if (newKey !== currentKey) {
      if (currentKey) removeHeartbeat(currentKey);
      currentKey = newKey;
      if (repainter) {
        clearTimeout(repainter);
        repainter = null;
      }
    }
    if (mode && newKey) {
      writeHeartbeat(newKey);
      startWatcher();
      ensureCollector(m.provider, m.id, mode);
      const state = readState(newKey);
      if (state) {
        if (mode === "plan" && state.quota?.usage) lines.push(...budgetLines(state));
        if (mode === "free" && state.free) {
          const f = { ...state.free };
          if (localReset && localReset.pool === f.pool) {
            // Prefer the collector's value once published; drop ours then.
            if (f.resetAt) localReset = null;
            else if (localReset.resetAt > Date.now()) {
              // Our own 429 landed before the collector republished, so show it
              // now: freeRow only annotates a limited bucket.
              f.resetAt = localReset.resetAt;
              f.limited = true;
            } else localReset = null;
          }
          if (servedFree && servedFree.pool === f.pool) {
            // A reply served on this pool disproves the published 429: hide it
            // until the collector republishes (it drops the event and clears
            // `limited`). Only a state newer than the reply may reassert it.
            if (state.updatedAt > servedFree.at) servedFree = null;
            else {
              f.limited = false;
              f.resetAt = null;
            }
          }
          append(freeRow(f));
        }
      } else if (!repainter) {
        // Just spawned: repaint quickly once the first state arrives.
        repainter = setTimeout(() => {
          repainter = null;
          refresh(lastCtx);
        }, 3_000);
      }
    }
    // pi's own footer no longer prints the token totals, so this row carries them between the
    // request count and the speed.
    const totals = sessionTokens(ctx);
    const tokenCell = [
      totals.input ? `↑${fmtTokens(totals.input)}` : "",
      totals.output ? `↓${fmtTokens(totals.output)}` : "",
    ]
      .filter(Boolean)
      .join(" ");
    if (tokenCell) append(dim(tokenCell));
    if (speedOn && lastRate != null) {
      const avg = speedMs ? speedTokens / (speedMs / 1000) : 0;
      append(dim(`${lastRate.toFixed(1)} tok/s, avg ${avg.toFixed(1)}`));
    }
    // A metered local model has no collector mode; its rolling windows are
    // written by whichever window holds the sampling claim.
    const wantsPoll = mode !== null || metered;
    if (!wantsPoll && sampler) {
      clearInterval(sampler);
      sampler = null;
    }
    if (!mode) stopWatcher();
    if (wantsPoll && !sampler) {
      sampler = setInterval(() => {
        if (currentKey) writeHeartbeat(currentKey);
        refresh(lastCtx);
      }, SAMPLE_MS);
    }
    // pi's own footer no longer prints the cwd, so this row leads with it: folder, cost or
    // request count, token totals, speed. Budget rows follow on their own rows.
    const row = [dim(cwdLabel(ctx)), costLine(cost, isFreeModel(ctx.model), metered), ...cells]
      .filter(Boolean)
      .join(` ${dim("•")} `);
    lines.unshift(row);
    // Rows start at column 0 like pi's status row below them, which carries the model cell.
    ctx.ui.setWidget(
      "cost",
      () => new WidgetRows(lines.filter((l) => l !== "")),
      { placement: "belowEditor" },
    );
  };

  // -- hooks --
  pi.on("session_start", async (_e, ctx) => {
    lastRate = null;
    speedTokens = speedMs = 0;
    refresh(ctx);
  });
  pi.on("message_update", (event: any) => {
    if (event?.message?.role === "assistant" && !firstDeltaAt) firstDeltaAt = Date.now();
  });
  pi.on("turn_end", async (_e, ctx) => {
    // No power.stop() here: turn_end would double-decrement a single request.
    // A claim with no matching message_end is reclaimed by the idle drain.
    refresh(ctx);
  });
  // Metering brackets the whole request, not after_provider_response: headers
  // land before a token, so that hook would time only the prefill.

  // Registered only when the meter can sample: any handler parks the runner's
  // Idempotency-Key reuse, so an inert one would bill every retry twice.
  if (meteringEnabled())
    pi.on("before_provider_request", (event: any, ctx: any) => {
      if (!enabled || !ctx?.hasUI) return;
      lastCtx = ctx;
      if (isMetered(ctx, event?.payload?.model)) {
        power.start(() => ctx?.isIdle?.() === true);
      }
    });
  pi.on("message_end", (event: any, ctx: any) => {
    if (event?.message?.role !== "assistant") return;
    const elapsed = firstDeltaAt ? Date.now() - firstDeltaAt : 0;
    firstDeltaAt = 0;
    const tokens = event.message.usage?.output ?? 0;
    if (elapsed > 0 && tokens > 0) {
      lastRate = tokens / (elapsed / 1000);
      speedTokens += tokens;
      speedMs += elapsed;
    }
    // Metering was started for a metered request, so only a metered reply may
    // release its claim; an unrelated cloud reply must not stop the sampler.
    if (isMeteredProvider(event?.message?.provider)) power.stop();
    // A served reply on the row's own free pool disproves an earlier 429 there, so
    // drop the event: the row must not count down while the server answers.
    const m = ctx?.model;
    if (
      m &&
      FREE_PROVIDERS.includes(event.message.provider) &&
      modeOf(m) === "free" &&
      keyOf(m.provider, m.id) === currentKey
    ) {
      localReset = null;
      servedFree = { pool: freePoolOf(m.id), at: Date.now() };
      try {
        unlinkSync(rateLimitFile(freePoolOf(m.id)));
      } catch {
      }
    }
    refresh(ctx);
  });
  pi.on("model_select", async (_e, ctx) => refresh(ctx));
  pi.on("session_before_switch", async (_e, ctx) => refresh(ctx));
  // The 429 message carries Retry-After (seconds until the per-IP bucket
  // reopens); record it so the collector publishes the real reset time.
  pi.on("after_provider_response", (event: any, ctx: any) => {
    if (event?.status !== 429 || !currentKey || !lastCtx) return;
    const m = lastCtx.model;
    if (!m?.provider || !m?.id || keyOf(m.provider, m.id) !== currentKey) return;
    if (modeOf(m) !== "free") return;
    const raw = event.headers?.["retry-after"];
    const retryAfter =
      raw != null && /^\d+$/.test(String(raw).trim())
        ? Number(String(raw).trim())
        : null;
    const at = Date.now();
    const pool = freePoolOf(m.id);
    // A fresh 429 outranks an earlier served reply: the countdown must return.
    if (servedFree?.pool === pool) servedFree = null;
    try {
      const ev: RateLimitEvent = { at, retryAfter };
      writeAtomic(rateLimitFile(pool), JSON.stringify(ev));
    } catch {
    }
    if (retryAfter != null) localReset = { pool, resetAt: at + retryAfter * 1000 };
    if (repainter) clearTimeout(repainter);
    repainter = setTimeout(() => {
      repainter = null;
      refresh(lastCtx);
    }, 500);
  });

  // Also fires on "reload"/"new"/"fork": the old closures' timers keep running
  // with nothing to invalidate them, so the teardown must be unconditional.
  pi.on("session_shutdown", async () => {
    power.drain();
    power.flushPending();
    if (sampler) {
      clearInterval(sampler);
      sampler = null;
    }
    if (repainter) {
      clearTimeout(repainter);
      repainter = null;
    }
    if (currentKey) {
      removeHeartbeat(currentKey);
      currentKey = null;
    }
    stopWatcher();
    localReset = null;
    servedFree = null;
  });

  pi.registerCommand("speed", {
    description: "Toggle the tok/s readout: /speed [on|off]",
    handler: async (args: any, ctx: any) => {
      const arg = String(args ?? "").trim();
      speedOn = arg === "on" ? true : arg === "off" ? false : !speedOn;
      refresh(ctx);
    },
  });

  pi.registerCommand("cost", {
    description: "Toggle cost widget",
    handler: async (_args: any, ctx: any) => {
      enabled = !enabled;
      refresh(ctx);
    },
  });
}
