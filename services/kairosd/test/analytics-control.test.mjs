// Protocol-only tests. Adapter persistence and strict projection remain usage-owner tests.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { KspServer } from "../dist/ksp/server.js";
import { HandlerRegistry } from "../dist/ksp/handlers.js";

function connection(t, { state = "ready", role = "cli", readonly = false, append = async () => {} } = {}) {
  const sent = [];
  let calls = 0;
  const socket = Object.assign(new EventEmitter(), {
    destroyed: false, writableEnded: false, writableLength: ksp.KSP_LIMITS.socket_send_budget + 1,
    write: (bytes) => (sent.push(JSON.parse(bytes.subarray(8).toString("utf8"))), false),
  });
  const handlers = new HandlerRegistry();
  handlers.register("status.feedback", async () => { calls += 1; await append(); return {}; });
  const server = new KspServer({
    registry: ksp.kspRegistry(), handlers, kspToken: "test", daemonEpoch: 1,
    daemonState: () => state, hostLink: () => "absent", runtimeToken: () => null,
    onInput: () => {}, onEvent: () => {}, onClose: () => {}, trace: () => {}, strictSends: true,
  });
  const conn = server.accept(socket);
  conn.phase = readonly ? "readonly" : "active";
  conn.role = role;
  if (readonly) conn.mismatch = { daemon: { major: 1, minor: 0 }, client: { major: 0, minor: 0 }, action: "update_client", guidance: "update client" };
  t.after(() => socket.emit("close"));
  return {
    conn, sent, calls: () => calls,
    send: () => socket.emit("data", ksp.encodeControl({ v: 1, kind: "req", id: "mark", type: "status.feedback", body: {} })),
  };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("feedback's Control class refuses writes before ready, while readonly, and from hooks", async (t) => {
  for (const [options, code] of [
    [{ state: "recovering" }, "E_NOT_READY"], [{ state: "stopping" }, "E_NOT_READY"],
    [{ readonly: true }, "E_PROTOCOL_MAJOR"], [{ role: "hook" }, "E_ROLE_FORBIDDEN"],
  ]) {
    const c = connection(t, options);
    c.send();
    await tick();
    assert.equal(c.calls(), 0);
    assert.equal(c.sent.length, 1);
    assert.equal(c.sent[0].error.code, code);
  }
});

test("feedback retains request-pressure refusal without executing its handler", async (t) => {
  const c = connection(t);
  c.conn.inFlight = ksp.KSP_LIMITS.max_requests_in_flight;
  c.send();
  await tick();
  assert.equal(c.calls(), 0);
  assert.equal(c.sent[0].error.code, "E_TOO_MANY_REQUESTS");
});

test("feedback response waits for its append handler and bypasses the congested stream budget", async (t) => {
  let release;
  let committed = false;
  const commit = new Promise((resolve) => (release = () => { committed = true; resolve(); }));
  const c = connection(t, { append: () => commit });
  c.send();
  await tick();
  assert.equal(c.calls(), 1);
  assert.equal(committed, false);
  assert.equal(c.sent.length, 0);
  release();
  await tick();
  assert.equal(committed, true);
  assert.equal(c.sent.length, 1);
  assert.equal(c.sent[0].ok, true);
  assert.deepEqual(c.sent[0].body, {});
  assert.equal(c.calls(), 1, "the protocol does not retry an append");
});
