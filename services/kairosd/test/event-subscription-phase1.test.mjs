import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { EventHub, encodeEventCursor, decodeEventCursor } from "../dist/ksp/events.js";
import { EventPriorityQueue } from "../dist/ksp/priority.js";

const scope = "private-fixture-store";
const id = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708191";
const row = (seq, type = "task.updated") => ({ seq, type, aggregate_type: "task", aggregate_id: id, schema_version: 1, occurred_at: 1_700_000_000_000, payload_json: JSON.stringify({ revision: seq }) });
async function until(predicate) {
  const end = Date.now() + 5_000;
  while (!predicate()) { if (Date.now() >= end) assert.fail("bounded event condition did not settle"); await delay(5); }
}
function memory() {
  const data = { rows: [], floor: 1, head: 0, reads: 0, gate: null, failure: false };
  return Object.assign(data, {
    append(type) { const event = row(++data.head, type); data.rows.push(event); return event; },
    async query(name, p = {}) {
      if (name === "events.bounds") return { floor: data.floor, head: data.head };
      assert.equal(name, "events.after"); data.reads += 1;
      if (data.gate) await data.gate;
      if (data.failure) { data.failure = false; throw new Error("reader unavailable"); }
      const matching = data.rows.filter((e) => e.seq >= data.floor && e.seq > p.after && (p.types === null || p.types.includes(e.type)));
      return { floor: data.floor, head: data.head, pending: Math.min(matching.length, p.pendingLimit), events: matching.slice(0, p.limit) };
    },
  });
}
function viewer() {
  const socket = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false, writableLength: 0 });
  const events = [];
  return { id: 1, socket, events, sendEvent(type, body) { if (socket.destroyed) return false; events.push({ type, body }); return true; }, close() { socket.destroyed = true; socket.emit("close"); } };
}
const context = (s) => ({ connectionId: s.id, socket: s.socket, role: "desktop", capabilities: new Set(["event.push"]), binding: null, readonly: false });
function fixture(t, limits = {}) {
  const reader = memory(), hub = new EventHub({ reader, cursorScope: scope, trace() {}, limits: { pollMs: 0, ...limits } });
  t.after(() => hub.close()); return { reader, hub };
}
async function subscribe(hub, s, after = null, types = null) { const reply = await hub.subscribe(context(s), s, { after, types }); hub.activate(s, reply.subscription_id); return reply; }

test("subscribe activation fences notify before ACK, and snapshot overlap remains an invalidation", { timeout: 10_000 }, async (t) => {
  const { reader, hub } = fixture(t); const s = viewer();
  const reply = await hub.subscribe(context(s), s, { after: null, types: null });
  reader.append(); hub.notify(); await new Promise(setImmediate);
  assert.equal(reader.reads, 0); assert.deepEqual(s.events, []);
  const snapshotRevision = reader.rows.at(-1).seq;
  hub.activate(s, reply.subscription_id);
  await until(() => s.events.length === 1);
  assert.equal(s.events[0].body.payload.revision, snapshotRevision, "signal may name state already visible in snapshot; never blindly apply a delta");
  assert.equal(s.events[0].body.subscription_id, reply.subscription_id);
});

test("resume after last applied cursor has no duplicate, gap or reordering; closed async loads stay fenced", { timeout: 10_000 }, async (t) => {
  const { reader, hub } = fixture(t, { pageSize: 1 }); const old = viewer(); await subscribe(hub, old);
  reader.append(); hub.notify(); await until(() => old.events.length === 1);
  const applied = old.events[0].body.cursor; old.close();
  reader.append(); reader.append(); const current = viewer(); await subscribe(hub, current, applied);
  await until(() => current.events.length === 2);
  assert.deepEqual(current.events.map((e) => decodeEventCursor(e.body.cursor, scope)), [2, 3]);
  let release; reader.gate = new Promise((resolve) => { release = resolve; });
  const readsBeforeClose = reader.reads;
  reader.append(); hub.notify(); await until(() => reader.reads > readsBeforeClose); current.close(); release();
  await new Promise(setImmediate); await new Promise(setImmediate);
  assert.equal(current.events.length, 2); assert.equal(hub.size, 0);
  assert.equal(current.socket.listenerCount("drain"), 0); assert.equal(current.socket.listenerCount("close"), 0);
});

