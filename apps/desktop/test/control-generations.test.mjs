// Control connection generations (M16 section 3.1): replaced connections, foreign
// subscriptions, and concurrent loads never mix load_ids.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ControlConnection } from "../dist/renderer/bridge/control.js";
const turn = () => new Promise((resolve) => setImmediate(resolve));
function fixture(t, script) {
  const clients = []; const messages = []; let subscriptions = 0;
  const control = new ControlConnection(async (_kind, handlers) => {
    let disconnect;
    const client = {
      closed: new Promise((resolve) => { disconnect = resolve; }),
      requests: [], close() { disconnect(); },
      emit: (event) => handlers.onEvent(event),
      request: async (type, body) => {
        client.requests.push({ type, body });
        const subscription = `0193a6f0-7c1e-7d2a-9b3c-${String(++subscriptions).padStart(12, "0")}`;
        client.subscription = subscription;
        const result = { ok: true, body: { subscription_id: subscription, cursor: `opaque-${subscriptions}` } };
        return script ? script({ client, type, body, result }) : result;
      },
    };
    clients.push(client); return { conn: client, hello: { daemon_epoch: 1, daemon_state: "ready" } };
  }, (message) => messages.push(message));
  t.after(() => control.close());
  return { control, clients, messages };
}
const event = (client, name = "agent.status_changed") => ({ v: 1, kind: "evt", type: "event", body: {
  subscription_id: client.subscription, cursor: "opaque-event", type: name, aggregate_type: "agent", aggregate_id: "a1", payload: { agent_id: "a1", task_id: "t1" },
} });

test("the actual control consumer sends explicit null types and retains events before subscribe resolves", async (t) => {
  const f = fixture(t, ({ client, body, result }) => {
    assert.deepEqual(body, { after: null, types: null });
    client.emit(event(client)); return result;
  });
  const { load_id } = await f.control.beginLoad();
  assert.equal(f.clients[0].requests.length, 1);
  assert.equal(f.messages.length, 1); assert.equal(f.messages[0].load_id, load_id);
  assert.equal(f.messages[0].event.body.type, "agent.status_changed");
});

test("events and close callbacks from a replaced connection never reach the new load", async (t) => {
  const f = fixture(t); const first = await f.control.beginLoad(); const second = await f.control.beginLoad();
  assert.notEqual(first.load_id, second.load_id);
  f.clients[0].emit(event(f.clients[0])); f.clients[0].close();
  f.clients[1].emit(event(f.clients[1])); await turn();
  assert.equal(f.messages.length, 1); assert.equal(f.messages[0].load_id, second.load_id);
});

test("a foreign subscription cannot send events or end the active subscription", async (t) => {
  const f = fixture(t); await f.control.beginLoad(); const current = f.clients[0];
  current.emit({ ...event(current), body: { ...event(current).body, subscription_id: "foreign" } });
  current.emit({ v: 1, kind: "evt", type: "event.overrun", body: { subscription_id: "foreign", resume_after: "opaque" } });
  assert.equal(f.messages.length, 0); assert.equal(f.control.state.subscribed, true);
  current.emit({ v: 1, kind: "evt", type: "event.overrun", body: { subscription_id: current.subscription, resume_after: "opaque" } });
  assert.equal(f.messages.length, 1); assert.equal(f.messages[0].reason, "overrun");
  assert.equal(f.control.state.subscribed, false);
  await f.control.beginLoad();
  assert.equal(current.requests.length, 2); assert.deepEqual(current.requests[1].body, { after: null, types: null });
});

test("concurrent load requests serialize subscription replacement instead of mixing generations", async (t) => {
  const f = fixture(t); const [first, second] = await Promise.all([f.control.beginLoad(), f.control.beginLoad()]);
  assert.notEqual(first.load_id, second.load_id); assert.equal(f.clients.length, 2);
  f.clients[1].emit(event(f.clients[1])); assert.equal(f.messages[0].load_id, second.load_id);
});

test("renderer lifecycle reset closes the control and rejects old callbacks without permanently disabling the app", async (t) => {
  const f = fixture(t); await f.control.beginLoad(); f.control.reset();
  f.clients[0].emit(event(f.clients[0])); await turn(); assert.equal(f.messages.length, 0);
  const next = await f.control.beginLoad(); assert.equal(next.subscribed, true);
  f.clients[1].emit(event(f.clients[1])); assert.equal(f.messages[0].load_id, next.load_id);
});

test("malformed subscribe metadata never claims an active live subscription", async (t) => {
  const f = fixture(t, () => ({ ok: true, body: {} }));
  await assert.rejects(f.control.beginLoad(), /subscription_id and cursor are required/);
  assert.equal(f.control.state.state, "disconnected");
});
