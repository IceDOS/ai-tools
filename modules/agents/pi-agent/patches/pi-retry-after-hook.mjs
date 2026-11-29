// Restarts pi's auto-retry budget when an extension rewrote a message_end message, so a
// rate-limit hook that rotates the network is not capped by pi's 3 retries.
// The status line then counts every try ("Retrying (7)") instead of showing 1/3 again, and the
// errors the hook rewrote ("rate limit: ...") stay out of the chat, so a retry loop reads as one turn.

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";

// The message_end branch of _emitExtensionEvent, in both the ESM core and the bundled CLI.
const CALL = /this\._replaceMessageInPlace\(event\.message,\s*normalized\)\s*;?/g;
// pi's own resets (success, give-up, cancel); `===` comparisons do not match.
const RESET = /this\._retryAttempt\s*=\s*0(?![\d.])/g;
const EMIT = /attempt:\s*this\._retryAttempt,(\s*)maxAttempts:\s*settings\.maxRetries/g;
const STATUS = "Retrying (${attempt}/${maxAttempts})";
// AssistantMessageComponent's error line; the prefix is rate-limit-hook.ts's rewritten errorMessage.
const ERROR_LINE = /(message\.stopReason\s*===\s*"error")(\)\s*\{\s*(?:const|let)\s+errorMsg\s*=)/g;
const MARKER = `// patched: an extension rewrote this message, so the retry budget restarts; see pi-agent/icedos.nix`;

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return path.endsWith(".js") ? [path] : [];
  });
}

const fail = (message) => {
  console.error(`pi-retry-after-hook: ${message}`);
  process.exit(1);
};

// The CLI runs the bundle, so a patch that only reached the ESM core would change nothing.
const isBundle = (file) => file.includes(`${sep}bundle${sep}`);

let patched = 0;
let bundleCall = false;
let bundleStatus = false;
let bundleError = false;
for (const file of files(process.argv[2])) {
  let text = readFileSync(file, "utf8");
  if (text.includes(MARKER)) {
    if (isBundle(file)) bundleCall = bundleStatus = bundleError = true;
    continue;
  }
  const calls = (text.match(CALL) ?? []).length;
  const hasStatus = text.includes(STATUS);
  const errorLines = (text.match(ERROR_LINE) ?? []).length;
  if (calls === 0 && !hasStatus && errorLines === 0) continue;
  if (errorLines > 1) fail(`${file} has ${errorLines} assistant error lines`);
  if (calls > 1) fail(`${file} has ${calls} message_end replacements`);
  if (calls === 1) {
    const emits = (text.match(EMIT) ?? []).length;
    if (emits !== 1) fail(`${file} has ${emits} auto_retry_start attempt fields`);
    // Undefined _hookRetries means no hook rotated during this retry streak.
    text = text
      .replace(RESET, "(this._retryAttempt = 0, this._hookRetries = void 0)")
      .replace(
        CALL,
        (call) =>
          `${call.trimEnd().replace(/;$/, "")}; this._hookRetries = (this._hookRetries ?? 0) + this._retryAttempt; this._retryAttempt = 0;`,
      )
      // maxAttempts 0 means uncapped.
      .replace(
        EMIT,
        (_, gap) =>
          `attempt: this._retryAttempt + (this._hookRetries ?? 0),${gap}maxAttempts: this._hookRetries === void 0 ? settings.maxRetries : 0`,
      );
    if (isBundle(file)) bundleCall = true;
  }
  if (hasStatus) {
    text = text.replace(STATUS, "Retrying (${maxAttempts ? `${attempt}/${maxAttempts}` : attempt})");
    if (isBundle(file)) bundleStatus = true;
  }
  if (errorLines === 1) {
    text = text.replace(ERROR_LINE, '$1 && !message.errorMessage?.startsWith("rate limit: ")$2');
    if (isBundle(file)) bundleError = true;
  }
  writeFileSync(file, `${text}\n${MARKER}\n`);
  patched++;
}

if (!bundleCall) fail(`no bundle copy patched under ${process.argv[2]}`);
if (!bundleStatus) fail(`no bundle retry status line under ${process.argv[2]}`);
if (!bundleError) fail(`no bundle assistant error line under ${process.argv[2]}`);
console.log(`pi-retry-after-hook: patched ${patched} file(s)`);
