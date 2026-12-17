// DR: approved drain, OS stop, and the host lifecycle (M2 sections 6.1 and 7.2).
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { Client } from "../../pty/lib/client.mjs";
import { DEFAULT_MODEL, IS_WINDOWS, assertClean, spawnChild, startHost } from "../../pty/lib/harness.mjs";
import { modelControl } from "../../pty/lib/model-control.mjs";
import { alive, marked } from "../../pty/lib/proc.mjs";

/**
 * The host's exit record, or a failure naming `clause` if the host is still running after
 * `ms`. Awaiting `host.exited` alone waits forever on a host that never exits.
 */
function exitWithin(host, ms, clause) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${clause}: the host did not exit within ${ms} ms`)), ms);
  });
  return Promise.race([host.exited, deadline]).finally(() => clearTimeout(timer));
}

describe("drain", () => {
  const hosts = [];
  const controls = [];
  after(async () => {
    try {
      for (const host of hosts) {
        await host.stop();
      }
    } finally {
      for (const control of controls) {
        control.close();
      }
    }
  });

  async function fresh(model = "process") {
    const control = await modelControl();
    controls.push(control);
    const host = await startHost({ model, modelControl: control.path });
    hosts.push(host);
    return { host, control };
  }

  test("DR-01 [M2 §7.2 host.drain, §6.1] drain refuses spawns, ends every session as host_drain, closes the model, exits 0", async () => {
    const { host, control } = await fresh();
    const c = await host.connect();
    const kids = [
      await spawnChild(c, "graceful", [], { model: DEFAULT_MODEL }),
      await spawnChild(c, "stubborn", ["1", "quiet"], { model: DEFAULT_MODEL }),
      await spawnChild(c, "sleep", [], { model: DEFAULT_MODEL }),
    ];
    // Each child must have installed its signal handlers before the drain asks it to end.
    for (const kid of kids) {
      await c.waitOutput(kid.key, "READY;");
    }
    await control.waitConnected();
    const modelPid = control.pid;
    const response = await c.request("host.drain", { approval_id: "approval-dr01", grace_ms: 500 });
    assert.deepEqual(response, { sessions: 3 });
    await c.expectError("pty.spawn", (await import("../../pty/lib/harness.mjs")).childSpawn("sleep"), "E_DRAINING", "M2 §7.2 spawn while draining");
    for (const kid of kids) {
      const { exit } = await c.waitExit(kid.key, 5_000, "M2 §7.2: each session ends");
      assert.equal(exit.reason, "host_drain");
      assert.equal(exit.tree_clean, true);
    }
    const draining = c.events.filter((e) => e.type === "host.draining").map((e) => e.body.remaining);
    assert.ok(draining.length >= 1 && draining[draining.length - 1] === 0, `M2 §7.2 host.draining counts down: ${draining}`);
    const { code } = await Promise.race([host.exited, new Promise((resolve) => setTimeout(() => resolve({ code: "timeout" }), 5_000))]);
    assert.equal(code, 0, "M2 §6.1: a drained host exits 0");
    assert.equal(alive(modelPid), false, "M2 §7.2: kairos-term stopped with the host");
    assert.match(host.log(), /approval-dr01/, "M2 §7.2: approval_id is recorded in the host log");
    for (const kid of kids) {
      assert.deepEqual(await marked(kid.mark), []);
    }
    assertClean(null, c);
  });

  test("DR-02 [M2 §7.2 drain edges] a second drain returns the same response and changes nothing", async () => {
    const { host } = await fresh("none");
    const c = await host.connect();
    const kid = await spawnChild(c, "stubborn", ["0", "quiet"]);
    // A child killed before it ignores SIGHUP lets the drain finish before the second request.
    await c.waitOutput(kid.key, "READY;");
    const first = await c.request("host.drain", { approval_id: "a1", grace_ms: 300 });
    const second = await c.request("host.drain", { approval_id: "a2", grace_ms: 30_000 });
    assert.deepEqual(second, first);
    await c.waitExit(kid.key, 5_000);
    const { code } = await exitWithin(host, 15_000, "M2 §6.1: a drained host exits");
    assert.equal(code, 0);
  });

  test("DR-03 [M2 §6.1, §5.1 user logout] SIGTERM runs the drain path with grace 1,000 and logs os_stop", { skip: IS_WINDOWS ? "Phase P: P.5" : false }, async () => {
    const { host } = await fresh("none");
    const c = await host.connect();
    const kid = await spawnChild(c, "graceful");
    await c.waitOutput(kid.key, "READY;");
    process.kill(host.pid, "SIGTERM");
    const { exit } = await c.waitExit(kid.key, 5_000);
    assert.equal(exit.reason, "host_drain");
    const { code } = await exitWithin(host, 15_000, "M2 §6.1: SIGTERM drains and the host exits");
    assert.equal(code, 0);
    assert.match(host.log(), /os_stop/);
  });

  test("DR-04 [M2 §5.1 readonly] a read-only link may request a drain", async () => {
    const { host } = await fresh("none");
    const c = await Client.connect(host.endpoint, { token: host.token, hello: false });
    const hello = await c.requestRaw("host.hello", { protocol: { major: 9, minor: 0 }, role: "controller", controller_epoch: 1, token: host.token, capabilities: [], client: { name: "x", version: "1" } });
    assert.equal(hello.error?.code, "E_PROTOCOL_MAJOR");
    assert.deepEqual(await c.request("host.drain", { approval_id: "ro", grace_ms: 0 }), { sessions: 0 });
    const { code } = await exitWithin(host, 15_000, "M2 §5.1: a read-only drain exits the host");
    assert.equal(code, 0);
  });

  test("DR-05 [M2 §7.2 drain edges] if the controller disconnects, the drain continues", async () => {
    const { host } = await fresh("none");
    const c = await host.connect();
    const kid = await spawnChild(c, "stubborn", ["1", "quiet"]);
    await c.waitOutput(kid.key, "READY;");
    await c.request("host.drain", { approval_id: "dr05", grace_ms: 500 });
    await c.close();
    const { code } = await Promise.race([host.exited, new Promise((resolve) => setTimeout(() => resolve({ code: "timeout" }), 5_000))]);
    assert.equal(code, 0);
    assert.deepEqual(await marked(kid.mark), [], "every session ended");
  });
});
