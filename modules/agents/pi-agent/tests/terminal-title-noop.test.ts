import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const patcher = new URL("../patches/pi-terminal-title-noop.mjs", import.meta.url).pathname;
const METHOD = "class A { updateTerminalTitle() { if (x) { set(`${y}`); } } next() { return 1; } }\n";

function run(files: Record<string, string>, check: (result: ReturnType<typeof spawnSync>, dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "pi-title-noop-"));
  try {
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(join(dir, name, ".."), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    check(spawnSync("node", [patcher, dir], { encoding: "utf8" }), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("blanks the title writer in the bundle and the ESM core, and is idempotent", () => {
  run({ "bundle/chunks/c.js": METHOD, "modes/interactive.js": METHOD }, (result, dir) => {
    assert.equal(result.status, 0);
    for (const file of ["bundle/chunks/c.js", "modes/interactive.js"]) {
      const text = readFileSync(join(dir, file), "utf8");
      assert.ok(text.startsWith("class A { updateTerminalTitle() {} next() { return 1; } }"), file);
    }
    assert.equal(spawnSync("node", [patcher, dir]).status, 0);
  });
});

test("fails when only the ESM core matches, since the CLI runs the bundle", () => {
  run({ "bundle/chunks/c.js": "renamed() {}\n", "modes/interactive.js": METHOD }, (result) => {
    assert.equal(result.status, 1);
    assert.match(String(result.stderr), /no bundle updateTerminalTitle/);
  });
});
