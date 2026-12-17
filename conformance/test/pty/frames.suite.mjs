// FR: frame and binary-body validation (M2 sections 4.1 to 4.5, rule O6).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { BIN, BINARY, CONTROL, binaryBody, control, frame } from "../../pty/lib/codec.mjs";
import { assertClean, spawnChild, startHost, uuid } from "../../pty/lib/harness.mjs";

describe("frames", () => {
  let host;
  before(async () => {
    host = await startHost({ model: "none" });
  });
  after(() => host.stop());

  async function expectFrameError(bytes, clause) {
    const c = await host.connect();
    c.write(bytes);
    await c.until(() => c.closed, 3_000, `${clause}: connection closes`);
    const error = c.findEvent("connection.error");
    if (error) {
      assert.equal(error.body.code, "E_FRAME", clause);
    }
    return c;
  }

  test("FR-01 [M2 §4.1] body_length over the limit is E_FRAME and closes", async () => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(262_145, 0);
    header[4] = CONTROL;
    const c = await expectFrameError(header, "M2 §4.1 control body over max_control_body");
    assert.equal(c.findEvent("connection.error")?.body.code, "E_FRAME", "M2 §4.1: the host sends E_FRAME when it can");
    const binHeader = Buffer.alloc(8);
    binHeader.writeUInt32BE(262_181, 0);
    binHeader[4] = BINARY;
    await expectFrameError(binHeader, "M2 §4.1 binary body over max_binary_body");
  });

  test("FR-02 [M2 §4.1] an unknown frame_type is E_FRAME", async () => {
    await expectFrameError(frame(0x03, Buffer.from("{}")), "M2 §4.1 frame_type 0x03");
    await expectFrameError(frame(0x00, Buffer.from("{}")), "M2 §4.1 frame_type 0x00");
  });

  test("FR-03 [M2 §4.1] nonzero flags or reserved is E_FRAME", async () => {
    const body = Buffer.from(JSON.stringify({ v: 1, kind: "req", id: "1", type: "host.ping", body: {} }));
    await expectFrameError(frame(CONTROL, body, { flags: 1 }), "M2 §4.1 flags nonzero");
    await expectFrameError(frame(CONTROL, body, { reserved: 1 }), "M2 §4.1 reserved nonzero");
  });

  test("FR-04 [M2 §4.3, §4.5] bad binary bodies are E_FRAME: unknown type, wrong direction, reserved, flags", async () => {
    const base = { sessionId: uuid(), epoch: 1, position: 1, leaseGen: 1, payload: Buffer.from("x") };
    const cases = [
      [{ ...base, binType: 0x09 }, "unknown bin_type"],
      [{ ...base, binType: BIN.output, leaseGen: 0 }, "output from controller (wrong direction)"],
      [{ ...base, binType: BIN.snapshot_chunk, leaseGen: 0 }, "snapshot_chunk from controller"],
      [{ ...base, binType: BIN.model_feed, leaseGen: 0 }, "model_feed from controller"],
      [{ ...base, binType: BIN.input, reserved: 1 }, "nonzero binary reserved"],
      [{ ...base, binType: BIN.input, flags: 1 }, "replay flag on input"],
    ];
    for (const [fields, clause] of cases) {
      await expectFrameError(frame(BINARY, binaryBody(fields)), `M2 §4.5 ${clause}`);
    }
    await expectFrameError(frame(BINARY, Buffer.alloc(10)), "M2 §4.3 binary body shorter than its header");
  });

  test("FR-05 [M2 §4.1] frames split at every byte boundary parse correctly", async () => {
    const c = await host.connect();
    const key = { session_id: uuid(), runtime_epoch: 1 };
    const bytes = Buffer.concat([
      control({ v: 1, kind: "req", id: "split-1", type: "host.ping", body: {} }),
      control({ v: 1, kind: "req", id: "split-2", type: "session.list", body: {} }),
    ]);
    const answered = Promise.all(["host.ping", "session.list"].map((type, index) =>
      new Promise((resolve) => c.pending.set(`split-${index + 1}`, { type, resolve, reject: resolve }))));
    for (const byte of bytes) {
      c.write(Buffer.from([byte]));
      await new Promise((resolve) => setImmediate(resolve));
    }
    const results = await answered;
    assert.ok(results.every((r) => r.ok), "both split requests are answered");
    assert.equal(key.runtime_epoch, 1);
    assertClean(null, c);
    await c.close();
  });

  test("FR-06 [M2 §8.1 O6] frames arrive whole and in order while several sessions flood", async () => {
    const c = await host.connect();
    const floods = [];
    for (let i = 0; i < 4; i += 1) {
      floods.push(await spawnChild(c, "flood"));
    }
    const pings = [];
    for (let i = 0; i < 50; i += 1) {
      pings.push(c.request("host.ping", {}));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await Promise.all(pings);
    await c.until(() => floods.every((f) => f.stream.bytes > 1_000_000), 20_000, "each flood delivers 1 MB");
    for (const f of floods) {
      await c.request("pty.terminate", { ...f.key, grace_ms: 0 });
    }
    await Promise.all(floods.map((f) => c.waitExit(f.key)));
    assertClean(null, c);
    await c.close();
  });
});
