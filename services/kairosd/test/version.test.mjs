import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HANG_LIMIT_MS = 120_000;

test("kairosd --version prints its version and exits", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const main = fileURLToPath(new URL("../dist/main.js", import.meta.url));
  // The timeout only catches a hang. A 10 s limit once killed a correct run
  // under machine load near 190 (status null after 12.9 s), so it is generous,
  // and a kill is reported as a kill rather than as a wrong exit status.
  const started = performance.now();
  const run = spawnSync(process.execPath, [main, "--version"], { encoding: "utf8", timeout: HANG_LIMIT_MS });
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  assert.equal(run.signal, null, `killed by ${run.signal} after ${seconds}s (hang limit ${HANG_LIMIT_MS / 1000}s)`);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), `kairosd ${manifest.version}`);
});
