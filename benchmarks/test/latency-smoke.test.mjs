// Live smoke of the R4 latency harness (KAI-117): one session, three samples per metric,
// through a real PTY host and kairosd. Runs only when KAIROS_PTY_BIN names a host binary,
// like the kairosd host tests. Its numbers are never evidence; the night run is.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { validateResult } from "../result-schema/validate.mjs";
import { METRICS } from "../latency/lib.mjs";

const RUN = fileURLToPath(new URL("../latency/run.mjs", import.meta.url));
const HOST_BIN = process.env.KAIROS_PTY_BIN;
const skip = HOST_BIN ? false : "needs a PTY host binary in KAIROS_PTY_BIN";

test("run.mjs --sessions 1 --samples 3 writes a valid latency result and leaves no process or folder behind", { skip, timeout: 180_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "latency-smoke-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "result.json");
  const before = new Set(readdirSync("/tmp").filter((name) => name.startsWith("kr4lat-")));
  const child = spawn(process.execPath, [RUN, "--sessions", "1", "--samples", "3", "--batches", "1", "--out", out], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, KAIROS_PTY_BIN: HOST_BIN } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const code = await new Promise((resolve) => child.once("exit", (c, s) => resolve(c ?? s)));
  assert.equal(code, 0, stderr);
  assert.ok(existsSync(out), stdout);
  const result = JSON.parse(readFileSync(out, "utf8"));
  const { valid, errors } = validateResult(result);
  assert.ok(valid, errors.join("\n"));
  assert.equal(result.suite, "latency");
  assert.deepEqual(result.measurements.map((m) => m.name), METRICS);
  for (const m of result.measurements) {
    assert.equal(m.samples.length, 3);
    assert.equal(m.labels.disposition, "proxy");
    assert.equal(m.labels.sessions, "1");
    assert.ok(m.samples.every((v) => Number.isFinite(v)));
  }
  for (const m of result.measurements.filter((m) => m.name !== "event_to_display")) {
    assert.ok(m.samples.every((v) => v > 0), `${m.name} spans are positive`);
  }
  assert.match(stdout, /input_to_echo +n= +3 +p50/);
  const left = readdirSync("/tmp").filter((name) => name.startsWith("kr4lat-") && !before.has(name));
  assert.deepEqual(left, [], "the temporary support root is removed");
});
