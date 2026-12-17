import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { packageName } from "@kairos/terminal-state";

test("@kairos/terminal-state resolves through its export map to its built output", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(packageName, manifest.name);
});
