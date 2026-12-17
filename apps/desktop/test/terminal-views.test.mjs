// Terminal views on the renderer side of the bridge (M13 section 9.3, 1.9a
// addition 3; M15 sections 3.2 and 5.3): one connection per view, the port
// table, stop-and-wait input, lease handling, and close reporting. A fake
// OpenConnection stands in for the Rust relay's ksp_open.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LEASE_KEEP_TRIES, LEASE_RETRY_MS, LEASE_SETTLE_MS } from "@kairos/ksp/browser";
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

test("foreign runtime acknowledgements do not release queued input, and fencing by another client ends input", async (t) => {
  const f = fixture(t); const port = await f.open(); const w = watch(port); await attach(port, w);
  const leased = w.next(); port.post({ kind: "lease", takeover: false }); await leased;
  port.post({ kind: "input", bytes: new TextEncoder().encode("one").buffer });
  port.post({ kind: "input", bytes: new TextEncoder().encode("two").buffer }); await turn();
  f.connections[0].onEvent({ type: "terminal.input_ack", body: { ...key, runtime_epoch: 2, through_input_seq: 1 } });
  assert.equal(f.clients[0].inputs.length, 1);
  f.connections[0].onEvent({ type: "terminal.input_ack", body: { ...key, through_input_seq: 1 } });
  assert.equal(f.clients[0].inputs.length, 2);
  const asked = [];
  f.clients[0].request = async (type, body) => { asked.push({ type, takeover: body.takeover }); return { ok: false, error: { code: "E_LEASE_HELD", message: "held", retryable: true } }; };
  f.connections[0].onEvent({ type: "terminal.input_ack", body: { ...key, through_input_seq: 1, error: "E_LEASE_FENCED" } });
  port.post({ kind: "input", bytes: new TextEncoder().encode("must drop").buffer }); await turn();
  port.post({ kind: "input", bytes: new TextEncoder().encode("must drop too").buffer }); await turn();
  assert.equal(f.clients[0].inputs.length, 2);
  assert.deepEqual(asked, [{ type: "lease.acquire", takeover: false }], "asked once, never with takeover");
  assert.deepEqual(w.messages.at(-1), { kind: "input_ack", through_input_seq: 1, error: "E_LEASE_FENCED" });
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

// KAI-240: kairosd takes the lease to type a message and gives it back after the Enter.
const DELIVERING = { ok: false, error: { code: "E_LEASE_HELD", message: "Kairos is typing", retryable: true, details: { holder: "kairosd" } } };
async function leased(t, answers) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { clients, connections, open } = fixture(t);
  const port = await open();
  const w = watch(port);
  await attach(port, w);
  const lease = w.next();
  port.post({ kind: "lease", takeover: false });
  assert.equal((await lease).kind, "lease");
  const client = clients[0];
  const asked = [];
  const before = client.request;
  client.request = async (type, body) => {
    if (type !== "lease.acquire") return before.call(client, type, body);
    asked.push(body.takeover);
    return answers.length > 1 ? answers.shift() : answers[0];
  };
  return {
    client, port, w, asked,
    type: async (text) => { port.post({ kind: "input", bytes: new TextEncoder().encode(text).buffer }); await turn(); },
    ack: async (through, error) => { connections[0].onEvent({ type: "terminal.input_ack", body: { ...key, through_input_seq: through, ...(error ? { error } : {}) } }); await turn(); },
    sent: () => client.inputs.map(([, seq, gen, payload]) => [seq, gen, new TextDecoder().decode(payload)]),
    later: async (ms) => { t.mock.timers.tick(ms); await turn(); },
  };
}
const lost = (w) => w.messages.filter((m) => m.error === "E_LEASE_FENCED" || m.kind === "lease_error" || m.kind === "error");

test("a delivery in progress: the keys wait for it, go out in order and once, and the view hears of nothing", async (t) => {
  const v = await leased(t, [DELIVERING, DELIVERING, { ok: true, body: { lease_gen: 3 } }]);
  await v.type("a"); await v.type("b");
  await v.ack(0, "E_LEASE_FENCED");
  await v.type("c");
  await v.later(LEASE_RETRY_MS);
  await v.type("d");
  assert.equal(v.sent().length, 1, "nothing is typed while kairosd types");
  await v.later(LEASE_RETRY_MS);
  assert.equal(v.sent().length, 1, "not in the same breath as the delivery's Enter");
  await v.type("e");
  await v.later(LEASE_SETTLE_MS);
  for (const through of [2, 3, 4, 5, 6]) await v.ack(through);
  assert.deepEqual(v.sent(), [[1, 1, "a"], [2, 3, "a"], [3, 3, "b"], [4, 3, "c"], [5, 3, "d"], [6, 3, "e"]]);
  assert.deepEqual(v.asked, [false, false, false]);
  assert.deepEqual(lost(v.w), []);
});

test("a resize refused during a delivery keeps the keys typed behind it, and the view fits again", async (t) => {
  const v = await leased(t, [{ ok: true, body: { lease_gen: 3 } }]);
  const before = v.client.request;
  v.client.request = async (type, body) => (type === "terminal.resize" ? { ok: false, error: { code: "E_LEASE_FENCED", message: "fenced", retryable: false } } : before(type, body));
  v.port.post({ kind: "resize", cols: 90, rows: 30 });
  await v.type("x");
  await v.ack(1, "E_LEASE_FENCED");
  await turn();
  await v.later(LEASE_SETTLE_MS);
  assert.deepEqual(v.sent().at(-1).slice(1), [3, "x"]);
  assert.ok(v.w.messages.filter((m) => m.kind === "lease").length >= 2, "the lease message makes the view fit again");
  assert.deepEqual(lost(v.w), []);
});

test("someone takes the input during a delivery: they keep it, and the kept keys are dropped", async (t) => {
  const v = await leased(t, [DELIVERING, { ok: false, error: { code: "E_LEASE_HELD", message: "held", retryable: true } }]);
  await v.type("y");
  await v.ack(0, "E_LEASE_FENCED");
  await v.later(LEASE_RETRY_MS);
  assert.deepEqual(lost(v.w), [{ kind: "input_ack", through_input_seq: 0, error: "E_LEASE_FENCED" }]);
  await v.later(60_000);
  assert.deepEqual(v.asked, [false, false], "it stops asking");
  assert.deepEqual(v.sent(), [[1, 1, "y"]]);
});

test("a delivery that hangs: the view is told once, the old keys are never typed, and it recovers by itself", async (t) => {
  const answers = [DELIVERING];
  const v = await leased(t, answers);
  await v.type("y");
  await v.ack(0, "E_LEASE_FENCED");
  for (let i = 0; i < LEASE_KEEP_TRIES + 5; i += 1) await v.later(LEASE_RETRY_MS);
  assert.equal(lost(v.w).length, 1);
  answers[0] = { ok: true, body: { lease_gen: 5 } };
  await v.later(LEASE_RETRY_MS);
  assert.deepEqual(v.w.messages.at(-1), { kind: "lease", lease_gen: 5 });
  await v.later(LEASE_SETTLE_MS);
  await v.type("z");
  assert.deepEqual(v.sent(), [[1, 1, "y"], [2, 5, "z"]]);
});

test("giving control back closes the connection, which is the release, whatever the bridge was doing (KAI-240)", async (t) => {
  // Holding it; refused and asking; told it is lost and still asking; a grant that arrives afterwards.
  const cases = { holding: [[{ ok: true, body: { lease_gen: 5 } }], 0], asking: [[DELIVERING], 1], told: [[DELIVERING], LEASE_KEEP_TRIES + 2], late: [[], 0] };
  for (const [name, [answers, tries]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      let grant = () => {};
      if (name === "late") answers.push(new Promise((resolve) => { grant = resolve; }));
      const v = await leased(t, answers);
      if (name !== "holding") { await v.type("y"); await v.ack(0, "E_LEASE_FENCED"); }
      for (let i = 0; i < tries; i += 1) await v.later(LEASE_RETRY_MS);
      v.port.post({ kind: "release" });
      await turn();
      const asked = v.asked.length, sent = v.sent().length, leases = v.w.messages.filter((m) => m.kind === "lease").length;
      grant({ ok: true, body: { lease_gen: 9 } });
      await v.later(60_000);
      assert.equal(v.client.closes, 1, "the input went back");
      assert.deepEqual(v.w.messages.at(-1), { kind: "closed", reason: "released", input_dropped: false });
      assert.deepEqual([v.asked.length, v.sent().length], [asked, sent], "nothing is asked or typed afterwards");
      if (name === "late") assert.deepEqual([asked, leases], [1, 1], "asked, and the answer came too late");
    });
  }
});

test("a view that only watches has nothing to give back, so its terminal does not reload", async (t) => {
  const { clients, open } = fixture(t);
  const port = await open();
  const w = watch(port);
  await attach(port, w);
  port.post({ kind: "release" });
  await turn();
  assert.equal(clients[0].closes, 0);
});
