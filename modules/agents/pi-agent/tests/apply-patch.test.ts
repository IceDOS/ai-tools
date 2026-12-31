import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = new URL("../lib/apply-patch.sh", import.meta.url).pathname;
const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
const PATCH = `--- package/a.ts
+++ package/a.ts
@@ -1,3 +1,4 @@
+// marker v1
 line 0
 line 1
 line 2
@@ -28,3 +29,3 @@
 line 27
-line 28
+LINE 28
 line 29
`;

function run(source: string) {
  const dir = mkdtempSync(join(tmpdir(), "apply-patch-"));
  try {
    mkdirSync(join(dir, "pkg"));
    writeFileSync(join(dir, "pkg/a.ts"), source);
    writeFileSync(join(dir, "p.patch"), PATCH);
    const r = spawnSync("bash", [script, "patch", join(dir, "pkg"), "p.patch", join(dir, "p.patch")], { encoding: "utf8" });
    return { ...r, after: readFileSync(join(dir, "pkg/a.ts"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("applies every hunk and keeps stdout clean for pi -p", () => {
  const r = run(lines.join("\n") + "\n");
  assert.match(r.after, /marker v1[\s\S]*LINE 28/);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "");
});

test("one drifted hunk leaves the file untouched and warns", () => {
  const source = lines.join("\n").replace("line 28", "changed upstream") + "\n";
  const r = run(source);
  assert.equal(r.after, source);
  assert.match(r.stderr, /warning: failed to apply p\.patch/);
});

test("pi-rlm-mode.patch carries the wrapper's marker and every older one since v4", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const wanted = Number(read("../icedos.nix").match(/grep -q "pi-rlm-mode\.patch v(\d+)"/)?.[1]);
  const markers = [...read("../patches/pi-rlm-mode.patch").matchAll(/^\+.*pi-rlm-mode\.patch v(\d+)\b/gm)].map((m) => Number(m[1]));
  assert.ok(wanted >= 5);
  assert.deepEqual(markers.sort((a, b) => a - b), Array.from({ length: wanted - 3 }, (_, i) => i + 4));
});