test("expiry and pressured overrun require a new subscription before truthful state reload", { timeout: 10_000 }, async (t) => {
  const { reader, hub } = fixture(t, { eventQueueMax: 2, socketSendBudget: 10 });
  reader.append(); reader.append(); reader.floor = 2;
  const expiredViewer = viewer();
  await assert.rejects(hub.subscribe(context(expiredViewer), expiredViewer, { after: encodeEventCursor(0, scope), types: null }), (e) => e.error.code === "E_CURSOR_EXPIRED");
  const s = viewer(); const start = await subscribe(hub, s); s.socket.writableLength = 10;
  reader.append(); reader.append(); reader.append(); hub.notify();
  await until(() => s.events.some((e) => e.type === "event.overrun"));
  assert.equal(hub.size, 0); assert.equal(s.socket.listenerCount("drain"), 0);
  assert.equal(s.events[0].body.resume_after, start.cursor);
  const fresh = await subscribe(hub, s); const snapshot = reader.head;
  assert.equal(decodeEventCursor(fresh.cursor, scope), snapshot);
  s.socket.writableLength = 0; s.socket.emit("drain"); reader.append(); hub.notify();
  await until(() => s.events.some((e) => e.type === "event"));
  assert.equal(s.events.at(-1).body.payload.revision, snapshot + 1);
});

test("filtered lag counts matching rows; drain resumes exactly at the unsent cursor", { timeout: 10_000 }, async (t) => {
  const { reader, hub } = fixture(t, { eventQueueMax: 2, socketSendBudget: 10 }); const s = viewer();
  await subscribe(hub, s, null, ["task.updated"]); s.socket.writableLength = 10;
  for (let i = 0; i < 20; i += 1) reader.append("agent.updated"); reader.append(); hub.notify();
  await until(() => s.socket.listenerCount("drain") === 1);
  assert.equal(hub.stats.overruns, 0); assert.deepEqual(s.events, []);
  s.socket.writableLength = 0; s.socket.emit("drain"); await until(() => s.events.length === 1);
  assert.equal(decodeEventCursor(s.events[0].body.cursor, scope), 21);
});

test("one page per turn keeps another viewer/control callback runnable; transient reads do not move cursors", { timeout: 10_000 }, async (t) => {
  const { reader, hub } = fixture(t, { pageSize: 2 }); const s = viewer(); await subscribe(hub, s);
  for (let i = 0; i < 13; i += 1) reader.append(); reader.failure = true;
  hub.notify(); await until(() => hub.stats.readFailures === 1); assert.deepEqual(s.events, []);
  hub.notify(); const seenAtControl = await new Promise((resolve) => setImmediate(() => resolve(s.events.length)));
  assert.ok(seenAtControl < 13); await until(() => s.events.length === 13);
  assert.deepEqual(s.events.map((e) => decodeEventCursor(e.body.cursor, scope)), Array.from({ length: 13 }, (_, i) => i + 1));
});

test("inactive subscriptions count toward the connection bound and clean up without activation", async (t) => {
  const { hub } = fixture(t, { maxSubscriptions: 2 }); const s = viewer();
  await hub.subscribe(context(s), s, { after: null, types: null }); await hub.subscribe(context(s), s, { after: null, types: null });
  await assert.rejects(hub.subscribe(context(s), s, { after: null, types: null }), (e) => e.error.code === "E_TOO_MANY_REQUESTS");
  s.close(); assert.equal(hub.size, 0); hub.notify();
  assert.equal(decodeEventCursor(encodeEventCursor(2, scope), "other-store"), null);
  assert.equal(decodeEventCursor("not-canonical", scope), null);
});

test("priority sender bounds coalescing, counts telemetry drops and sends recovery control under pressure", () => {
  const sent = [], failures = []; let bufferedBytes = 10;
  const transport = { writable: true, get bufferedBytes() { return bufferedBytes; }, write: (frame) => { sent.push(frame.toString()); return true; }, fail: (reason) => failures.push(reason) };
  const q = new EventPriorityQueue(transport, 10);
  assert.equal(q.offer("session.state", { session_id: id }, Buffer.from("old")), "queued");
  assert.equal(q.offer("session.state", { session_id: id }, Buffer.from("new")), "queued");
  assert.equal(q.pendingCount, 1); assert.equal(q.stats.coalesced, 1);
  assert.equal(q.offer("event", {}, Buffer.from("row")), "backpressured");
  assert.equal(q.offer("usage.record", {}, Buffer.from("metric")), "dropped"); assert.equal(q.stats.dropped, 1);
  assert.equal(q.offer("event.overrun", {}, Buffer.from("control")), "sent"); assert.deepEqual(sent, ["control"]);
  bufferedBytes = 0; q.flush(); assert.deepEqual(sent, ["control", "new"]); assert.equal(q.pendingBytes, 0);
  bufferedBytes = 10; q.offer("session.state", { session_id: "other" }, Buffer.alloc(11));
  assert.equal(failures.length, 1); assert.equal(q.pendingBytes, 0);
});

