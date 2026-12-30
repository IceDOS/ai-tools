import { test } from "node:test";
import assert from "node:assert/strict";
import { agyApi, agyTarget } from "../agy-api.ts";
import type { SessionRecord } from "../core.ts";

const http = process.getBuiltinModule("node:http") as typeof import("node:http");

const CONV = "11111111-2222-3333-4444-555555555555";
const LOCK = `/d/presence/${CONV}.lock`;
const rec = { pid: 300, session: CONV } as SessionRecord;
const row = (addr: string, state: string, inode: number) => `   0: ${addr} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0 100 0 0 10 0`;

test("agyTarget takes agy's own loopback listener and the locked conversation", () => {
  const tcp = () => ["  sl local", row("0100007F:1F90", "0A", 7), row("0100007F:1F91", "0A", 8), row("0100007F:1F92", "01", 7), row("00000000:1F93", "0A", 7)].join("\n");
  assert.deepEqual(agyTarget(300, () => [LOCK, "socket:[7]"], tcp), { ports: [8080], conversation: CONV });
  assert.equal(agyTarget(300, () => ["socket:[7]"], tcp), undefined);
  assert.equal(agyTarget(300, () => [LOCK], tcp), undefined);
  assert.equal(agyTarget(300, () => [LOCK, LOCK.replace("1111", "2222"), "socket:[7]"], tcp), undefined);
});

test("agyApi posts to the current conversation and reports a refusal", async () => {
  const got: { url?: string; body: Record<string, string> }[] = [];
  const srv = http.createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      got.push({ url: req.url, body: JSON.parse(b) });
      res.writeHead(req.headers["x-antigravity-csrf-token"] === "tok" ? 200 : 401).end("{}");
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  const target = () => ({ ports: [port], conversation: CONV });
  try {
    assert.equal(await agyApi("tok", target)(rec)!("caf\u00e9\nx\u001b[2J"), true);
    assert.deepEqual(got[0], {
      url: "/exa.language_server_pb.LanguageServerService/SendAgentMessage",
      body: { recipient: CONV, content: "caf\u00e9\nx[2J", displayTitle: "agent-relay" },
    });
    assert.equal(await agyApi("bad", target)(rec)!("x"), false);
  } finally {
    srv.close();
  }
  assert.equal(await agyApi("tok", () => ({ ports: [1], conversation: CONV }))(rec)!("x"), false);
});

test("agyApi is off without a token, a target, or after /new", () => {
  const target = () => ({ ports: [1], conversation: CONV });
  assert.equal(agyApi(undefined, target)(rec), undefined);
  assert.equal(agyApi("tok", () => undefined)(rec), undefined);
  assert.equal(agyApi("tok", target)({ ...rec, session: "other" }), undefined);
  assert.equal(agyApi("tok", target)({ ...rec, session: undefined }), undefined);
});
