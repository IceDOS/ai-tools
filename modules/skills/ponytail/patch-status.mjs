// The pi status line repeats what its two icons already say, and at the default level it says
// nothing new at all: show "○ 🐴 🌿" only off the default level, and never the words.
import { readFileSync, writeFileSync } from "node:fs";

const OLD = 'c.ui.setStatus("ponytail", indicator + " 🐴 " + theme.fg("muted", "ponytail: ") + theme.fg("text", icon + " " + label))';
const NEW = 'c.ui.setStatus("ponytail", currentMode === configuredDefaultMode ? undefined : indicator + " 🐴 " + theme.fg("text", icon))';

const file = process.argv[2];
if (!file) {
  console.error("ponytail-status: usage: patch-status.mjs <pi-extension/index.js>");
  process.exit(1);
}
const text = readFileSync(file, "utf8");
const count = text.split(OLD).length - 1;
if (count !== 1) {
  console.error(`ponytail-status: ${file} holds the status line ${count} times`);
  process.exit(1);
}
writeFileSync(file, text.replace(OLD, NEW));
console.log(`ponytail-status: trimmed ${file}`);
