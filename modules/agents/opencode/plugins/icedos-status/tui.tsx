/** @jsxImportSource @opentui/solid */
// OpenCode TUI status plugin: terminal title, turn-end message, live tool timer, VPN row and relay ID.
import { readdirSync, readFileSync } from "node:fs";
import { Plugin } from "@opencode/plugin/tui";
import { createSignal, Show } from "solid-js";
import {
  composeVpnRow,
  composeRelayRow,
  clearExecutionTools,
  composeTitle,
  composeToolTimer,
  composeTurnEnd,
  createToolTracker,
  createTopicState,
  DEFAULT_FALLBACK_TITLE,
  DEFAULT_IDLE_GLYPH,
  DEFAULT_WORKING_GLYPHS,
  finishTool,
  getOldestRunningTool,
  inboxPromptText,
  isWorking,
  noteRename,
  noteTitle,
  parseRlmChildrenRow,
  readChildLogSample,
  readRelayId,
  readRelayState,
  pickGlyph,
  withRelay,
  recordToolName,
  requestTopic,
  runAgentTitle,
  sessionTitle,
  startTool,
  updateToolProgress,
} from "./lib.ts";

export default Plugin.define({
  id: "icedos.status",
  setup(context) {
    const idleGlyph = String(context.options.idleGlyph ?? DEFAULT_IDLE_GLYPH);
    const workingGlyphs = Array.isArray(context.options.workingGlyphs)
      ? context.options.workingGlyphs.map(String)
      : DEFAULT_WORKING_GLYPHS;
    const enableTerminalTitle = context.options.terminalTitle !== false;
    const enableTurnEnd = context.options.turnEnd !== false;
    const enableToolTimer = context.options.toolTimer !== false;

    const cleanups: Array<() => void> = [];
    const [now, setNow] = createSignal(Date.now());
    const [turnStartTimes, setTurnStartTimes] = createSignal<Record<string, number>>({});
    const [turnEndBanners, setTurnEndBanners] = createSignal<Record<string, string>>({});

    // Running sessions set and tool tracker state
    const runningSessions = new Set<string>();
    const tracker = createToolTracker();
    const [runningRevision, setRunningRevision] = createSignal(0);

    // Track execution boundaries for terminal title and turn duration
    cleanups.push(
      context.data.on("session.execution.started", (event) => {
        runningSessions.add(event.data.sessionID);
        setTurnStartTimes((prev) => ({ ...prev, [event.data.sessionID]: Date.now() }));
        setTurnEndBanners((prev) => {
          const next = { ...prev };
          delete next[event.data.sessionID];
          return next;
        });
      }),
    );

    const onExecutionEnd = (event: { data: { sessionID: string } }) => {
      runningSessions.delete(event.data.sessionID);
      const start = turnStartTimes()[event.data.sessionID];
      // A TUI attached mid-turn never saw the start, so it has no duration to show.
      if (start) {
        const elapsed = Math.max(0, Math.round((Date.now() - start) / 1000));
        const banner = composeTurnEnd(elapsed, new Date(Date.now()), idleGlyph);
        setTurnEndBanners((prev) => ({ ...prev, [event.data.sessionID]: banner }));
      }
      clearExecutionTools(tracker, event.data.sessionID);
      setRunningRevision((r) => r + 1);
    };

    cleanups.push(context.data.on("session.execution.succeeded", onExecutionEnd));
    cleanups.push(context.data.on("session.execution.failed", onExecutionEnd));
    cleanups.push(context.data.on("session.execution.interrupted", onExecutionEnd));

    const stateHome = process.env.XDG_STATE_HOME || `${process.env.HOME || ""}/.local/state`;
    const relayRoot = process.env.AGENT_RELAY_ROOT || `${process.env.XDG_RUNTIME_DIR || "/tmp"}/agent-relay`;

    // 1. Terminal Title
    if (enableTerminalTitle) {
      let lastTitle = "";
      let tickCount = 0;
      let relaySession: string | undefined;
      let relayId = "";
      const topics = createTopicState(`${stateHome}/icedos/opencode/topics`);
      const updateTitle = () => {
        const route = context.ui.router.current();
        const sessionID = route.type === "session" ? route.sessionID : undefined;
        // Re-read every 2s (8 ticks): the ID appears on the session's first model request.
        if (sessionID !== relaySession || tickCount % 8 === 0) {
          relaySession = sessionID;
          relayId = sessionID ? readRelayId(relayRoot, sessionID) : "";
        }
        const session = sessionID ? context.data.session.get(sessionID) : undefined;
        const oldest = sessionID ? getOldestRunningTool(tracker, sessionID) : undefined;
        const isRunning = sessionID
          ? isWorking(
              // A child's own view covers only itself: its parent runs for as long as it does.
              session?.parentID ? [sessionID] : [...new Set([sessionID, ...context.data.session.family(sessionID)])],
              (id) =>
                runningSessions.has(id) ||
                context.data.session.status(id) === "running" ||
                Boolean(getOldestRunningTool(tracker, id)),
              (id) =>
                Boolean(context.data.session.permission.list(id)?.length || context.data.session.form.list(id)?.length),
            )
          : runningSessions.size > 0 || Object.keys(tracker.running).length > 0;
        const glyph = pickGlyph(isRunning, tickCount++, idleGlyph, workingGlyphs);
        if (sessionID) noteTitle(topics, sessionID, session?.title);
        const titleText = sessionID ? sessionTitle(topics, sessionID, session?.title) : DEFAULT_FALLBACK_TITLE;
        const timer = oldest ? composeToolTimer(oldest.tool, Date.now() - oldest.start) : undefined;
        const nextTitle = composeTitle(
          glyph,
          withRelay(route.type === "home" ? DEFAULT_FALLBACK_TITLE : titleText, relayId),
          DEFAULT_FALLBACK_TITLE,
          timer,
        );
        if (nextTitle !== lastTitle) {
          lastTitle = nextTitle;
          context.renderer.setTerminalTitle(nextTitle);
        }
      };

      cleanups.push(context.data.on("session.renamed", (event) => noteRename(topics, event.data.sessionID, event.data.title)));
      // agent-title runs off the event loop; the title updates when its answer lands.
      const titleCommand = typeof context.options.titleCommand === "string" ? context.options.titleCommand : "";
      if (titleCommand) {
        const run = runAgentTitle(titleCommand);
        // A result landing after shutdown must not touch the disposed renderer.
        let closed = false;
        cleanups.push(() => {
          closed = true;
        });
        cleanups.push(
          context.data.on("session.inbox.enqueued", (event) => {
            // Restore a saved topic or user name first: a prompt can land before the first title tick.
            noteTitle(topics, event.data.sessionID, context.data.session.get(event.data.sessionID)?.title);
            void requestTopic(topics, event.data.sessionID, inboxPromptText(event.data.item), run).then(
              (landed) => landed && !closed && updateTitle(),
            );
          }),
        );
      }

      const titleInterval = setInterval(updateTitle, 250);
      cleanups.push(() => clearInterval(titleInterval));
      // The native session is already disposed at shutdown, where clearing the title throws.
      cleanups.push(() => {
        try {
          context.renderer.setTerminalTitle("");
        } catch {
          return;
        }
      });
    }

    // 2. Turn End Banner
    if (enableTurnEnd) {
      cleanups.push(
        context.ui.slot({
          append: "session.composer.top",
          render: (input) => {
            const banner = () => turnEndBanners()[input.sessionID];
            return (
              <Show when={banner()}>
                {(msg) => (
                  <box paddingLeft={1}>
                    <text fg={context.theme.text.muted}>{msg()}</text>
                  </box>
                )}
              </Show>
            );
          },
        }),
      );
    }

    // 3. Live Tool Timer
    if (enableToolTimer) {
      const toolInterval = setInterval(() => setNow(Date.now()), 1000);
      cleanups.push(() => clearInterval(toolInterval));

      cleanups.push(
        context.data.on("session.tool.input.started", (event) => {
          recordToolName(tracker, event.data.id, event.data.name, event.data.sessionID);
        }),
      );

      cleanups.push(
        context.data.on("session.tool.called", (event) => {
          startTool(tracker, event.data.id, event.data.sessionID);
          setRunningRevision((r) => r + 1);
        }),
      );

      cleanups.push(
        context.data.on("session.tool.progress", (event) => {
          updateToolProgress(tracker, event.data.id, event.data.metadata);
          setRunningRevision((r) => r + 1);
        }),
      );

      const onToolEnd = (event: { data: { id: string } }) => {
        finishTool(tracker, event.data.id);
        setRunningRevision((r) => r + 1);
      };
      cleanups.push(context.data.on("session.tool.success", onToolEnd));
      cleanups.push(context.data.on("session.tool.failed", onToolEnd));

      cleanups.push(
        context.ui.slot({
          append: "prompt.footer.status",
          render: (input) => {
            const active = () => {
              runningRevision();
              return getOldestRunningTool(tracker, input.sessionID);
            };
            return (
              <Show when={active()}>
                {(t) => (
                  <text fg={context.theme.text.muted}>
                    {composeToolTimer(t().tool, now() - t().start)}
                  </text>
                )}
              </Show>
            );
          },
        }),
      );
    }

    // 4. VPN rotation row
    if (context.options.vpnRow === true) {
      const statePath = `${process.env.XDG_RUNTIME_DIR || "/tmp"}/vpn-rotate.json`;
      const readRow = () => {
        try {
          return composeVpnRow(JSON.parse(readFileSync(statePath, "utf8")), Date.now() / 1000);
        } catch {
          return undefined;
        }
      };
      const [vpnRow, setVpnRow] = createSignal(readRow());
      const vpnInterval = setInterval(() => setVpnRow(readRow()), 2000);
      cleanups.push(() => clearInterval(vpnInterval));

      cleanups.push(
        context.ui.slot({
          append: "prompt.footer.status",
          render: () => (
            <Show when={vpnRow()}>{(row) => <text fg={context.theme.text.muted}>{row()}</text>}</Show>
          ),
        }),
      );
    }

    // 5. Relay row; agent-relay writes the ID per session on the first model request.
    // Group names live in the state dir, which is not under the runtime root.
    const relayStateDir =
      process.env.AGENT_RELAY_STATE || `${stateHome}/icedos/agent-relay`;
    const [relayTick, setRelayTick] = createSignal(0);
    const relayInterval = setInterval(() => setRelayTick((t) => t + 1), 2000);
    cleanups.push(() => clearInterval(relayInterval));
    cleanups.push(
      context.ui.slot({
        append: "prompt.footer.status",
        render: (input) => {
          const relayRow = () => {
            relayTick();
            if (!input.sessionID) return undefined;
            const state = readRelayState(relayRoot, input.sessionID, undefined, relayStateDir);
            return state ? composeRelayRow(state) : undefined;
          };
          return <Show when={relayRow()}>{(row) => <text fg={context.theme.text.muted}>{row()}</text>}</Show>;
        },
      }),
    );


    // 6. RLM children row
    if (context.options.rlmRow === true) {
      const dataDir =
        process.env.PLUGIN_DATA || `${stateHome}/icedos/rlm`;
      const isAlive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const readRow = (sessionID: string) => {
        try {
          const childrenDir = `${dataDir}/children/${sessionID}`;
          const files = readdirSync(childrenDir).filter((f) => f.endsWith(".jsonl"));
          if (files.length === 0) return undefined;
          const logs = files.map((f) => readChildLogSample(`${childrenDir}/${f}`));
          return parseRlmChildrenRow(logs, Date.now() / 1000, isAlive);
        } catch {
          return undefined;
        }
      };

      const [rlmTick, setRlmTick] = createSignal(0);
      const rlmInterval = setInterval(() => setRlmTick((t) => t + 1), 2000);
      cleanups.push(() => clearInterval(rlmInterval));

      cleanups.push(
        context.ui.slot({
          append: "prompt.footer.status",
          render: (input) => {
            const row = () => {
              rlmTick();
              if (!input.sessionID) return undefined;
              return readRow(input.sessionID);
            };
            return (
              <Show when={row()}>
                {(text) => <text fg={context.theme.text.muted}>{text()}</text>}
              </Show>
            );
          },
        }),
      );
    }

    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  },
});
