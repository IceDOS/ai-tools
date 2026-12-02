import { Relay } from "../core.ts";

// No test may start the user's web service: core spawns systemctl after a link unless this is set.
process.env.AGENT_RELAY_NO_WEB = "1";

const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const os = process.getBuiltinModule("node:os") as typeof import("node:os");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");

export interface TestCtx {
  after: (fn: () => void | Promise<void>) => void;
}

const roots = new Set<string>();

function forget(root: string): void {
  roots.delete(root);
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {}
}

// Most call sites have no test context, so every root is also removed on exit: a mkdtemp per test leaks /tmp.
process.once("exit", () => {
  for (const root of [...roots]) forget(root);
});

export function tmpRoot(prefix: string, t?: TestCtx): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.add(root);
  t?.after(() => forget(root));
  return root;
}

export function tmpRelay(alive: Set<number> = new Set([100, 200, 300, 400]), now?: () => Date, t?: TestCtx) {
  const root = tmpRoot("relay-", t);
  const stateDir = path.join(root, "state");
  return { root, stateDir, alive, relay: new Relay({ root, stateDir, isAlive: (p) => alive.has(p), now, ancestorsOf: (p) => [p] }) };
}
