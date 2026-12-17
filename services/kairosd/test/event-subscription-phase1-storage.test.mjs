import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { uuidv7 } from "@kairos/storage";
import { eventEndpoint } from "./event-subscription-phase1-fixtures.mjs";
const events = (client) => client.events.filter((e) => e.type === "event");
async function until(predicate) {
  const end = Date.now() + 5_000;
  while (!predicate()) { if (Date.now() >= end) assert.fail("bounded real event condition did not settle"); await delay(5); }
}
async function create(client, name, command_id = uuidv7()) {
  const body = { command_id, name }; const response = await client.request("project.create", body);
  assert.equal(response.ok, true, JSON.stringify(response)); return { body, result: response.body };
}

test("real KSP subscribe before snapshot, atomic receipt replay and durable reconnect after storage reopen", { timeout: 30_000 }, async (t) => {
  const f = await eventEndpoint(t); const viewer = await f.connect();
  const subscription = await viewer.request("event.subscribe", { after: null, types: null }); assert.equal(subscription.ok, true);
  const created = await create(viewer, "snapshot overlap"); f.hub.notify();
  const snapshot = await viewer.request("project.list", { cursor: null, limit: 100 }); assert.equal(snapshot.ok, true);
  assert.ok(snapshot.body.projects.some((p) => p.project_id === created.result.project_id));
  await until(() => events(viewer).length === 1);
  assert.equal(events(viewer)[0].body.aggregate_id, created.result.project_id);
  assert.equal(events(viewer)[0].body.type, "project.created");
  const cursor = events(viewer)[0].body.cursor;
  const replay = await viewer.request("project.create", created.body); assert.equal(replay.ok, true);
  assert.equal(replay.body.receipt.replayed, true); assert.equal(replay.body.project_id, created.result.project_id);
  const durable = await f.store.all("SELECT e.seq,e.command_id,c.result_json FROM events e JOIN command_receipts c ON c.command_id=e.command_id WHERE e.aggregate_id=?", created.result.project_id);
  assert.equal(durable.length, 1); assert.equal(durable[0].command_id, created.body.command_id);
  assert.equal(JSON.parse(durable[0].result_json).project_id, created.result.project_id);
  viewer.close(); await viewer.closed;
  const writer = await f.connect([]); const offline = await create(writer, "while viewer is gone");
  await f.restart(); const resumed = await f.connect();
  const resubscribe = await resumed.request("event.subscribe", { after: cursor, types: null }); assert.equal(resubscribe.ok, true);
  await until(() => events(resumed).length === 1);
  assert.deepEqual(events(resumed).map((e) => e.body.aggregate_id), [offline.result.project_id]);
  const last = await create(resumed, "after reopen"); f.hub.notify(); await until(() => events(resumed).length === 2);
  assert.deepEqual(events(resumed).map((e) => e.body.aggregate_id), [offline.result.project_id, last.result.project_id]);
  assert.equal(new Set(events(resumed).map((e) => e.body.cursor)).size, 2);
  assert.deepEqual(resumed.violations, []); assert.deepEqual(viewer.violations, []);
});

test("real writer rollback exposes no state, semantic event or receipt; reader page/count share a cut", { timeout: 30_000 }, async (t) => {
  const f = await eventEndpoint(t); const client = await f.connect();
  await create(client, "before rollback");
  const before = await f.store.snapshot(); const bounds = await f.store.query("events.bounds");
  await assert.rejects(f.rollback(), (error) => error.code === "S_INTERNAL" && /fixture rollback after state and event/.test(error.message));
  const after = await f.store.snapshot(); assert.deepEqual(after, before);
  assert.deepEqual(await f.store.query("events.bounds"), bounds);
  const page = await f.store.query("events.after", { after: 0, limit: 1, types: ["project.created"], pendingLimit: 1_025 });
  assert.equal(page.pending, 1); assert.equal(page.events.length, 1); assert.equal(page.head, bounds.head);
  assert.ok(page.events.every((e) => e.seq >= page.floor && e.seq <= page.head));
});

test("real wire readiness and cursor refusals leave no subscription behind", { timeout: 30_000 }, async (t) => {
  const f = await eventEndpoint(t); const client = await f.connect();
  f.state("recovering"); const notReady = await client.request("event.subscribe", { after: null, types: null });
  assert.equal(notReady.ok, false); assert.equal(notReady.error.code, "E_NOT_READY"); assert.equal(f.hub.size, 0);
  f.state("ready"); const expired = await client.request("event.subscribe", { after: "foreign-store-cursor", types: null });
  assert.equal(expired.ok, false); assert.equal(expired.error.code, "E_CURSOR_EXPIRED"); assert.equal(f.hub.size, 0);
  assert.deepEqual(client.violations, []);
});

