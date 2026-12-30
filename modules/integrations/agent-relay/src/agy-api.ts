import type { SessionRecord } from "./core.ts";
import { defaultProcLinks } from "./mcp-server.ts";

const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const http = process.getBuiltinModule("node:http") as typeof import("node:http");

const METHOD = "/exa.language_server_pb.LanguageServerService/SendAgentMessage";
const TIMEOUT_MS = 5_000;

// Where agy listens, and the conversation on its screen: the one whose presence lock it holds.
export function agyTarget(
  pid: number,
  readLinks: (pid: number) => string[] = defaultProcLinks,
  tcp: () => string = () => fs.readFileSync("/proc/net/tcp", "utf8"),
): { ports: number[]; conversation: string } | undefined {
  try {
    const links = readLinks(pid);
    const locks = new Set(links.flatMap((l) => l.match(/\/presence\/([0-9a-fA-F-]{36})\.lock$/)?.[1] ?? []));
    const inodes = new Set(links.flatMap((l) => l.match(/^socket:\[(\d+)\]$/)?.[1] ?? []));
    const ports = tcp()
      .split("\n")
      .map((l) => l.trim().split(/\s+/))
      // 0100007F is 127.0.0.1, 0A is LISTEN
      .filter((f) => f[1]?.startsWith("0100007F:") && f[3] === "0A" && inodes.has(f[9]!))
      .map((f) => parseInt(f[1]!.split(":")[1]!, 16));
    const [conversation] = locks;
    return conversation && locks.size === 1 && ports.length ? { ports, conversation } : undefined;
  } catch {
    return undefined;
  }
}

function post(port: number, token: string, body: string): Promise<number> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: METHOD,
        method: "POST",
        timeout: TIMEOUT_MS,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          "connect-protocol-version": "1",
          "x-antigravity-csrf-token": token,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
        res.on("error", () => resolve(0));
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(0));
    req.end(body);
  });
}

// Wakes an idle agy and queues into a busy one, whatever is typed in its prompt.
export function agyApi(token: string | undefined, target: typeof agyTarget = agyTarget) {
  return (rec: SessionRecord): ((text: string) => Promise<boolean>) | undefined => {
    const to = token ? target(rec.pid) : undefined;
    // After /new the record still names the old conversation, where a message would run unseen.
    if (!token || !to || to.conversation !== rec.session) return undefined;
    return async (text) => {
      const content = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
      const body = JSON.stringify({ recipient: to.conversation, content, displayTitle: "agent-relay" });
      for (const port of to.ports) if ((await post(port, token, body)) === 200) return true;
      return false;
    };
  };
}
