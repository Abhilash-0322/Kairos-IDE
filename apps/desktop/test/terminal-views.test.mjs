// Terminal views on the renderer side of the bridge (M13 section 9.3, 1.9a
// addition 3; M15 sections 3.2 and 5.3): one connection per view, the port
// table, stop-and-wait input, lease handling, and close reporting. A fake
// OpenConnection stands in for the Rust relay's ksp_open.
import assert from "node:assert/strict";
import { test } from "node:test";
import { TerminalViews } from "../dist/renderer/bridge/terminal.js";

const key = { session_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195", runtime_epoch: 1 };
const turn = () => new Promise((resolve) => setImmediate(resolve));

function fixture(t, { epochs = [], helloGate } = {}) {
  const clients = [];
  const connections = [];
  const views = new TerminalViews(async (kind, handlers) => {
    assert.equal(kind, "terminal");
    let disconnect;
    const client = {
      closed: new Promise((resolve) => { disconnect = resolve; }),
      disconnect: () => disconnect(),
      closes: 0,
      inputs: [],
      requests: [],
      events: [],
      close() { this.closes += 1; disconnect(); },
      async request(type, body) { this.requests.push({ type, body }); return { ok: true, body: type === "lease.acquire" ? { lease_gen: 1 } : {} }; },
      input(...args) { this.inputs.push(args); },
      event(type, body) { this.events.push({ type, body }); },
    };
    const index = clients.push(client) - 1;
    connections.push(handlers);
    if (helloGate) await helloGate;
    return { conn: client, hello: { daemon_epoch: epochs[index] ?? 1, daemon_state: "ready" } };
  });
  t.after(() => views.stop());
  return { views, clients, connections, open: () => views.openTerminal(key) };
}

/** Records every message and resolves the next one on demand. */
function watch(port) {
  const messages = [];
  const waiters = [];
  let ended = false;
  const endWaiters = [];
  port.onMessage((msg) => { messages.push(msg); waiters.shift()?.(msg); });
  port.onClose(() => { ended = true; for (const done of endWaiters.splice(0)) done(); });
  return {
    messages,
    next: () => new Promise((resolve) => waiters.push(resolve)),
    ended: () => (ended ? Promise.resolve() : new Promise((resolve) => endWaiters.push(resolve))),
  };
}

/** Relay rule 8: a view attaches before anything else; returns once attached. */
async function attach(port, w) {
  const attached = w.next();
  port.post({ kind: "attach", after_seq: null });
  assert.equal((await attached).kind, "attached");
}

test("connection loss delivers one reconnect notice before ending the port and retiring the view", async (t) => {
  const { views, clients, open } = fixture(t);
  const port = await open();
  const w = watch(port);
  assert.equal(views.openCount, 1);
  clients[0].disconnect();
  await w.ended();
  assert.deepEqual(w.messages, [{ kind: "closed", reason: "daemon_lost", input_dropped: false }]);
  assert.equal(clients[0].closes, 1);
  assert.equal(views.openCount, 0);
  views.closeAll();
  assert.equal(clients[0].closes, 1, "retired connection is absent from the view registry");
});

test("connection-limit loss keeps its distinct reason", async (t) => {
  const { clients, connections, open } = fixture(t);
  const port = await open();
  const w = watch(port);
  connections[0].onEvent({ type: "connection.error", body: { code: "E_LIMIT_CONNECTIONS" } });
  const message = w.next();
  clients[0].disconnect();
  assert.deepEqual(await message, { kind: "closed", reason: "limit", input_dropped: false });
});

test("view close ends its connection without reporting a daemon outage", async (t) => {
  const { clients, open } = fixture(t);
  const port = await open();
  const w = watch(port);
  port.close();
  await turn();
  assert.equal(clients[0].closes, 1);
  assert.deepEqual(w.messages, []);
});

test("messages sent before the view listens are held, then delivered in order", async (t) => {
  const { connections, open } = fixture(t);
  const port = await open();
  const bytes = new TextEncoder().encode("hi").buffer;
  connections[0].onBinary({ kind: "output", ...key, position: 7, bytes });
  connections[0].onBinary({ kind: "output", session_id: key.session_id, runtime_epoch: 2, position: 8, bytes });
  connections[0].onEvent({ type: "terminal.resized", body: { ...key, seq: 8, cols: 100, rows: 30 } });
  await turn();
  const w = watch(port);
  await turn();
  assert.deepEqual(w.messages, [
    { kind: "output", seq: 7, bytes },
    { kind: "resized", seq: 8, cols: 100, rows: 30 },
  ]);
});

test("ack goes out as a terminal.ack event bound to the view", async (t) => {
  const { clients, open } = fixture(t);
  const port = await open();
  await attach(port, watch(port));
  port.post({ kind: "ack", through_seq: 12 });
  await turn();
  assert.equal(clients[0].events.length, 1);
  assert.equal(clients[0].events[0].type, "terminal.ack");
  assert.equal(clients[0].events[0].body.through_seq, 12);
  assert.equal(clients[0].events[0].body.session_id, key.session_id);
  assert.equal(typeof clients[0].events[0].body.view_id, "string");
});

test("unacknowledged input is reported at loss and never resent on a replacement connection", async (t) => {
  const { clients, open } = fixture(t);
  const port = await open();
  const w = watch(port);
  await attach(port, w);
  const lease = w.next();
  port.post({ kind: "lease", takeover: false });
  assert.equal((await lease).kind, "lease");
  port.post({ kind: "input", bytes: new TextEncoder().encode("first").buffer });
  port.post({ kind: "input", bytes: new TextEncoder().encode("queued").buffer });
  await turn();
  assert.equal(clients[0].inputs.length, 1, "stop-and-wait keeps the second frame queued");
  assert.ok(clients[0].inputs[0][3] instanceof Uint8Array);
  const message = w.next();
  clients[0].disconnect();
  assert.deepEqual(await message, { kind: "closed", reason: "daemon_lost", input_dropped: true });
  await open();
  assert.equal(clients[1].inputs.length, 0, "a new connection never replays old input");
});

test("daemon epoch changes force a fresh snapshot while same-epoch replacements keep the parsed cut", async (t) => {
  const f = fixture(t, { epochs: [1, 1, 2] });
  for (const [index, expected] of [[0, null], [1, 10], [2, null]]) {
    const port = await f.open();
    const w = watch(port);
    const response = w.next();
    port.post({ kind: "attach", after_seq: 10 });
    await response;
    assert.equal(f.clients[index].requests.find((request) => request.type === "session.attach").body.after_seq, expected);
    port.close(); await turn();
  }
});

test("closeAll during hello closes the late connection and cannot resurrect its view", async (t) => {
  let release; const gate = new Promise((resolve) => { release = resolve; });
  const f = fixture(t, { helloGate: gate }); const opening = f.open(); await turn();
  f.views.closeAll();
  release(); await assert.rejects(opening, /terminal view closed while connecting/);
  assert.equal(f.clients[0].closes, 1);
  assert.equal(f.views.openCount, 0);
});

test("foreign runtime acknowledgements do not release queued input, and fencing ends input locally", async (t) => {
  const f = fixture(t); const port = await f.open(); const w = watch(port); await attach(port, w);
  const leased = w.next(); port.post({ kind: "lease", takeover: false }); await leased;
  port.post({ kind: "input", bytes: new TextEncoder().encode("one").buffer });
  port.post({ kind: "input", bytes: new TextEncoder().encode("two").buffer }); await turn();
  f.connections[0].onEvent({ type: "terminal.input_ack", body: { ...key, runtime_epoch: 2, through_input_seq: 1 } });
  assert.equal(f.clients[0].inputs.length, 1);
  f.connections[0].onEvent({ type: "terminal.input_ack", body: { ...key, through_input_seq: 1 } });
  assert.equal(f.clients[0].inputs.length, 2);
  f.connections[0].onEvent({ type: "terminal.input_ack", body: { ...key, through_input_seq: 1, error: "E_LEASE_FENCED" } });
  port.post({ kind: "input", bytes: new TextEncoder().encode("must drop").buffer }); await turn();
  assert.equal(f.clients[0].inputs.length, 2);
  assert.equal(f.clients[0].requests.filter((request) => request.type === "lease.acquire").length, 1);
});

test("unleased input is dropped and a full input window rejects further bytes without unbounded queuing", async (t) => {
  const f = fixture(t); const port = await f.open(); const w = watch(port); await attach(port, w);
  port.post({ kind: "input", bytes: new Uint8Array(1).buffer }); await turn(); assert.equal(f.clients[0].inputs.length, 0);
  const leased = w.next(); port.post({ kind: "lease", takeover: false }); await leased;
  port.post({ kind: "input", bytes: new Uint8Array(2_097_152).buffer }); await turn();
  const refusal = w.next(); port.post({ kind: "input", bytes: new Uint8Array(1).buffer });
  assert.deepEqual(await refusal, { kind: "error", code: "E_INPUT_WINDOW", request: "terminal.input" });
  assert.equal(f.clients[0].inputs.length, 1);
});

test("messages before the first attach wait for it, so session.attach is the first frame", async (t) => {
  const f = fixture(t); const port = await f.open(); watch(port);
  port.post({ kind: "lease", takeover: false });
  port.post({ kind: "ack", through_seq: 3 });
  await turn();
  assert.equal(f.clients[0].requests.length, 0); assert.equal(f.clients[0].events.length, 0);
  port.post({ kind: "attach", after_seq: null });
  await turn();
  assert.deepEqual(f.clients[0].requests.map((r) => r.type), ["session.attach", "lease.acquire"]);
  assert.equal(f.clients[0].events.length, 1);
});

test("a lease request waits for a SUCCESSFUL attach: a refused attach then a retried one still gets the lease", async (t) => {
  // M15-C6 live finding: the first attach was refused, the held lease.acquire went out on an
  // unattached connection and failed, and the retried attach left the view without a lease.
  const f = fixture(t); const port = await f.open(); const w = watch(port);
  let refuse = true;
  f.clients[0].request = async function (type, body) {
    this.requests.push({ type, body });
    if (type === "session.attach" && refuse) { refuse = false; return { ok: false, error: { code: "E_HOST_LOST", message: "host link dropped", retryable: true } }; }
    return { ok: true, body: type === "lease.acquire" ? { lease_gen: 7 } : {} };
  };
  port.post({ kind: "attach", after_seq: null });
  port.post({ kind: "lease", takeover: false });
  await turn(); await turn();
  assert.deepEqual(f.clients[0].requests.map((r) => r.type), ["session.attach"], "no lease.acquire on an unattached connection");
  assert.equal(w.messages.at(-1).code, "E_HOST_LOST");
  assert.equal(w.messages.at(-1).retryable, true, "the bridge passes retryable through");
  port.post({ kind: "attach", after_seq: null }); // The view's retry.
  await turn(); await turn();
  assert.deepEqual(f.clients[0].requests.map((r) => r.type), ["session.attach", "session.attach", "lease.acquire"]);
  assert.deepEqual(w.messages.filter((m) => m.kind === "lease"), [{ kind: "lease", lease_gen: 7 }]);
});
