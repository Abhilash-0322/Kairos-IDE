// The webview's transport shape (M13 section 9.3) on a fake channel: frames
// arrive as ArrayBuffers on `onmessage`, go out through `ksp_send`, credit goes
// back through `ksp_credit`, and the relay ends with a closed message. The
// client on it starts pre-authenticated from the relay's `hello` result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import * as web from "@kairos/ksp/browser";
import { kspBrowserRegistry } from "@kairos/ksp/browser/schemas";

const SESSION = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const fixtures = ksp.loadFixtures().valid;
const fixture = (type, direction) => {
  const found = fixtures.find((f) => f.type === type && f.direction === direction);
  assert.ok(found, `a valid ${type} ${direction} fixture`);
  return found.body;
};
const HELLO = fixture("hello", "response");

/** A fake relay: records commands and pushes daemon bytes as ArrayBuffers, as Tauri delivers them. */
function fakeRelay({ refuse = () => null } = {}) {
  const relay = { sent: [], credits: [], closes: 0, channel: { onmessage: () => assert.fail("channel used before the transport took it") } };
  relay.transport = new web.ChannelTransport({
    channel: relay.channel,
    send: async (bytes) => {
      const refusal = refuse(bytes);
      if (refusal) throw Object.assign(new Error(refusal), { code: "E_IPC_DENIED" });
      relay.sent.push(bytes.slice());
    },
    credit: (bytes) => void relay.credits.push(bytes),
    close: () => void (relay.closes += 1),
  });
  relay.push = (bytes) => relay.channel.onmessage(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  relay.respond = (id, type, body) => relay.push(web.encodeControl({ v: 1, kind: "res", id, type, ok: true, body }));
  relay.requests = () => relay.sent.flatMap((bytes) => new web.FrameDecoder().push(bytes)).map((f) => web.parseControlBody(f.body));
  return relay;
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("bytes that arrive before start are held, then delivered in order, and credit is returned once per task", async () => {
  const relay = fakeRelay();
  relay.push(Uint8Array.of(1, 2));
  relay.channel.onmessage([3, 4]); // A JSON number array still decodes, though the relay sends ArrayBuffers.
  relay.channel.onmessage(Uint8Array.of(5));
  const got = [];
  relay.transport.start({ data: (bytes) => got.push(...bytes), close: () => assert.fail("no close") });
  assert.deepEqual(got, [1, 2, 3, 4, 5]);
  await tick();
  assert.deepEqual(relay.credits, [5], "one ksp_credit for everything handled in the task");
  relay.push(Uint8Array.of(6, 7, 8));
  await tick();
  assert.deepEqual(relay.credits, [5, 3]);
  assert.throws(() => relay.transport.start({ data() {}, close() {} }), /already started/);
});

test("the relay's closed message ends the transport with its reason, and later messages are dropped", async () => {
  const relay = fakeRelay();
  const events = [];
  relay.transport.start({ data: (bytes) => events.push(["data", bytes.length]), close: (reason) => events.push(["close", reason]) });
  relay.channel.onmessage({ kind: "closed", reason: "daemon_lost" });
  relay.push(Uint8Array.of(1));
  assert.deepEqual(events, [["close", "daemon_lost"]]);
  assert.equal(relay.transport.closed, true);
  await assert.rejects(relay.transport.write(Uint8Array.of(1)), { code: "ECLOSED" });
  assert.equal(relay.closes, 0, "the relay closed it; the transport does not call ksp_close back");
});

test("a closed message before start reaches the sink at start; a message that is not bytes closes with error", () => {
  const early = fakeRelay();
  early.push(Uint8Array.of(9));
  early.channel.onmessage({ kind: "closed", reason: "limit" });
  const seen = [];
  early.transport.start({ data: (bytes) => seen.push([...bytes]), close: (reason) => seen.push(reason) });
  assert.deepEqual(seen, [[9], "limit"]);

  const odd = fakeRelay();
  let reason;
  odd.transport.start({ data() {}, close: (r) => (reason = r) });
  odd.channel.onmessage({ kind: "surprise" });
  assert.equal(reason, "error");
});

test("close calls ksp_close once and closes the sink", () => {
  const relay = fakeRelay();
  let reason;
  relay.transport.start({ data() {}, close: (r) => (reason = r) });
  relay.transport.close();
  relay.transport.close();
  assert.equal(relay.closes, 1);
  assert.equal(reason, "closed");
});

test("a pre-authenticated client takes the relay's hello result and never sends hello", async () => {
  const relay = fakeRelay();
  const client = new web.KspClientCore(relay.transport, { registry: kspBrowserRegistry(), preauthenticated: { hello: HELLO } });
  assert.deepEqual(client.helloResult, HELLO);
  assert.deepEqual(client.violations, [], "the relay's hello result is valid");
  await assert.rejects(client.hello({ token: "never-sent" }), /pre-authenticated/);
  await tick();
  assert.equal(relay.sent.length, 0, "no hello frame and no token leave the webview");

  const bad = new web.KspClientCore(fakeRelay().transport, { registry: kspBrowserRegistry(), preauthenticated: { hello: { ...HELLO, daemon_epoch: -1 } } });
  assert.equal(bad.violations.length, 1, "an invalid hello result is recorded like any received violation");
  assert.equal(bad.violations[0].what, "hello response");
});

test("requests go out through ksp_send and resolve from relayed responses, validated by the bundled registry", async () => {
  const relay = fakeRelay();
  const client = new web.KspClientCore(relay.transport, { registry: kspBrowserRegistry(), preauthenticated: { hello: HELLO } });
  const body = fixture("project.list", "response");
  const pending = client.request("project.list", {});
  await tick();
  const [sent] = relay.requests();
  assert.deepEqual({ ...sent, body: undefined }, { v: 1, kind: "req", id: sent.id, type: "project.list", body: undefined });
  // Deliver the response split across two channel messages: framing does not follow message boundaries.
  const frame = web.encodeControl({ v: 1, kind: "res", id: sent.id, type: "project.list", ok: true, body });
  relay.push(frame.subarray(0, 5));
  relay.push(frame.subarray(5));
  const response = await pending;
  assert.equal(response.ok, true);
  assert.deepEqual(response.body, body);
  assert.deepEqual(client.violations, []);
  await tick();
  assert.deepEqual(relay.credits, [frame.length]);
});

test("a frame the relay refuses fails its request with the relay's error instead of timing out", async () => {
  const relay = fakeRelay({ refuse: () => "E_IPC_DENIED: type not on the allowlist" });
  const client = new web.KspClientCore(relay.transport, { preauthenticated: { hello: HELLO }, timeoutMs: 60_000 });
  await assert.rejects(client.request("session.list", {}), { code: "E_IPC_DENIED" });
  const burst = client.requestBurst([{ type: "a.b", body: {} }, { type: "c.d", body: {} }]);
  await assert.rejects(burst, { code: "E_IPC_DENIED" });
  client.write(Uint8Array.of(0)); // A refused raw write has no request to fail and raises nothing.
  await tick();
});

test("events stream to onEvent, binary output arrives as plain Uint8Arrays, and input leaves as a binary frame", async () => {
  const relay = fakeRelay();
  const streamed = [];
  const binaries = [];
  const client = new web.KspClientCore(relay.transport, { preauthenticated: { hello: HELLO }, onEvent: (e) => streamed.push(e.type), onBinary: (f) => binaries.push(f) });
  const waiting = client.waitEvent((e) => e.type === "x.later");
  relay.push(web.encodeControl({ v: 1, kind: "evt", type: "x.later", body: {} }));
  assert.equal((await waiting).type, "x.later");
  assert.deepEqual(streamed, ["x.later"]);
  assert.deepEqual(client.events, [], "onEvent keeps no event list");

  const out = web.encodeBinary({ binType: web.BIN.output, flags: 0, sessionId: SESSION, runtimeEpoch: 2, position: 40, leaseGen: 0, payload: new TextEncoder().encode("ok") });
  relay.push(out);
  assert.equal(binaries.length, 1);
  assert.ok(binaries[0].payload instanceof Uint8Array && !Buffer.isBuffer(binaries[0].payload));
  assert.equal(new TextDecoder().decode(binaries[0].payload), "ok");
  assert.deepEqual([binaries[0].sessionId, binaries[0].runtimeEpoch, binaries[0].position], [SESSION, 2, 40]);

  client.input({ session_id: SESSION, runtime_epoch: 2 }, 7, 3, "ls\r");
  await tick();
  const [frame] = new web.FrameDecoder().push(relay.sent.at(-1));
  const input = web.parseBinary(frame.body);
  assert.deepEqual([input.binType, input.position, input.leaseGen, new TextDecoder().decode(input.payload)], [web.BIN.input, 7, 3, "ls\r"]);
});

test("a relay close fails pending requests with ECLOSED and records the reason", async () => {
  const relay = fakeRelay();
  const client = new web.KspClientCore(relay.transport, { preauthenticated: { hello: HELLO }, timeoutMs: 60_000 });
  const pending = client.request("session.list", {});
  relay.channel.onmessage({ kind: "closed", reason: "buffer_full" });
  await assert.rejects(pending, { code: "ECLOSED" });
  await client.closed;
  assert.equal(client.closeReason, "buffer_full");
});

test("a request made after the transport closed fails at once with ECLOSED, never waiting out its timer (KAI-193)", async () => {
  const relay = fakeRelay();
  const client = new web.KspClientCore(relay.transport, { preauthenticated: { hello: HELLO }, timeoutMs: 60_000 });
  relay.channel.onmessage({ kind: "closed", reason: "daemon_lost" });
  await client.closed;
  const started = Date.now();
  await assert.rejects(client.request("session.list", {}), { code: "ECLOSED" });
  await assert.rejects(client.requestBurst([{ type: "a.b", body: {} }]), { code: "ECLOSED" });
  assert.ok(Date.now() - started < 1_000, `failed in ${Date.now() - started} ms, not at the 60 s timeout`);
  assert.equal(relay.sent.length, 0, "nothing was sent on the closed transport");
});

test("a framing violation from the relay closes the connection through ksp_close", async () => {
  const relay = fakeRelay();
  const client = new web.KspClientCore(relay.transport, { preauthenticated: { hello: HELLO } });
  relay.push(Uint8Array.of(0, 0, 0, 2, 0x07, 0, 0, 0, 0x7b, 0x7d)); // frame_type 0x07
  await client.closed;
  assert.equal(client.violations[0].what, "frame");
  assert.equal(relay.closes, 1);
});
