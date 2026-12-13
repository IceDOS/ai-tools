import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const patcher = new URL("../patches/pi-footer-stats.mjs", import.meta.url).pathname;

// The two shapes the patch rewrites, each wrapped in a function the tests can call. The ESM core
// writes the stats assembly as statements; the bundle keeps it in one minified chain.
const ESM = `export class Footer {
  constructor(opts) {
    this.opts = opts;
    this.autoCompactEnabled = opts.autoCompactEnabled;
    this.footerData = opts.footerData;
  }
  render(width) {
    const { usageTotals, contextUsage, pwd, theme, formatTokens, truncateToWidth } = this.opts;
    const contextWindow = contextUsage.contextWindow;
    const contextPercent = contextUsage.percent !== null ? contextUsage.percent.toFixed(1) : "?";
    const statsParts = [];
    if (usageTotals.input)
        statsParts.push(\`↑\${formatTokens(usageTotals.input)}\`);
    if (usageTotals.output)
        statsParts.push(\`↓\${formatTokens(usageTotals.output)}\`);
    if (usageTotals.cacheRead)
        statsParts.push(\`R\${formatTokens(usageTotals.cacheRead)}\`);
    let contextPercentStr;
    const autoIndicator = this.autoCompactEnabled ? " (auto)" : "";
    const contextPercentDisplay = \`\${contextPercent}%/\${formatTokens(contextWindow)}\${autoIndicator}\`;
    contextPercentStr = contextPercentDisplay;
    statsParts.push(contextPercentStr);
    const statsLeft = statsParts.join(" ");
    const dimStatsLeft = theme.fg("dim", statsLeft);
    const dimRemainder = "";
    const pwdLine = truncateToWidth(theme.fg("dim", pwd), width, theme.fg("dim", "..."));
    const lines = [pwdLine, dimStatsLeft + dimRemainder];
    return lines;
  }
}
export function footer(opts) {
  return new Footer(opts).render(opts.width);
}
`;
const BUNDLE = `export class Footer{constructor(o){this.o=o,this.autoCompactEnabled=o.autoCompactEnabled,this.footerData=o.footerData}render(width){let {usageTotals,contextUsage,pwd,theme,formatTokens,truncateToWidth}=this.o,contextWindow=contextUsage.contextWindow,contextPercent=contextUsage.percent!==null?contextUsage.percent.toFixed(1):"?",statsParts=[],contextPercentStr,autoIndicator=this.autoCompactEnabled?" (auto)":"",contextPercentDisplay=\`\${contextPercent}%/\${formatTokens(contextWindow)}\${autoIndicator}\`,statsLeft,dimStatsLeft,dimRemainder,lines;usageTotals.input&&statsParts.push(\`\\u2191\${formatTokens(usageTotals.input)}\`),usageTotals.output&&statsParts.push(\`\\u2193\${formatTokens(usageTotals.output)}\`),usageTotals.cacheRead&&statsParts.push(\`R\${formatTokens(usageTotals.cacheRead)}\`);contextPercentStr=contextPercentDisplay,statsParts.push(contextPercentStr),statsLeft=statsParts.join(" "),dimStatsLeft=theme.fg("dim",statsLeft),dimRemainder="",lines=[truncateToWidth(theme.fg("dim",pwd),width,theme.fg("dim","...")),dimStatsLeft+dimRemainder];return lines}}
export function footer(o){return new Footer(o).render(o.width)}
`;

// ANSI-free stubs, so a fixture's output is its plain text.
const theme = { fg: (_colour: string, text: string) => text };
const formatTokens = (n: number) =>
  n < 1000 ? String(n) : n < 10_000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;
const truncateToWidth = (text: string, width: number, ellipsis: string) =>
  text.length <= width ? text : text.slice(0, Math.max(0, width - ellipsis.length)) + ellipsis;

const USAGE = { input: 24000, output: 486, cacheRead: 23000, cacheWrite: 0 };
const CONTEXT = { percent: 9.2, contextWindow: 262144 };

function dist(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "pi-footer-stats-"));
  writeFileSync(join(dir, "package.json"), '{"type": "module"}');
  for (const [name, body] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, body);
  }
  return dir;
}

const run = (dir: string) => spawnSync("node", [patcher, dir], { encoding: "utf8" });

async function render(
  dir: string,
  file: string,
  statuses: Map<string, string> = new Map(),
  autoCompactEnabled = true,
) {
  const url = `${pathToFileURL(join(dir, file)).href}?v=${Math.random()}`;
  const { footer } = await import(url);
  return footer({
    usageTotals: USAGE,
    contextUsage: CONTEXT,
    pwd: "~/Projects/icedos",
    footerData: { getExtensionStatuses: () => statuses },
    autoCompactEnabled,
    theme,
    formatTokens,
    truncateToWidth,
    width: 80,
  }) as string[];
}

test("drops the whole stats row in both shapes", async () => {
  const dir = dist({ "modes/interactive/components/footer.js": ESM, "bundle/chunks/c.js": BUNDLE });
  try {
    assert.equal(run(dir).status, 0);
    for (const file of ["modes/interactive/components/footer.js", "bundle/chunks/c.js"]) {
      assert.ok(readFileSync(join(dir, file), "utf8").includes("pi-footer-stats.mjs"), file);
      // The model cell was the row's last content and now lives on the cost footer's first row,
      // so nothing is left to draw: the footer is the status line or nothing at all.
      for (const statuses of [new Map(), new Map([["clm", "clm 17k / 262.1k"]])]) {
        assert.deepEqual(await render(dir, file, statuses), [], file);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("never draws the (auto) marker, with auto compaction on or off", async () => {
  const dir = dist({ "bundle/chunks/c.js": BUNDLE });
  try {
    assert.equal(run(dir).status, 0);
    assert.deepEqual(await render(dir, "bundle/chunks/c.js", new Map(), true), []);
    assert.deepEqual(await render(dir, "bundle/chunks/c.js", new Map(), false), []);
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
  const dir = dist({ "bundle/chunks/c.js": "export const footer = () => [];\n" });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no bundle footer patched/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails when only the ESM core matches, since the CLI runs the bundle", () => {
  const dir = dist({ "modes/interactive/components/footer.js": ESM });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no bundle footer patched/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails when one file holds both shapes", () => {
  const dir = dist({ "bundle/chunks/c.js": `${ESM}\n${BUNDLE}` });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /matches both shapes/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails on drift instead of patching half a footer", () => {
  const dropped = "usageTotals.input&&statsParts.push(`\\u2191${formatTokens(usageTotals.input)}`),";
  const drifted = BUNDLE.replace(dropped, "");
  assert.notEqual(drifted, BUNDLE);
  const dir = dist({ "bundle/chunks/c.js": drifted });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /unexpected footer: token totals x0, context percent x1, stats row x1/);
    assert.equal(readFileSync(join(dir, "bundle/chunks/c.js"), "utf8"), drifted);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
