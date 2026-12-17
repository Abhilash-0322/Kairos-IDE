// KAI-091 lane 3: the list model carries the task-card fields and handles
// task.created and task.updated from the event stream, with no polling
// (M16-C2, M16-C4). The subscribe-then-snapshot contract is load-model.test.mjs's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ListModel } from "../dist/renderer/load.js";
import { FakeBridge, PROJECT, agentView, taskView } from "./fake-bridge.mjs";

const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function seeded() {
  const bridge = new FakeBridge();
  const db = new Map();
  const put = (t) => db.set(t.task_id, t);
  put(taskView({ task_id: "t1", order_key: "b0", key: "KAI-1", summary: "What: one", priority: "high", pinned: false, updated_at: "2026-11-26T10:00:00.000Z", agents: [agentView({ task_id: "t1" })] }));
  put(taskView({ task_id: "t2", order_key: "a0", key: "KAI-2", priority: "low", pinned: true }));
  put(taskView({ task_id: "t9", order_key: "c0", status: "resolved", key: "KAI-9" }));
  bridge.on("project.list", async () => ({ projects: [PROJECT], next_cursor: null }));
  bridge.on("task.list", async (body) => ({ tasks: [...db.values()].filter((t) => body.statuses.includes(t.status)).map(({ agents: _a, ...row }) => row), next_cursor: null }));
  bridge.on("task.get", async (body) => ({ task: db.get(body.task_id) }));
  bridge.on("attention.list", async () => ({ records: [], next_cursor: null }));
  return { bridge, db, put };
}

async function loaded() {
  const s = seeded();
  const model = new ListModel(s.bridge);
  s.bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  return { ...s, model };
}

test("the snapshot carries summary, priority, pinned, key, and updated_at, and records a sync time", async () => {
  const before = Date.now();
  const { model } = await loaded();
  const t1 = model.current.tasks.find((t) => t.task_id === "t1");
  assert.equal(t1.summary, "What: one");
  assert.equal(t1.priority, "high");
  assert.equal(t1.key, "KAI-1");
  assert.equal(t1.updated_at, "2026-11-26T10:00:00.000Z");
  assert.equal(model.current.tasks.find((t) => t.task_id === "t2").pinned, true);
  assert.ok(model.current.syncedAt >= before);
});

test("task.created re-reads the new task by ID only; the card appears", async () => {
  const { bridge, model, put } = await loaded();
  const getsBefore = bridge.callsOf("task.get").length;
  put(taskView({ task_id: "t3", order_key: "d0", key: "KAI-3", title: "New one", status: "backlog" }));
  bridge.event(model.current.loadId, "task.created", { type: "task.created", aggregate_type: "task", aggregate_id: "t3", payload: { task_id: "t3", project_id: "p1" } });
  await settle(5);
  const gets = bridge.callsOf("task.get").slice(getsBefore).map((c) => c.body.task_id);
  assert.deepEqual(gets, ["t3"]);
  assert.equal(bridge.callsOf("task.list").length, 1, "only the snapshot listed tasks");
  assert.deepEqual(model.current.tasks.map((t) => t.task_id), ["t2", "t1", "t3"]);
});

test("task.created in another project reads nothing", async () => {
  const { bridge, model } = await loaded();
  const calls = bridge.calls.length;
  bridge.event(model.current.loadId, "task.created", { type: "task.created", aggregate_type: "task", aggregate_id: "x", payload: { task_id: "x", project_id: "other" } });
  await settle(5);
  assert.equal(bridge.calls.length, calls);
});

test("task.updated re-reads a shown task; a resolve moves it out of Focus", async () => {
  const { bridge, model, db, put } = await loaded();
  put({ ...db.get("t1"), status: "resolved", revision: 2 });
  bridge.event(model.current.loadId, "task.updated", { type: "task.updated", aggregate_type: "task", aggregate_id: "t1", payload: { task_id: "t1", changed: { status: "resolved" }, revision: 2 } });
  await settle(5);
  assert.deepEqual(model.current.tasks.map((t) => t.task_id), ["t2"]);
});

