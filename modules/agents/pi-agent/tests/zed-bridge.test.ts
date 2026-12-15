import { test } from "node:test";
import assert from "node:assert/strict";
import zedBridge from "../extensions/zed-bridge.ts";

function start(env: string | undefined, id: string | undefined) {
  const calls: unknown[][] = [];
  let handler: any;
  zedBridge({ on: (_name: string, h: any) => (handler = h) } as any, ((...a: unknown[]) => calls.push(a)) as any);
  const saved = process.env.ZED_AGENT_BRIDGE_ID;
  if (env === undefined) delete process.env.ZED_AGENT_BRIDGE_ID;
  else process.env.ZED_AGENT_BRIDGE_ID = env;
  try {
    handler({}, { sessionManager: { getSessionId: () => id } });
  } finally {
    if (saved === undefined) delete process.env.ZED_AGENT_BRIDGE_ID;
    else process.env.ZED_AGENT_BRIDGE_ID = saved;
  }
  return calls;
}

test("reports the session id to the bridge inside a Zed thread", () => {
  const calls = start("t1", "s1");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 2), ["zed-agent-bridge", ["pi-hook"]]);
  assert.equal((calls[0][2] as any).input, JSON.stringify({ session_id: "s1" }));
});

test("does nothing outside a Zed thread or without a session id", () => {
  assert.equal(start(undefined, "s1").length, 0);
  assert.equal(start("t1", undefined).length, 0);
});
