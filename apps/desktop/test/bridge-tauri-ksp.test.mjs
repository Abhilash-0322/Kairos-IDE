// The Tauri bridge end to end on the real browser-safe KSP client (KAI-078):
// tauriHost, createBridge, the control connection, and a terminal view run on
// ChannelTransport and KspClientCore, with a fake Rust relay that decodes what
// ksp_send carries and answers on the connection's channel (M13 section 9.3).
import assert from "node:assert/strict";
import { test } from "node:test";
import * as web from "@kairos/ksp/browser";
import { tauriHost } from "../dist/renderer/bridge/tauri.js";
import { kspWeb } from "../dist/renderer/bridge/ksp-web.js";
import { createBridge } from "../dist/renderer/bridge/create.js";

const KEY = { session_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195", runtime_epoch: 1 };
const tick = () => new Promise((r) => setImmediate(r));

function fakeRelay() {
  const conns = new Map(); let next = 0; const log = [];
  const push = (c, bytes) => c.channel.onmessage(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const core = {
    channel: () => ({ onmessage: () => {} }),
    invoke: async (cmd, args, options) => {
      log.push(cmd);
      if (cmd === "ksp_open") {
        // A new control connection replaces the old one, which gets "limit" (KAI-080 contract).
        if (args.kind === "control") for (const old of conns.values()) if (old.kind === "control" && !old.ended) { old.ended = true; old.channel.onmessage({ kind: "closed", reason: "limit" }); }
        const id = ++next;
        conns.set(id, { kind: args.kind, channel: args.channel, decoder: new web.FrameDecoder(), sent: [] });
        return { conn_id: id, hello: { daemon_epoch: 7, daemon_state: "ready" } };
      }
      if (cmd === "ksp_send") {
        assert.ok(args instanceof Uint8Array, "ksp_send takes a raw Uint8Array body");
        const c = conns.get(Number(options.headers["kairos-conn-id"]));
        for (const f of c.decoder.push(args)) {
          if (f.frameType === web.FRAME_BINARY) { c.sent.push({ binary: web.parseBinary(f.body) }); continue; }
          const msg = web.parseControlBody(f.body);
          // Relay rule 8: session.attach is the first terminal frame.
          if (c.kind === "terminal" && c.sent.length === 0 && msg.type !== "session.attach") throw { code: "E_IPC_DENIED", message: "first terminal frame must be session.attach" };
          c.sent.push(msg);
          if (msg.kind !== "req") continue;
          let body = {};
          if (msg.type === "event.subscribe") body = { subscription_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708196", cursor: "c0" };
          if (msg.type === "lease.acquire") body = { lease_gen: 4 };
          if (msg.type === "session.attach") body = { mode: "snapshot", snapshot: null, first_seq: 1, dims: { cols: 80, rows: 24 }, state: "running" };
          push(c, web.encodeControl({ v: 1, kind: "res", id: msg.id, type: msg.type, ok: true, body }));
        }
        return;
      }
      if (cmd === "ksp_close") { const c = conns.get(args.conn_id); c.closedByClient = true; c.ended = true; return; }
      if (cmd === "ksp_credit") return;
      if (cmd === "daemon_status") return { state: "ready", remediation: null };
    },
  };
  return { core, conns, push, log };
}

test("control: beginLoad and ksp.call over the real channel client", async () => {
  const r = fakeRelay();
  const bridge = createBridge(tauriHost(r.core, kspWeb));
  const msgs = []; bridge.ksp.onEvent((m) => msgs.push(m));
  const { load_id, subscribed } = await bridge.ksp.beginLoad();
  assert.equal(subscribed, true);
  const body = await bridge.ksp.call("project.list", { cursor: null, limit: 10 });
  assert.deepEqual(body, {});
  const c = r.conns.get(1);
  assert.equal(c.kind, "control");
  assert.deepEqual(c.sent.map((m) => m.type), ["event.subscribe", "project.list"], "no hello leaves the webview");
  r.push(c, web.encodeControl({ v: 1, kind: "evt", type: "session.state", body: { ...KEY, cols: 80, rows: 24, state: "running", head_seq: 3, fidelity: "none", lease_gen: 0, exit: null, remediation: null } }));
  await tick();
  assert.equal(msgs[0].load_id, load_id);
  r.conns.get(1).channel.onmessage({ kind: "closed", reason: "daemon_lost" });
  await tick();
  assert.deepEqual(msgs.at(-1), { kind: "reload_required", load_id, reason: "connection_lost" });
  bridge.dispose();
});

test("terminal: attach, lease, input, output, ack, close over the real channel client", async () => {
  const r = fakeRelay();
  const bridge = createBridge(tauriHost(r.core, kspWeb));
  const port = await bridge.ksp.openTerminal(KEY);
  const got = []; port.onMessage((m) => got.push(m));
  // The view's lease request arrives before attach; the bridge holds it (relay rule 8).
  port.post({ kind: "lease", takeover: false });
  port.post({ kind: "attach", after_seq: null, view_id: "v" });
  await tick(); await tick();
  assert.deepEqual(got.map((m) => m.kind), ["attached", "lease"]);
  const c = r.conns.get(1);
  assert.equal(c.kind, "terminal");
  assert.equal(c.sent[0].type, "session.attach", "attach is the first terminal frame");
  port.post({ kind: "input", bytes: new TextEncoder().encode("ls\r").buffer });
  await tick();
  const input = c.sent.find((m) => m.binary)?.binary;
  assert.ok(input, "input went out as a binary frame");
  assert.equal(input.binType, web.BIN.input);
  assert.equal(input.leaseGen, 4, "input carries the held lease_gen");
  assert.equal(input.position, 1, "first input_seq is 1");
  assert.equal(new TextDecoder().decode(input.payload), "ls\r");
  r.push(c, web.encodeBinary({ binType: web.BIN.output, flags: 0, sessionId: KEY.session_id, runtimeEpoch: 1, position: 5, leaseGen: 0, payload: new TextEncoder().encode("hello") }));
  await tick(); await tick();
  const out = got.find((m) => m.kind === "output");
  assert.equal(out.seq, 5); assert.equal(new TextDecoder().decode(out.bytes), "hello");
  port.post({ kind: "ack", through_seq: 5 });
  await tick();
  assert.ok(c.sent.some((m) => m.kind === "evt" && m.type === "terminal.ack"), "terminal.ack is a client evt frame");
  port.close();
  await tick();
  assert.equal(c.closedByClient, true, "closing the port calls ksp_close");
  bridge.dispose();
});

test("a second beginLoad replaces the control connection; the old one's limit close is ignored", async () => {
  const r = fakeRelay();
  const bridge = createBridge(tauriHost(r.core, kspWeb));
  const msgs = []; bridge.ksp.onEvent((m) => msgs.push(m));
  await bridge.ksp.beginLoad();
  const second = await bridge.ksp.beginLoad();
  await tick();
  assert.equal(r.conns.get(1).closedByClient, true, "the old control connection was closed by the client");
  assert.equal(r.conns.get(2).kind, "control");
  assert.deepEqual(msgs.filter((m) => m.kind === "reload_required"), [], "no false reload from the replaced connection");
  assert.deepEqual(await bridge.ksp.call("task.list", { cursor: null, limit: 5 }), {});
  assert.equal(r.conns.get(2).sent.at(-1).type, "task.list");
  assert.ok(second.load_id);
  bridge.dispose();
});

test("relay buffer_full on the control connection reloads with buffer_full", async () => {
  const r = fakeRelay();
  const bridge = createBridge(tauriHost(r.core, kspWeb));
  const msgs = []; bridge.ksp.onEvent((m) => msgs.push(m));
  const { load_id } = await bridge.ksp.beginLoad();
  r.conns.get(1).channel.onmessage({ kind: "closed", reason: "buffer_full" });
  await tick();
  assert.deepEqual(msgs.at(-1), { kind: "reload_required", load_id, reason: "buffer_full" });
  bridge.dispose();
});

test("relay limit on a terminal connection reaches the view as closed limit", async () => {
  const r = fakeRelay();
  const bridge = createBridge(tauriHost(r.core, kspWeb));
  const port = await bridge.ksp.openTerminal(KEY);
  const got = []; port.onMessage((m) => got.push(m));
  r.conns.get(1).channel.onmessage({ kind: "closed", reason: "limit" });
  await tick(); await tick();
  assert.deepEqual(got.at(-1), { kind: "closed", reason: "limit", input_dropped: false });
  bridge.dispose();
});