test("a reopen elsewhere (resolved to qa) moves the task from loaded Completed to Focus, whatever the payload", async () => {
  const { bridge, model, put } = await loaded();
  await model.expandClosed();
  put(taskView({ task_id: "t9", order_key: "c0", status: "qa", revision: 3 }));
  bridge.event(model.current.loadId, "task.updated", { type: "task.updated", aggregate_type: "task", aggregate_id: "t9", payload: { task_id: "t9", revision: 3 } });
  await settle(5);
  assert.ok(model.current.tasks.some((t) => t.task_id === "t9" && t.status === "qa"));
  assert.deepEqual(model.current.closedTasks, []);
});

test("a close elsewhere moves the task from Focus into loaded Completed", async () => {
  const { bridge, model, db, put } = await loaded();
  await model.expandClosed();
  put({ ...db.get("t2"), status: "cancelled", revision: 2 });
  bridge.event(model.current.loadId, "task.updated", { type: "task.updated", aggregate_type: "task", aggregate_id: "t2", payload: { task_id: "t2", changed: { status: "cancelled" }, revision: 2, cause: "stage" } });
  await settle(5);
  assert.deepEqual(model.current.tasks.map((t) => t.task_id), ["t1"]);
  assert.deepEqual(model.current.closedTasks.map((t) => [t.task_id, t.status]), [["t2", "cancelled"], ["t9", "resolved"]]);
});

test("an event on a loaded Completed task re-reads it", async () => {
  const { bridge, model } = await loaded();
  await model.expandClosed();
  const before = bridge.callsOf("task.get").filter((c) => c.body.task_id === "t9").length;
  bridge.event(model.current.loadId, "task.updated", { type: "task.updated", aggregate_type: "task", aggregate_id: "t9", payload: { task_id: "t9", changed: { title: "Old" }, revision: 2 } });
  await settle(5);
  assert.equal(bridge.callsOf("task.get").filter((c) => c.body.task_id === "t9").length, before + 1);
});

test("applyTask merges a task.update response, keeps agent rows, and ignores older revisions", async () => {
  const { model, bridge } = await loaded();
  const calls = bridge.calls.length;
  model.applyTask(taskView({ task_id: "t1", order_key: "0V", revision: 2, priority: "critical" }));
  const t1 = model.current.tasks.find((t) => t.task_id === "t1");
  assert.equal(t1.priority, "critical");
  assert.equal(t1.agents.length, 1, "the response has no agents; the shown rows stay");
  assert.deepEqual(model.current.tasks.map((t) => t.task_id), ["t1", "t2"], "re-sorted by the new order_key");
  model.applyTask(taskView({ task_id: "t1", order_key: "zz", revision: 1 }));
  assert.equal(model.current.tasks.find((t) => t.task_id === "t1").order_key, "0V");
  model.applyTask(taskView({ task_id: "t1", order_key: "0V", status: "resolved", revision: 3 }));
  assert.deepEqual(model.current.tasks.map((t) => t.task_id), ["t2"]);
  assert.equal(bridge.calls.length, calls, "applying a response reads nothing");
});

test("refreshTask is one user-action read of one task", async () => {
  const { model, bridge } = await loaded();
  const calls = bridge.calls.length;
  model.refreshTask("t2");
  await settle(5);
  assert.deepEqual(bridge.calls.slice(calls).map((c) => `${c.type}:${c.body.task_id}`), ["task.get:t2"]);
});

test("an idle loaded model sends no request (M16-C4)", async () => {
  const { model, bridge } = await loaded();
  const calls = bridge.calls.length;
  await settle(50);
  assert.equal(bridge.calls.length, calls);
  assert.equal(model.current.phase, "ready");
});

test("a reopen leaves the loaded Completed list and returns to Focus in one publish", async () => {
  const { model } = await loaded();
  await model.expandClosed();
  assert.deepEqual(model.current.closedTasks.map((t) => t.task_id), ["t9"]);
  model.applyTask(taskView({ task_id: "t9", order_key: "c0", status: "backlog", revision: 2 }));
  assert.deepEqual(model.current.closedTasks, []);
  assert.ok(model.current.tasks.some((t) => t.task_id === "t9"));
});

