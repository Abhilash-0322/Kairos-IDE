// RS: pty.resize, lease.set, and resize ordering (M2 sections 7.5 and 8.1 rule O2).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { assertClean, spawnChild, startHost } from "../../pty/lib/harness.mjs";

describe("resize", () => {
  let host;
  let c;
  before(async () => {
    host = await startHost({ model: "none" });
    c = await host.connect();
  });
  after(async () => {
    await c.close();
    await host.stop();
    assertClean(null, c);
  });

  test("RS-01 [M2 §7.5] pty.resize returns the seq of a matching stream.resize, and the child sees the size", async () => {
    const child = await spawnChild(c, "winch");
    await c.waitOutput(child.key, "W80x24;");
    const { seq } = await c.request("pty.resize", { ...child.key, cols: 120, rows: 40, lease_gen: 1 });
    await c.until(() => child.stream.resizes.find((r) => r.seq === seq), 3_000, "stream.resize with the returned seq");
    const event = child.stream.resizes.find((r) => r.seq === seq);
    assert.deepEqual(event.dims, { cols: 120, rows: 40 });
    await c.waitOutput(child.key, "W120x40;", 3_000, "child observes 120x40");
    const row = (await c.request("session.list", {})).sessions.find((s) => s.session_id === child.key.session_id);
    assert.deepEqual([row.cols, row.rows], [120, 40]);
    await c.request("pty.terminate", { ...child.key, grace_ms: 0 });
  });

  test("RS-02 [M2 §8.1 O2] output the child wrote after observing a resize carries a later seq", async () => {
    const child = await spawnChild(c, "winch");
    await c.waitOutput(child.key, "W80x24;");
    for (let i = 0; i < 20; i += 1) {
      const cols = 60 + i;
      const { seq } = await c.request("pty.resize", { ...child.key, cols, rows: 30, lease_gen: 1 });
      await c.waitOutput(child.key, `W${cols}x30;`, 3_000, `child reports ${cols}x30`);
      const reporting = child.stream.events.find((e) => e.kind === "output" && e.payload.toString().includes(`W${cols}x30;`));
      assert.ok(reporting.seq > seq, `O2: output reporting ${cols}x30 has seq ${reporting.seq}, not after resize seq ${seq}`);
    }
    await c.request("pty.terminate", { ...child.key, grace_ms: 0 });
  });

  test("RS-03 [M2 §7.5, §6] resize errors: stale lease, out of range, exited", async () => {
    const child = await spawnChild(c, "sleep");
    await c.expectError("pty.resize", { ...child.key, cols: 90, rows: 20, lease_gen: 2 }, "E_LEASE_FENCED", "M2 §7.5 lease mismatch");
    await c.expectError("pty.resize", { ...child.key, cols: 501, rows: 20, lease_gen: 1 }, "E_INVALID_ARGUMENT", "M2 §4.4 cols 501");
    await c.expectError("pty.resize", { ...child.key, cols: 80, rows: 0, lease_gen: 1 }, "E_INVALID_ARGUMENT", "M2 §4.4 rows 0");
    await c.request("pty.terminate", { ...child.key, grace_ms: 0 });
    await c.waitExit(child.key);
    await c.expectError("pty.resize", { ...child.key, cols: 90, rows: 20, lease_gen: 1 }, "E_SESSION_EXITED", "M2 §6 resize when exited");
  });

  test("RS-04 [M2 §7.5 lease.set, §6] lease.set raises the generation, refuses lower, and needs a running session", async () => {
    const child = await spawnChild(c, "sleep");
    assert.deepEqual(await c.request("lease.set", { ...child.key, lease_gen: 5 }), { lease_gen: 5 });
    assert.deepEqual(await c.request("lease.set", { ...child.key, lease_gen: 5 }), { lease_gen: 5 }, "equal is allowed");
    await c.expectError("lease.set", { ...child.key, lease_gen: 4 }, "E_LEASE_FENCED", "M2 §7.5 lower lease_gen");
    await c.expectError("pty.resize", { ...child.key, cols: 90, rows: 20, lease_gen: 1 }, "E_LEASE_FENCED", "old generation is fenced");
    await c.request("pty.resize", { ...child.key, cols: 90, rows: 20, lease_gen: 5 });
    const row = (await c.request("session.list", {})).sessions.find((s) => s.session_id === child.key.session_id);
    assert.equal(row.lease_gen, 5);
    await c.request("pty.terminate", { ...child.key, grace_ms: 0 });
    await c.waitExit(child.key);
    await c.expectError("lease.set", { ...child.key, lease_gen: 6 }, "E_SESSION_EXITED", "M2 §6 lease.set when exited");
  });

  test("RS-05 [M2 §8.1 O1, M2-C2 small] 3 sessions x 100 interleaved resizes keep one gap-free order", async () => {
    const children = [];
    for (let i = 0; i < 3; i += 1) {
      children.push(await spawnChild(c, "winch-flood"));
    }
    await Promise.all(
      children.map(async (child) => {
        for (let i = 0; i < 100; i += 1) {
          await c.request("pty.resize", { ...child.key, cols: 40 + (i % 50), rows: 10 + (i % 20), lease_gen: 1 });
        }
      }),
    );
    for (const child of children) {
      await c.request("pty.terminate", { ...child.key, grace_ms: 0 });
    }
    for (const child of children) {
      await c.waitExit(child.key);
      const seqs = child.stream.events.map((e) => e.seq);
      seqs.forEach((seq, index) => assert.equal(seq, index + 1, "O1: seq starts at 1 and increases by exactly 1"));
      assert.equal(child.stream.resizes.length, 100);
    }
  });
});