test("real wire overrun ends one subscription, then fresh subscribe and snapshot restore the full view", { timeout: 30_000 }, async (t) => {
  const f = await eventEndpoint(t, { eventQueueMax: 2 }); const client = await f.connect();
  const response = await client.request("event.subscribe", { after: null, types: null });
  assert.equal(response.ok, true); await until(() => f.pageReads > 0);
  const names = ["one", "two", "three"];
  for (const name of names) await create(client, name);
  f.hub.notify();
  await until(() => client.events.some((e) => e.type === "event.overrun"));
  const overrun = client.events.find((e) => e.type === "event.overrun");
  assert.equal(overrun.body.subscription_id, response.body.subscription_id); assert.equal(f.hub.size, 0);
  assert.deepEqual(events(client), []);
  const fresh = await client.request("event.subscribe", { after: null, types: null }); assert.equal(fresh.ok, true);
  const snapshot = await client.request("project.list", { cursor: null, limit: 100 }); assert.equal(snapshot.ok, true);
  // KAI-187: the snapshot also lists the built-in All project, which every database has.
  assert.deepEqual(snapshot.body.projects.map((p) => p.name).sort(), ["All", ...names].sort());
  const fourth = await create(client, "four"); f.hub.notify(); await until(() => events(client).length === 1);
  assert.equal(events(client)[0].body.subscription_id, fresh.body.subscription_id);
  assert.equal(events(client)[0].body.aggregate_id, fourth.result.project_id); assert.deepEqual(client.violations, []);
});

test("authenticated desktop and CLI with [] receive subscribed semantics but no unsolicited legacy state", { timeout: 30_000 }, async (t) => {
  const f = await eventEndpoint(t);
  const desktop = await f.connect([], "desktop"), cli = await f.connect([], "cli");
  const push = await f.connect(["event.push"], "desktop");
  for (const client of [desktop, cli]) {
    const reply = await client.request("event.subscribe", { after: null, types: null });
    assert.equal(reply.ok, true, JSON.stringify(reply));
  }
  const created = await create(push, "capability-free semantic subscription"); f.hub.notify();
  await until(() => events(desktop).length === 1 && events(cli).length === 1);
  for (const client of [desktop, cli]) assert.equal(events(client)[0].body.aggregate_id, created.result.project_id);
  // Root proposals preserve both existing registry capability fields. Use real legacy
  // broadcasts plus a response barrier to prove subscription did not grant push implicitly.
  f.broadcastLegacyState("daemon.state", { state: "ready", daemon_epoch: 1 });
  f.broadcastLegacyState("session.state", {
    session_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708191", runtime_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708192", runtime_epoch: 1,
    agent_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708193", task_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194", state: "running",
    cols: 80, rows: 24, head_seq: 0, fidelity: "declared", lease_gen: null, exit: null, remediation: null,
  });
  for (const client of [desktop, cli, push]) assert.equal((await client.request("project.list", { cursor: null, limit: 100 })).ok, true);
  for (const client of [desktop, cli]) {
    assert.equal(client.events.some((event) => ["daemon.state", "session.state"].includes(event.type)), false);
    assert.deepEqual(client.violations, []);
  }
  assert.ok(push.events.some((event) => event.type === "daemon.state"));
  assert.ok(push.events.some((event) => event.type === "session.state"));
  assert.deepEqual(push.violations, []);
});

test("real writer and capped SQL reader recover 1027 events from overrun resume_after with no skips or snapshot reset", { timeout: 30_000 }, async (t) => {
  const f = await eventEndpoint(t); const client = await f.connect([], "cli");
  const first = await client.request("event.subscribe", { after: null, types: null });
  assert.equal(first.ok, true); await until(() => f.pageReads > 0);
  const projects = await f.batch(1_027);
  const persisted = await f.store.all("SELECT seq,aggregate_id FROM events ORDER BY seq");
  assert.equal(persisted.length, 1_027);
  assert.deepEqual(persisted.map((row) => row.aggregate_id), projects.map((project) => project.project_id));
  f.hub.notify(); await until(() => client.events.some((event) => event.type === "event.overrun"));
  const overrun = client.events.find((event) => event.type === "event.overrun");
  assert.equal(overrun.body.resume_after, first.body.cursor); assert.equal(events(client).length, 0);
  const resumed = await client.request("event.subscribe", { after: overrun.body.resume_after, types: null });
  assert.equal(resumed.ok, true);
  await until(() => events(client).length === persisted.length);
  assert.deepEqual(events(client).map((event) => event.body.aggregate_id), persisted.map((row) => row.aggregate_id));
  assert.ok(events(client).every((event) => event.body.subscription_id === resumed.body.subscription_id));
  assert.equal(new Set(events(client).map((event) => event.body.cursor)).size, persisted.length);
  assert.equal(client.events.filter((event) => event.type === "event.overrun").length, 1);
  assert.equal(f.hub.limits.eventQueueMax, 1_024); assert.equal(f.hub.limits.pageSize, 256);
  assert.deepEqual(client.violations, []);
});
