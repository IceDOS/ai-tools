// Drops the footer rows the cost footer now owns: the cwd row, the ↑in/↓out token parts, the
// context percentage cell and the (auto) marker (auto compaction is always on, so it says
// nothing). The stats row goes entirely: what is left of it is the model cell, and that now sits
// on the cost footer's first row (extensions/widget-rows.ts), while the pinned statuses own the
// status row (patches/pi-footer-right-status.mjs).

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";

const MARKER = `// cwd and token totals live in the cost footer from here; see pi-agent/patches/pi-footer-stats.mjs`;

// Three edits per shape. The ESM core writes them as statements; the bundle keeps the whole
// render in one comma chain, so its replacements have to stay expressions.
const EDITS = {
  esm: [
    {
      what: "token totals",
      re: /[ \t]*if \(usageTotals\.input\)\s*statsParts\.push\(`↑\$\{formatTokens\(usageTotals\.input\)\}`\);\s*if \(usageTotals\.output\)\s*statsParts\.push\(`↓\$\{formatTokens\(usageTotals\.output\)\}`\);\s*\n/,
      to: "",
    },
    {
      what: "context percent",
      re: /statsParts\.push\(contextPercentStr\);/,
      to: "",
    },
    {
      what: "stats row",
      re: /const lines = \[pwdLine, dimStatsLeft \+ dimRemainder\];/,
      to: "const lines = [];",
    },
  ],
  bundle: [
    {
      what: "token totals",
      re: /usageTotals\.input&&statsParts\.push\(`(?:↑|\\u2191)\$\{formatTokens\(usageTotals\.input\)\}`\),usageTotals\.output&&statsParts\.push\(`(?:↓|\\u2193)\$\{formatTokens\(usageTotals\.output\)\}`\),/,
      to: "",
    },
    {
      what: "context percent",
      re: /statsParts\.push\(contextPercentStr\),/,
      to: "",
    },
    {
      what: "stats row",
      re: /lines=\[truncateToWidth\(theme\.fg\("dim",pwd\),width,theme\.fg\("dim","\.\.\."\)\),dimStatsLeft\+dimRemainder\]/,
      to: "lines=[]",
    },
  ],
};

const files = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return path.endsWith(".js") ? [path] : [];
  });

const fail = (message) => {
  console.error(`pi-footer-stats: ${message}`);
  process.exit(1);
};

// The CLI runs the bundle, so a patch that only reached the ESM core would change nothing.
const isBundle = (file) => file.includes(`${sep}bundle${sep}`);

const occurrences = (text, re) => (text.match(new RegExp(re.source, `${re.flags.replace("g", "")}g`)) ?? []).length;

let patched = 0;
let bundle = false;
for (const file of files(process.argv[2])) {
  const text = readFileSync(file, "utf8");
  if (text.includes(MARKER)) {
    if (isBundle(file)) bundle = true;
    continue;
  }
  const counts = Object.fromEntries(
    Object.entries(EDITS).map(([shape, edits]) => [shape, edits.map((edit) => occurrences(text, edit.re))]),
  );
  const full = Object.keys(counts).filter((shape) => counts[shape].every((n) => n === 1));
  const partial = Object.keys(counts).filter((shape) => counts[shape].some((n) => n > 0) && !full.includes(shape));
  if (partial.length > 0) {
    const shape = partial[0];
    fail(`${file} holds an unexpected footer: ${EDITS[shape].map((edit, i) => `${edit.what} x${counts[shape][i]}`).join(", ")}`);
  }
  if (full.length === 0) continue;
  if (full.length > 1) fail(`${file} matches both shapes`);
  const shape = full[0];
  let out = text;
  for (const edit of EDITS[shape]) out = out.replace(edit.re, edit.to);
  writeFileSync(file, `${out}\n${MARKER}\n`);
  if (isBundle(file)) bundle = true;
  patched++;
}

if (!bundle) fail(`no bundle footer patched under ${process.argv[2]}`);
console.log(`pi-footer-stats: patched ${patched} file(s)`);