test("task.updated for another project reads nothing, and finished re-reads leave no entries (M16 section 3.3)", async () => {
  const { bridge, model } = await loaded();
  const calls = bridge.calls.length;
  for (let i = 0; i < 50; i += 1) {
    bridge.event(model.current.loadId, "task.updated", { type: "task.updated", aggregate_type: "task", aggregate_id: `o${i}`, payload: { task_id: `o${i}`, changed: { title: "x" }, revision: 2 } });
  }
  await settle(5);
  assert.equal(bridge.calls.length, calls);
  bridge.event(model.current.loadId, "task.updated", { type: "task.updated", aggregate_type: "task", aggregate_id: "t1", payload: { task_id: "t1", changed: { title: "y" }, revision: 2 } });
  await settle(5);
  assert.equal(model.rereads.size, 0, "the coalescing map holds only in-flight keys");
});

test("an unseen task is re-read only for a reopen while Completed is not loaded", async () => {
  const { bridge, model, put } = await loaded();
  put(taskView({ task_id: "t9", order_key: "c0", status: "qa", revision: 3 }));
  let calls = bridge.calls.length;
  // A close of an unseen task, or an update without a status, reads nothing.
  bridge.event(model.current.loadId, "task.updated", { type: "task.updated", aggregate_type: "task", aggregate_id: "x1", payload: { task_id: "x1", changed: { status: "resolved" }, revision: 2 } });
  bridge.event(model.current.loadId, "task.updated", { type: "task.updated", aggregate_type: "task", aggregate_id: "x2", payload: { task_id: "x2", revision: 2 } });
  await settle(5);
  assert.equal(bridge.calls.length, calls);
  // A reopen (resolved -> qa) with Completed not loaded: one task.get, then Focus.
  bridge.event(model.current.loadId, "task.updated", { type: "task.updated", aggregate_type: "task", aggregate_id: "t9", payload: { task_id: "t9", changed: { status: "qa" }, revision: 3, cause: "update" } });
  await settle(5);
  assert.deepEqual(bridge.calls.slice(calls).map((c) => `${c.type}:${c.body.task_id}`), ["task.get:t9"]);
  assert.ok(model.current.tasks.some((t) => t.task_id === "t9" && t.status === "qa"));
  // With Completed loaded, an unseen task is another project's: no read.
  await model.expandClosed();
  calls = bridge.calls.length;
  bridge.event(model.current.loadId, "task.updated", { type: "task.updated", aggregate_type: "task", aggregate_id: "o1", payload: { task_id: "o1", changed: { status: "backlog" }, revision: 2 } });
  await settle(5);
  assert.equal(bridge.calls.length, calls);
});

test("a late task.get never reverts a newer applied revision; equal revisions still apply", async () => {
  const { bridge, model, db } = await loaded();
  let release;
  const gate = new Promise((r) => (release = r));
  const old = db.get("t1");
  bridge.on("task.get", async () => { await gate; return { task: { ...old, revision: 1, title: "stale" } }; });
  model.refreshTask("t1");
  await settle(1);
  model.applyTask(taskView({ task_id: "t1", order_key: "b0", revision: 2, title: "fresh" }));
  release();
  await settle(5);
  const t1 = model.current.tasks.find((t) => t.task_id === "t1");
  assert.equal(t1.revision, 2);
  assert.equal(t1.title, "fresh");
  bridge.on("task.get", async () => ({ task: { ...old, revision: 2, title: "fresh", agents: [] } }));
  model.refreshTask("t1");
  await settle(5);
  assert.deepEqual(model.current.tasks.find((t) => t.task_id === "t1").agents, [], "same revision with new agent rows applies");
});

test("a failed Completed load records an error, Retry clears it, and a reload resets the list", async () => {
  const { bridge, model } = await loaded();
  const list = bridge.handlers.get("task.list");
  bridge.on("task.list", async (body) => body.statuses.includes("resolved") ? Object.assign(new Error("boom"), { code: "E_INTERNAL" }) : list(body));
  await model.expandClosed();
  assert.equal(model.current.closedTasks, null);
  assert.match(model.current.closedError, /Completed tasks did not load: boom/);
  bridge.on("task.list", list);
  await model.expandClosed();
  assert.equal(model.current.closedError, null);
  assert.deepEqual(model.current.closedTasks.map((t) => t.task_id), ["t9"]);
  await model.load();
  assert.equal(model.current.closedTasks, null, "a load resets Completed; the rail reloads it while its tab shows");
});

test("concurrent Completed loads send one task.list", async () => {
  const { bridge, model } = await loaded();
  const before = bridge.callsOf("task.list").length;
  await Promise.all([model.expandClosed(), model.expandClosed()]);
  assert.equal(bridge.callsOf("task.list").length, before + 1);
});

