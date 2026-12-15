// Pins the statuses named in PI_STATUS_RIGHT (comma-separated keys) to the right edge of
// pi's footer status line, so a row like "deepseek-v4.1-flash-free • max • vpn tunnel ..." lines
// up instead of trailing the last left-hand status. The cost footer sets the "model" status and
// names it here (extensions/cost-footer), so the model rides this row rather than a widget row
// of its own.

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";

// The ESM core builds the array in its own statement, the bundle in one chain; both end in
// the same join and hand the string to the push below, which this patch leaves alone.
const ESM =
  /const\s+sortedStatuses\s*=\s*Array\.from\(extensionStatuses\.entries\(\)\)[\s\S]{0,500}?const\s+statusLine\s*=\s*sortedStatuses\.join\(" "\)/g;
const BUNDLE =
  /(?:let|const|var)\s+statusLine\s*=\s*Array\.from\(extensionStatuses\.entries\(\)\)[\s\S]{0,500}?\.join\(" "\)/g;
// The push truncates to the width, which the padded line already fills exactly.
const BODY = `(() => {
        const pinned = new Set(String(process.env.PI_STATUS_RIGHT ?? "").split(",").map((key) => key.trim()).filter(Boolean));
        // Default-state statuses say nothing: pi-clm's "live-context" ("clm 83.6k / 262.1k · r0") reads "84k/262k",
        // and plain "rlm" goes when RLM mode is on by default.
        const short = (key, s) =>
          key === "live-context"
            ? s.replace(/ · r0$/, "").replace(" · ", " " + theme.fg("dim", "•") + " ").replace(/^clm (?=\\d)/, "").replace(" / ", "/").replace(/(\\d+\\.\\d+)k/g, (_, n) => Math.round(Number(n)) + "k")
            : key === "pi-rlm" && s === "rlm" && process.env.PI_RLM_AUTOLOAD === "1" ? "" : s;
        const rows = Array.from(extensionStatuses.entries()).sort(([a], [b]) => a.localeCompare(b));
        const text = (pin) => rows.filter(([key]) => pinned.has(key) === pin).map(([key, status]) => sanitizeStatusText(short(key, String(status ?? "")))).filter(Boolean).join(" " + theme.fg("dim", "•") + " ");
        const left = text(false);
        // Pinned statuses only, in key order: the model cell, then the tunnel.
        const right = text(true);
        const gap = width - visibleWidth(left) - visibleWidth(right);
        return right && left && gap >= 1 ? left + " ".repeat(gap) + right : [left, right].filter(Boolean).join(" ");
      })()`;
const MARKER = `// statuses named in PI_STATUS_RIGHT are pinned right here; see pi-agent/patches/pi-footer-right-status.mjs`;

const files = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return path.endsWith(".js") ? [path] : [];
  });

const fail = (message) => {
  console.error(`pi-footer-right-status: ${message}`);
  process.exit(1);
};

// The CLI runs the bundle, so a patch that only reached the ESM core would change nothing.
const isBundle = (file) => file.includes(`${sep}bundle${sep}`);

let patched = 0;
let bundle = false;
for (const file of files(process.argv[2])) {
  const text = readFileSync(file, "utf8");
  if (text.includes(MARKER)) {
    if (isBundle(file)) bundle = true;
    continue;
  }
  const esm = (text.match(ESM) ?? []).length;
  const min = (text.match(BUNDLE) ?? []).length;
  if (esm + min === 0) continue;
  if (esm > 1) fail(`${file} holds ${esm} footer status lines`);
  if (min > 1) fail(`${file} holds ${min} bundled footer status lines`);
  if (esm === 1 && min === 1) fail(`${file} matches both shapes`);
  const out =
    esm === 1
      ? text.replace(ESM, `const statusLine = ${BODY}`)
      : text.replace(BUNDLE, `let statusLine = ${BODY}`);
  writeFileSync(file, `${out}\n${MARKER}\n`);
  if (isBundle(file)) bundle = true;
  patched++;
}

if (!bundle) fail(`no bundle status line patched under ${process.argv[2]}`);
console.log(`pi-footer-right-status: patched ${patched} file(s)`);
