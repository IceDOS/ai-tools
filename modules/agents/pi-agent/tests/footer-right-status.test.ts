import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const patcher = new URL("../patches/pi-footer-right-status.mjs", import.meta.url).pathname;

// The two shapes the patch rewrites, each wrapped in a function the tests can call. The ESM
// core builds the array in its own statement; the bundle keeps it in one minified chain.
const ESM = `export function statusLine(extensionStatuses, width, { sanitizeStatusText, visibleWidth, truncateToWidth }, rightSide) {
    const theme = { fg: (_colour, text) => text };
    const sortedStatuses = Array.from(extensionStatuses.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, text]) => sanitizeStatusText(text));
    const statusLine = sortedStatuses.join(" ");
    return truncateToWidth(statusLine, width, "...");
}
`;
const BUNDLE = `export function statusLine(extensionStatuses,width,{sanitizeStatusText,visibleWidth,truncateToWidth},rightSide){const theme={fg:(_c,t)=>t};if(extensionStatuses.size>0){let statusLine=Array.from(extensionStatuses.entries()).sort(([a],[b])=>a.localeCompare(b)).map(([,text])=>sanitizeStatusText(text)).join(" ");return truncateToWidth(statusLine,width,"...")}}
`;

// ANSI-free fixtures, so their width is their length.
const helpers = {
  sanitizeStatusText: (text: string) => text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim(),
  visibleWidth: (text: string) => text.length,
  truncateToWidth: (text: string, width: number, ellipsis: string) =>
    text.length <= width ? text : text.slice(0, Math.max(0, width - ellipsis.length)) + ellipsis,
};

const STATUSES = new Map([
  ["live-context", "clm 238k"],
  ["ponytail", "ponytail: FULL"],
  ["vpn", "vpn tunnel AD#35 AD 134.82.75.167"],
]);

function dist(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "pi-footer-patch-"));
  writeFileSync(join(dir, "package.json"), '{"type": "module"}');
  for (const [name, body] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, body);
  }
  return dir;
}

const run = (dir: string) => spawnSync("node", [patcher, dir], { encoding: "utf8" });

// Renders the patched fixture, restoring PI_STATUS_RIGHT afterwards.
async function render(
  dir: string,
  file: string,
  pinned: string | undefined,
  width: number,
  extra?: Record<string, string>,
) {
  const previous = process.env.PI_STATUS_RIGHT;
  try {
    if (pinned === undefined) delete process.env.PI_STATUS_RIGHT;
    else process.env.PI_STATUS_RIGHT = pinned;
    const url = `${pathToFileURL(join(dir, file)).href}?v=${Math.random()}`;
    const { statusLine } = await import(url);
    return statusLine(new Map([...STATUSES, ...Object.entries(extra ?? {})]), width, helpers) as string;
  } finally {
    if (previous === undefined) delete process.env.PI_STATUS_RIGHT;
    else process.env.PI_STATUS_RIGHT = previous;
  }
}

test("pins the named status to the right edge in the ESM core and the bundle", async () => {
  const dir = dist({ "modes/interactive/components/footer.js": ESM, "bundle/chunks/c.js": BUNDLE });
  try {
    assert.equal(run(dir).status, 0);
    for (const file of ["modes/interactive/components/footer.js", "bundle/chunks/c.js"]) {
      assert.ok(readFileSync(join(dir, file), "utf8").includes("PI_STATUS_RIGHT"), file);
      const line = await render(dir, file, "vpn", 60);
      assert.equal(line.length, 60, file);
      assert.ok(line.startsWith("238k • ponytail: FULL"), `${file}: ${line}`);
      assert.ok(line.endsWith("vpn tunnel AD#35 AD 134.82.75.167"), `${file}: ${line}`);
      assert.ok(line.includes("    "), `${file}: the gap grows to push the row right`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pins the model before the tunnel, model first by key order", async () => {
  const dir = dist({ "modes/interactive/components/footer.js": ESM, "bundle/chunks/c.js": BUNDLE });
  const model = { model: "deepseek-v4.1-flash-free • max" };
  try {
    assert.equal(run(dir).status, 0);
    for (const file of ["modes/interactive/components/footer.js", "bundle/chunks/c.js"]) {
      // cost-footer sets the "model" status and names it in PI_STATUS_RIGHT, so the right edge
      // reads model • tunnel and the stats row keeps only left-hand statuses.
      const line = await render(dir, file, "model,vpn", 110, model);
      assert.equal(line.length, 110, file);
      assert.ok(line.startsWith("238k • ponytail: FULL"), `${file}: ${line}`);
      assert.ok(
        line.endsWith("deepseek-v4.1-flash-free • max • vpn tunnel AD#35 AD 134.82.75.167"),
        `${file}: ${line}`,
      );
      const unpinned = await render(dir, file, undefined, 110, model);
      assert.equal(
        unpinned,
        "238k • deepseek-v4.1-flash-free • max • ponytail: FULL • vpn tunnel AD#35 AD 134.82.75.167",
        file,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unnamed status is split by the model row's dot", async () => {
  const dir = dist({ "bundle/chunks/c.js": BUNDLE });
  try {
    assert.equal(run(dir).status, 0);
    const line = await render(dir, "bundle/chunks/c.js", undefined, 60);
    assert.equal(line, "238k • ponytail: FULL • vpn tunnel AD#35 AD 134.82.75.167");
    assert.equal(await render(dir, "bundle/chunks/c.js", "other", 60), line);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a line with no room falls back to the truncated join", async () => {
  const dir = dist({ "bundle/chunks/c.js": BUNDLE });
  try {
    assert.equal(run(dir).status, 0);
    const line = await render(dir, "bundle/chunks/c.js", "vpn", 30);
    assert.equal(line.length, 30);
    assert.ok(line.endsWith("..."), line);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("is idempotent", () => {
  const dir = dist({ "bundle/chunks/c.js": BUNDLE });
  try {
    assert.equal(run(dir).status, 0);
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
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no bundle status line patched/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails when only the ESM core matches, since the CLI runs the bundle", () => {
  const dir = dist({ "modes/interactive/components/footer.js": ESM });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no bundle status line patched/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails when one file holds two bundled status lines", () => {
  const dir = dist({ "bundle/chunks/c.js": `${BUNDLE}${BUNDLE}` });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /2 bundled footer status lines/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shortens clm and hides default rlm before joining", async () => {
  const dir = dist({ "bundle/chunks/c.js": BUNDLE });
  const prev = process.env.PI_RLM_AUTOLOAD;
  try {
    assert.equal(run(dir).status, 0);
    const { statusLine } = await import(`${pathToFileURL(join(dir, "bundle/chunks/c.js")).href}?v=${Math.random()}`);
    const line = (statuses: [string, string][]) => statusLine(new Map(statuses), 80, helpers) as string;
    process.env.PI_RLM_AUTOLOAD = "1";
    assert.equal(line([["live-context", "clm 83.6k / 262.1k · r0"], ["pi-rlm", "rlm"], ["relay", "⇄ f7286"]]), "84k/262k • ⇄ f7286");
    assert.equal(line([["live-context", "clm 17k / 262.1k · r3"], ["pi-rlm", "rlm d1"]]), "17k/262k • r3 • rlm d1");
    assert.equal(line([["live-context", "clm off · r0"]]), "clm off");
    process.env.PI_RLM_AUTOLOAD = "0";
    assert.equal(line([["pi-rlm", "rlm"]]), "rlm");
  } finally {
    if (prev === undefined) delete process.env.PI_RLM_AUTOLOAD;
    else process.env.PI_RLM_AUTOLOAD = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