test("a reopen during a Completed load shows the task once, in Focus; a newer close during it shows it once, in Completed", async () => {
  const { bridge, model, put, db } = await loaded();
  const list = bridge.handlers.get("task.list");
  let release;
  const gate = new Promise((r) => (release = r));
  const snapshot = [...db.values()].filter((t) => t.status === "resolved").map((t) => ({ ...t }));
  bridge.on("task.list", async (body) => {
    if (!body.statuses.includes("resolved")) return list(body);
    await gate;
    return { tasks: snapshot.concat([{ ...db.get("t2"), status: "cancelled", revision: 9 }]).map(({ agents: _a, ...row }) => row), next_cursor: null };
  });
  const loading = model.expandClosed();
  put(taskView({ task_id: "t9", order_key: "c0", status: "backlog", revision: 2 }));
  model.applyTask(taskView({ task_id: "t9", order_key: "c0", status: "backlog", revision: 2 }));
  assert.ok(model.current.tasks.some((t) => t.task_id === "t9"), "the reopen reached Focus first");
  release();
  await loading;
  assert.ok(model.current.tasks.some((t) => t.task_id === "t9"));
  assert.ok(!model.current.closedTasks.some((t) => t.task_id === "t9"), "the stale resolved row is dropped");
  assert.ok(model.current.closedTasks.some((t) => t.task_id === "t2"), "a newer close wins over the open row");
  assert.ok(!model.current.tasks.some((t) => t.task_id === "t2"));
});

test("agent.updated re-reads that agent with agent.get and patches its row; unshown agents read nothing", async () => {
  const { bridge, model, db } = await loaded();
  const a1 = db.get("t1").agents[0];
  bridge.on("agent.get", async (body) => ({ agent: { ...a1, agent_id: body.agent_id, title: "Schedule reminders", description: "Writes the notification scheduler", revision: 3 } }));
  const calls = bridge.calls.length;
  bridge.event(model.current.loadId, "agent.updated", { type: "agent.updated", aggregate_type: "agent", aggregate_id: a1.agent_id, payload: { agent_id: a1.agent_id, task_id: "t1", revision: 3 } });
  bridge.event(model.current.loadId, "agent.updated", { type: "agent.updated", aggregate_type: "agent", aggregate_id: "other", payload: { agent_id: "other", task_id: "x", revision: 2 } });
  await settle(5);
  assert.deepEqual(bridge.calls.slice(calls).map((c) => `${c.type}:${c.body.agent_id}`), [`agent.get:${a1.agent_id}`]);
  const row = model.current.tasks.find((t) => t.task_id === "t1").agents[0];
  assert.equal(row.title, "Schedule reminders");
  assert.equal(row.description, "Writes the notification scheduler");
  assert.equal(row.status.state, a1.status.state, "status and the rest of the row are kept");
  model.applyAgent({ ...a1, title: "older", revision: 2 });
  assert.equal(model.current.tasks.find((t) => t.task_id === "t1").agents[0].title, "Schedule reminders", "an older revision never reverts the row");
});

test("KAI-104: an activity agent.updated at an unchanged revision still refreshes the row's phrase", async () => {
  const { bridge, model, db } = await loaded();
  const a1 = { ...db.get("t1").agents[0], revision: 4 };
  model.applyAgent(a1);
  let phrase = "creating pipeline filter…";
  bridge.on("agent.get", async (body) => ({ agent: { ...a1, agent_id: body.agent_id, activity: phrase, activity_at: "2026-11-30T12:00:00Z", revision: 4 } }));
  const event = () => bridge.event(model.current.loadId, "agent.updated", { type: "agent.updated", aggregate_type: "agent", aggregate_id: a1.agent_id, payload: { agent_id: a1.agent_id, task_id: "t1", cause: "activity", revision: 4 } });
  event();
  await settle(5);
  assert.equal(model.current.tasks.find((t) => t.task_id === "t1").agents[0].activity, "creating pipeline filter…");
  phrase = "wiring the filter into the loop…";
  event();
  await settle(5);
  const row = model.current.tasks.find((t) => t.task_id === "t1").agents[0];
  assert.equal(row.activity, "wiring the filter into the loop…", "the same revision applies again");
  assert.equal(row.revision, 4);
});
