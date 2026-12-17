import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { HandlerRegistry, KspServer } from "../dist/index.js";

// Deterministic transport fixture, not a native/socket performance measurement.
class BufferedSocket extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  writableLength = 0;
  writes = [];
  pending = [];
  accepted = false;
  failNext = false;
  write(frame, callback) {
    if (this.failNext) { this.failNext = false; throw new Error("fixture synchronous write failure"); }
    const bytes = Buffer.from(frame);
    this.writes.push(bytes);
    this.writableLength += bytes.byteLength;
    this.pending.push({ bytes: bytes.byteLength, callback });
    return this.accepted;
  }
  complete(error) {
    const item = this.pending.shift();
    assert.ok(item, "an accepted write exists");
    this.writableLength -= item.bytes;
    item.callback?.(error);
    this.emit("drain");
  }
  end() { this.writableEnded = true; }
  destroySoon() { this.destroy(); }
  destroy() { if (this.destroyed) return; this.destroyed = true; this.emit("close"); }
  messages() {
    return new ksp.FrameDecoder().push(Buffer.concat(this.writes)).map((frame) => {
      assert.equal(frame.frameType, ksp.FRAME_CONTROL);
      return ksp.parseControlBody(frame.body);
    });
  }
}
function fixture(t, binaryBacklog = 0) {
  const trace = [], socket = new BufferedSocket();
  const server = new KspServer({ registry: ksp.kspRegistry(), handlers: new HandlerRegistry(),
    kspToken: "fixture-only", daemonEpoch: 1, daemonState: () => "ready", hostLink: () => "attached",
    runtimeToken: () => null, onInput() {}, onEvent() {}, onClose() {}, strictSends: true,
    trace: (event, fields) => trace.push({ event, ...fields }),
  });
  const connection = server.accept(socket);
  assert.ok(connection);
  connection.phase = "active";
  connection.role = "desktop";
  connection.capabilities = new Set(["event.push", "terminal.stream"]);
  socket.writableLength = binaryBacklog;
  t.after(() => socket.destroy());
  return { connection, socket, trace };
}
const key = { session_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708191", runtime_epoch: 1 };
const resync = { ...key, lost_from_seq: 1, lost_through_seq: 2, head_seq: 2 };
const control = () => ({ v: 1, kind: "evt", type: "connection.error", body: ksp.kspError("E_INTERNAL", "x".repeat(200_000)) });
const fatal = (f) => f.trace.filter((row) => row.event === "ksp.connection.fatal");

test("binary backlog cannot spend the reserved capacity of a recovery control frame", (t) => {
  const f = fixture(t, 8 * ksp.KSP_LIMITS.socket_send_budget);
  assert.equal(f.connection.sendEvent("terminal.resync", resync), true);
  assert.equal(f.connection.phase, "active");
  assert.deepEqual(fatal(f), []);
  assert.deepEqual(f.socket.messages(), [{ v: 1, kind: "evt", type: "terminal.resync", body: resync }]);
});

test("write false is acceptance, is never retried, and still consumes the unchanged control budget", (t) => {
  const f = fixture(t);
  assert.equal(f.socket.accepted, false);
  assert.equal(f.connection.sendControl(control()), true);
  assert.equal(f.connection.sendControl(control()), true);
  assert.equal(f.socket.writes.length, 2, "each accepted frame is written once");
  assert.equal(f.connection.sendControl(control()), false);
  assert.equal(fatal(f).length, 1);
  assert.equal(fatal(f)[0].code, "E_TOO_MANY_REQUESTS");
  assert.equal(f.socket.messages().at(-1).body.code, "E_TOO_MANY_REQUESTS");
  assert.equal(f.connection.sendControl(control()), false, "closed connection sends nothing more");
  assert.equal(fatal(f).length, 1);
});

test("completed write callbacks reclaim control capacity even while binary bytes remain queued", (t) => {
  const f = fixture(t, 8 * ksp.KSP_LIMITS.socket_send_budget);
  assert.equal(f.connection.sendControl(control()), true);
  assert.equal(f.connection.sendControl(control()), true);
  f.socket.complete(); f.socket.complete();
  assert.equal(f.socket.writableLength, 8 * ksp.KSP_LIMITS.socket_send_budget);
  assert.equal(f.connection.sendControl(control()), true);
  assert.equal(f.connection.sendControl(control()), true);
  assert.deepEqual(fatal(f), []);
});

test("callback errors release their own charge without resending accepted bytes", (t) => {
  const f = fixture(t);
  assert.equal(f.connection.sendControl(control()), true);
  f.socket.complete(new Error("fixture completion error"));
  assert.equal(f.connection.sendControl(control()), true);
  assert.equal(f.connection.sendControl(control()), true);
  assert.equal(f.socket.writes.length, 3);
  assert.deepEqual(fatal(f), []);
});

test("a synchronous write throw rolls back only the unaccepted control charge", (t) => {
  const f = fixture(t);
  f.socket.failNext = true;
  assert.throws(() => f.connection.sendControl(control()), /fixture synchronous write failure/);
  assert.equal(f.socket.writes.length, 0);
  assert.equal(f.connection.sendControl(control()), true);
  assert.equal(f.connection.sendControl(control()), true);
  assert.deepEqual(fatal(f), []);
});

test("strict schema rejection still precedes control transport writes", (t) => {
  const f = fixture(t);
  assert.equal(f.connection.sendEvent("terminal.resync", { ...resync, runtime_epoch: "invalid" }), false);
  assert.deepEqual(f.socket.messages().map((message) => message.type), ["connection.error"]);
  assert.equal(f.socket.messages()[0].body.code, "E_INTERNAL");
  assert.ok(f.trace.some((row) => row.event === "ksp.send.invalid"));
});
