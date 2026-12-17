// HO: host-level rules: thread guard, log hygiene, and an idle host staying up (M2 sections 3, 6.1, 8.4).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { assertClean, baseEnv, spawnChild, startHost, uuid, NODE, CHILD, REPO, mark } from "../../pty/lib/harness.mjs";
import { alive } from "../../pty/lib/proc.mjs";

describe("host", () => {
  let host;
  before(async () => {
    host = await startHost({ model: "none" });
  });
  after(() => host.stop());

  test("HO-01 [M2 §8.4, M2-C19] the host logs its PTY thread guard and never a violation", async () => {
    const c = await host.connect();
    const kid = await spawnChild(c, "echo");
    await c.waitOutput(kid.key, "READY;");
    c.input(kid.key, 1, 1, "x");
    await c.request("pty.resize", { ...kid.key, cols: 90, rows: 30, lease_gen: 1 });
    await c.request("pty.terminate", { ...kid.key, grace_ms: 0 });
    await c.waitExit(kid.key);
    const lines = host.log().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const guard = lines.find((line) => line.event === "pty_thread_guard");
    assert.ok(guard, "M2-C19: every host logs pty_thread_guard (GATES.md G15)");
    assert.equal(typeof guard.enabled, "boolean");
    assert.deepEqual(lines.filter((line) => line.event === "pty_thread_violation"), [], "M2-C19: zero violations");
    await c.close();
  });

  test("HO-02 [M2 §3 logging] the log never holds argv values, environment values, or terminal bytes", async () => {
    const c = await host.connect();
    const canary = `CANARY${uuid().replace(/-/g, "")}`;
    const key = { session_id: uuid(), runtime_epoch: 1 };
    const env = baseEnv(REPO, { SECRET_TOKEN: `${canary}-env` });
    await c.request("pty.spawn", { ...key, cols: 80, rows: 24, argv: [NODE, CHILD, "echo", `${canary}-argv`, mark()], cwd: REPO, env, lease_gen: 1 });
    await c.subscribe(key);
    await c.waitOutput(key, "READY;");
    c.input(key, 1, 1, `${canary}-input`);
    await c.waitOutput(key, `${canary}-input`);
    await c.expectError("pty.spawn", { ...key, session_id: uuid(), argv: [`${canary}-missing`], cwd: REPO, env, cols: 80, rows: 24, lease_gen: 1 }, "E_SPAWN_FAILED", "fixture");
    await c.request("pty.terminate", { ...key, grace_ms: 0 });
    await c.waitExit(key);
    const log = host.log();
    assert.ok(log.length > 0);
    assert.ok(!log.includes(canary), "M2 §3: no argv, env, or terminal bytes in the host log");
    assertClean(null, c);
    await c.close();
  });

  test("HO-03 [M2 §6.1, §5.1] an idle host with no controller stays up; nothing but a drain or signal stops it", async () => {
    const c = await host.connect();
    await c.close();
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    assert.equal(alive(host.pid), true, "M2 §6.1: an idle host stays up");
    const again = await host.connect({ epoch: 5 });
    await again.request("host.ping", {});
    await again.close();
  });
});
