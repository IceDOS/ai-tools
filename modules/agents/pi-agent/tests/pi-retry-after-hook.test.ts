import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const patcher = new URL("../patches/pi-retry-after-hook.mjs", import.meta.url).pathname;
const CALL = "this._replaceMessageInPlace(event.message, normalized);";
const EMIT = "emit({ attempt: this._retryAttempt, maxAttempts: settings.maxRetries });";
const RESET = "this._retryAttempt = 0;";
const STATUS = "const m = `Retrying (${attempt}/${maxAttempts}) in ${s}s`;";
const SESSION = `${RESET}\n${CALL}\n${EMIT}\n`;
const ERROR = 'if (message.stopReason === "error") { const errorMsg = message.errorMessage || "Unknown error"; }';

function dist(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "pi-patch-"));
  for (const [name, body] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, body);
  }
  return dir;
}

const run = (dir: string) => spawnSync("node", [patcher, dir], { encoding: "utf8" });

test("patches the bundle copy and the ESM core, and is idempotent", () => {
  const dir = dist({
    "bundle/chunks/c.js": `${SESSION}${STATUS}\n${ERROR}\n`,
    "core/agent-session.js": SESSION,
    "modes/status-indicator.js": `${STATUS}\n`,
    "modes/assistant-message.js": `${ERROR}\n`,
  });
  try {
    assert.equal(run(dir).status, 0);
    for (const file of ["bundle/chunks/c.js", "core/agent-session.js"]) {
      const text = readFileSync(join(dir, file), "utf8");
      assert.ok(text.includes("(this._retryAttempt = 0, this._hookRetries = void 0)"), file);
      assert.ok(text.includes(`${CALL} this._hookRetries = (this._hookRetries ?? 0) + this._retryAttempt; ${RESET}`), file);
      assert.ok(text.includes("attempt: this._retryAttempt + (this._hookRetries ?? 0)"), file);
      assert.ok(text.includes("patched:"), file);
    }
    for (const file of ["bundle/chunks/c.js", "modes/status-indicator.js"]) {
      assert.ok(readFileSync(join(dir, file), "utf8").includes("Retrying (${maxAttempts ? `${attempt}/${maxAttempts}` : attempt})"), file);
    }
    for (const file of ["bundle/chunks/c.js", "modes/assistant-message.js"]) {
      assert.ok(readFileSync(join(dir, file), "utf8").includes('"error" && !message.errorMessage?.startsWith("rate limit: "))'), file);
    }
    const before = readFileSync(join(dir, "bundle/chunks/c.js"), "utf8");
    assert.equal(run(dir).status, 0);
    assert.equal(readFileSync(join(dir, "bundle/chunks/c.js"), "utf8"), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails when nothing matches", () => {
  const dir = dist({ "bundle/chunks/c.js": "nothing here" });
  try {
    assert.equal(run(dir).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails when only the ESM core matches", () => {
  const dir = dist({ "core/agent-session.js": SESSION });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no bundle copy/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails when one file holds two replacements", () => {
  const dir = dist({ "bundle/chunks/c.js": `${CALL} ${CALL} ${EMIT}` });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /2 message_end replacements/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("fails when pi no longer emits the retry attempt the way the patch expects", () => {
  const dir = dist({ "bundle/chunks/c.js": `${CALL}\n${STATUS}\n${ERROR}\n` });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /0 auto_retry_start attempt fields/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails when the bundle has no retry status line", () => {
  const dir = dist({ "bundle/chunks/c.js": SESSION });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no bundle retry status line/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("fails when the bundle has no assistant error line", () => {
  const dir = dist({ "bundle/chunks/c.js": `${SESSION}${STATUS}\n` });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no bundle assistant error line/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
