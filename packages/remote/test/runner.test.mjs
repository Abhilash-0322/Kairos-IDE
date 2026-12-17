// The production Runner against real child processes (node itself stands in for the CLI): output,
// exit codes, the added env, a timeout kill, and a missing binary, none of which may throw.
import assert from "node:assert/strict";
import { test } from "node:test";
import { nodeRunner } from "@kairos/remote";

const NODE = process.execPath;

test("captures stdout, stderr, and the exit code, with opts.env added to the parent env", async () => {
  const script = "process.stdout.write(process.env.TAILSCALE_BE_CLI + ':' + (process.env.PATH ? 'path' : 'nopath')); process.stderr.write('warn'); process.exit(3)";
  assert.deepEqual(await nodeRunner(NODE, ["-e", script], { timeoutMs: 10_000, env: { TAILSCALE_BE_CLI: "1" } }), { code: 3, stdout: "1:path", stderr: "warn", timedOut: false });
});

test("a child past its timeout is killed and reported as timed out", async () => {
  const started = Date.now();
  const result = await nodeRunner(NODE, ["-e", "setTimeout(() => {}, 60_000)"], { timeoutMs: 200 });
  assert.equal(result.timedOut, true);
  assert.equal(result.code, null);
  assert.ok(Date.now() - started < 10_000);
});

test("a missing binary resolves with code null and the spawn error", async () => {
  const result = await nodeRunner("/nonexistent/tailscale", ["version"], { timeoutMs: 1_000 });
  assert.equal(result.code, null);
  assert.equal(result.timedOut, false);
  assert.match(result.stderr, /ENOENT/);
});
