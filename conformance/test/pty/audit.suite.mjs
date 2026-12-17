// AU: the driver's frame audit has teeth (M2 sections 4 and 12). Every other test
// file ends with assertClean, so an invalid frame or an E_INTERNAL anywhere fails it.
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "../../pty/lib/client.mjs";
import { BIN, binary, control, frame } from "../../pty/lib/codec.mjs";
import { IS_WINDOWS, shortDir } from "../../pty/lib/harness.mjs";

async function fakePeer(reply) {
  const path = IS_WINDOWS ? `\\\\.\\pipe\\kau-${process.pid}-${Date.now()}` : join(shortDir("kau"), "s.sock");
  const server = createServer((socket) => {
    socket.on("data", () => reply(socket));
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(path, resolve));
  return { path, server };
}

test("AU-01 [M2 §4, §12 E_INTERNAL] the driver audit flags E_INTERNAL, bad envelopes, bad headers, and seq gaps", async () => {
  const cases = [
    ["E_INTERNAL response", (s) => s.write(control({ v: 1, kind: "res", id: "c1", type: "host.ping", ok: false, error: { code: "E_INTERNAL", message: "x", retryable: false } })), /E_INTERNAL/],
    ["E_INTERNAL event", (s) => s.write(control({ v: 1, kind: "evt", type: "connection.error", body: { code: "E_INTERNAL", message: "x", retryable: false } })), /E_INTERNAL/],
    ["invalid envelope", (s) => s.write(control({ v: 2, kind: "evt", type: "x", body: {} })), /invalid envelope/],
    ["bad header", (s) => s.write(frame(0x01, Buffer.from("{}"), { flags: 1 })), /bad frame header/],
    ["event fails its schema", (s) => s.write(control({ v: 1, kind: "evt", type: "flow.state", body: { reads_paused: "yes" } })), /flow\.state/],
    [
      "seq gap",
      (s) => {
        const sessionId = "00000000-0000-4000-8000-000000000001";
        s.write(control({ v: 1, kind: "res", id: "c1", type: "stream.subscribe", ok: true, body: { first_seq: 1, head_seq: 0, oldest_seq: 1, dims: { cols: 80, rows: 24 }, state: "running" } }));
        s.write(binary({ binType: BIN.output, sessionId, epoch: 1, position: 1, payload: Buffer.from("a") }));
        s.write(binary({ binType: BIN.output, sessionId, epoch: 1, position: 3, payload: Buffer.from("b") }));
      },
      /O4/,
    ],
  ];
  for (const [name, reply, pattern] of cases) {
    const { path, server } = await fakePeer(reply);
    const c = await Client.connect(path, { hello: false });
    const request = name === "seq gap"
      ? c.requestRaw("stream.subscribe", { session_id: "00000000-0000-4000-8000-000000000001", runtime_epoch: 1, mode: "lossy", from_seq: 1, priority: "normal" }, { timeoutMs: 1_000 })
      : c.requestRaw("host.ping", {}, { timeoutMs: 300 });
    await request.catch(() => {});
    await c.until(() => c.auditErrors.length > 0, 2_000, `${name} is flagged`);
    assert.match(c.auditErrors.join(" | "), pattern, name);
    await c.close();
    server.close();
  }
});