test("a refused durable send emits recovery without advancing the accepted cursor", { timeout: 10_000 }, async (t) => {
  const { reader, hub } = fixture(t); const s = viewer(); const original = s.sendEvent;
  s.sendEvent = (type, body) => type === "event" ? false : original(type, body);
  const reply = await subscribe(hub, s); reader.append(); hub.notify();
  await until(() => s.events.length === 1);
  assert.equal(s.events[0].type, "event.overrun"); assert.equal(s.events[0].body.resume_after, reply.cursor);
  assert.equal(hub.stats.delivered, 0); assert.equal(hub.size, 0);
});

test("malformed durable rows require recovery instead of silently skipping data", { timeout: 10_000 }, async (t) => {
  const { reader, hub } = fixture(t); const s = viewer(); const reply = await subscribe(hub, s);
  reader.append(); reader.rows[0].payload_json = "null"; hub.notify(); await until(() => s.events.length === 1);
  assert.equal(s.events[0].type, "event.overrun"); assert.equal(s.events[0].body.resume_after, reply.cursor);
  assert.equal(hub.stats.delivered, 0); assert.equal(hub.size, 0);
});

test("hub accepts capability-free desktop/CLI subscriptions and keeps hook refusal", { timeout: 10_000 }, async (t) => {
  const { reader, hub } = fixture(t); const viewers = [];
  for (const role of ["desktop", "cli"]) {
    const s = viewer(); viewers.push(s);
    const request = { ...context(s), role, capabilities: new Set() };
    const reply = await hub.subscribe(request, s, { after: null, types: null });
    hub.activate(s, reply.subscription_id);
  }
  const hook = viewer();
  await assert.rejects(hub.subscribe({ ...context(hook), role: "hook", capabilities: new Set() }, hook, { after: null, types: null }), (error) => error.error.code === "E_ROLE_FORBIDDEN");
  reader.append(); hub.notify(); await until(() => viewers.every((s) => s.events.length === 1));
  assert.equal(hub.size, 2);
});

test("overrun recovery streams more than 1024 retained events from resume_after without a snapshot or cursor loop", { timeout: 10_000 }, async (t) => {
  const { reader, hub } = fixture(t); const s = viewer(); const pageSizes = [];
  const query = reader.query;
  reader.query = async (...args) => { const page = await query(...args); if (args[0] === "events.after") pageSizes.push(page.events.length); return page; };
  const first = await subscribe(hub, s); s.socket.writableLength = hub.limits.socketSendBudget;
  const count = 1_027;
  for (let i = 0; i < count; i += 1) reader.append(); hub.notify();
  await until(() => s.events.some((event) => event.type === "event.overrun"));
  const overrun = s.events.find((event) => event.type === "event.overrun");
  assert.equal(overrun.body.resume_after, first.cursor); assert.equal(hub.size, 0);
  const resumed = await subscribe(hub, s, overrun.body.resume_after);
  await until(() => s.socket.listenerCount("drain") === 1);
  assert.equal(hub.stats.overruns, 1); assert.equal(s.events.filter((event) => event.type === "event").length, 0);
  s.socket.writableLength = 0; s.socket.emit("drain");
  await until(() => s.events.filter((event) => event.type === "event").length === count);
  const delivered = s.events.filter((event) => event.type === "event");
  assert.deepEqual(delivered.map((event) => decodeEventCursor(event.body.cursor, scope)), Array.from({ length: count }, (_, i) => i + 1));
  assert.ok(delivered.every((event) => event.body.subscription_id === resumed.subscription_id));
  assert.equal(hub.stats.overruns, 1, "resuming the same retained history must progress instead of overrunning again");
  assert.equal(new Set(delivered.map((event) => event.body.cursor)).size, count);
  assert.equal(hub.limits.eventQueueMax, 1_024); assert.ok(pageSizes.every((size) => size <= hub.limits.pageSize));
});
