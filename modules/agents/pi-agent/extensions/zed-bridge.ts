import { spawnSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Tells the Zed agent bridge which session this thread runs; a cwd and mtime guess swaps
// sessions between pi threads launched together in one directory.
export default function (pi: ExtensionAPI, run = spawnSync) {
  pi.on("session_start", (_event, ctx) => {
    const id = ctx.sessionManager?.getSessionId?.();
    if (!id || !process.env.ZED_AGENT_BRIDGE_ID) return;
    // A missing zed-agent-bridge just returns an error result; nothing to report.
    run("zed-agent-bridge", ["pi-hook"], { input: JSON.stringify({ session_id: id }), stdio: ["pipe", "ignore", "ignore"], timeout: 5000 });
  });
}
