// M3-C22 / KAI-007 R1: the public types name no @xterm/* type. Every
// declaration reachable from the package entry is checked for type imports.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../../../packages/terminal-state/dist/", import.meta.url));

function reachable(entry) {
  const seen = new Set();
  const queue = [join(dist, entry)];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/(?:from|import\()\s*["'](\.[^"']+)["']/g)) {
      queue.push(join(dirname(file), m[1].replace(/\.js$/, ".d.ts")));
    }
  }
  return [...seen];
}

test("the public entry's declarations import no @xterm/* type", () => {
  const files = reachable("index.d.ts");
  assert.ok(files.length >= 3, `walked ${files.length} declaration files`);
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /(?:from|import\()\s*["']@xterm\//, `${file} imports an @xterm type`);
  }
});
