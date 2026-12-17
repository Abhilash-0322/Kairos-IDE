// KAI-119, outline 3.4 (M16 compact mode): the compact queue window's view. It shows open,
// unarchived tasks in the rail's queue order with agent status pills and open attention
// counts; it loads snapshot-then-subscribe and sends only the requests the Rust relay's
// read-only allowlist (ksp::policy::QUEUE_CONTROL_REQUESTS) lets the queue window send;
// an event updates it with no polling. The palette offers the window only on a host with windows.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CompactQueue, compactCounts, compactRows, createCompactQueueModel } from "../dist/renderer/queue/CompactQueue.js";
import { appCommands } from "../dist/renderer/commands/app-commands.js";
import { FakeBridge, PROJECT, agentView, statusView, taskView } from "./fake-bridge.mjs";

const NOW = Date.parse("2026-12-02T12:00:00.000Z");
const open = (agent_id) => ({ attention_id: `att-${agent_id}`, kind: "approval", resolved_at: null });
const TASKS = () => [
  taskView({ task_id: "t1", key: "Q-1", title: "Second in order", order_key: "b0", agents: [agentView({ agent_id: "a1", task_id: "t1", title: "Builder", attention: [open("a1"), { kind: "question", resolved_at: "2026-12-01T00:00:00.000Z" }] })] }),
  taskView({ task_id: "t2", key: "Q-2", title: "Pinned", order_key: "c0", pinned: true, agents: [] }),
  taskView({ task_id: "t3", key: "Q-3", title: "First in order", order_key: "a0", status: "backlog", agents: [
    agentView({ agent_id: "a2", task_id: "t3", title: "Waiter", status: statusView({ state: "waiting_approval" }), attention: [open("a2")] }),
    agentView({ agent_id: "a3", task_id: "t3", title: "Runner" }),
  ] }),
  taskView({ task_id: "t4", key: "Q-4", title: "Archived", order_key: "0a", archived: true, agents: [agentView({ agent_id: "a4", task_id: "t4", attention: [open("a4")] })] }),
];

/** The Rust relay's compact queue allowlist, read from the source so the two cannot drift. */
function queueAllowlist() {
  const source = readFileSync(new URL("../src-tauri/src/ksp/policy.rs", import.meta.url), "utf8");
  const found = /pub const QUEUE_CONTROL_REQUESTS: &\[&str\] = &\[([^\]]*)\]/.exec(source);
  assert.ok(found, "policy.rs declares QUEUE_CONTROL_REQUESTS");
  return [...found[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

function seeded(tasks = TASKS()) {
  const bridge = new FakeBridge();
  const db = new Map(tasks.map((t) => [t.task_id, t]));
  bridge.on("project.list", async () => ({ projects: [PROJECT], next_cursor: null }));
  bridge.on("task.list", async (body) => ({ tasks: [...db.values()].filter((t) => body.statuses.includes(t.status)).map(({ agents: _a, ...row }) => row), next_cursor: null }));
  bridge.on("task.get", async (body) => ({ task: db.get(body.task_id) }));
  bridge.on("agent.get", async (body) => ({ agent: [...db.values()].flatMap((t) => t.agents ?? []).find((a) => a.agent_id === body.agent_id) }));
  bridge.on("attention.list", async () => ({ records: [], next_cursor: null }));
  return { bridge, db };
}

test("rows: open unarchived tasks, pinned first then queue order, with open attention counts", () => {
  const rows = compactRows({ tasks: TASKS(), stale: false }, NOW);
  assert.deepEqual(rows.map((r) => r.taskId), ["t2", "t3", "t1"], "pinned first, then order_key; the archived task is hidden");
  assert.deepEqual(rows.map((r) => r.attention), [0, 1, 1], "only unresolved records count");
  assert.deepEqual(compactCounts(rows), { tasks: 3, attention: 2, attentionTone: "needs-you" });
  const t3 = rows.find((r) => r.taskId === "t3");
  assert.deepEqual(t3.agents.map((a) => [a.title, a.tone]), [["Waiter", "needs-you"], ["Runner", "working"]], "KAI-127: orange needs you, blue working");
  assert.match(t3.agents[0].status, /approval/i, "the pill's tooltip is the shared status formatter's text");
  const stale = compactRows({ tasks: TASKS(), stale: true }, NOW);
  assert.ok(stale.flatMap((r) => r.agents).every((a) => a.tone === "stale"), "a stale list shows every pill stale");
});

test("loads snapshot-then-subscribe within the relay's read-only allowlist and renders the queue", async () => {
  const allow = queueAllowlist();
  assert.deepEqual(allow, ["project.list", "task.list", "task.get", "agent.get", "attention.list", "event.subscribe"]);
  const { bridge } = seeded();
  const model = createCompactQueueModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  assert.equal(bridge.calls[0].type, "event.subscribe", "subscribe comes before the first read");
  const sent = [...new Set(bridge.calls.map((c) => c.type))];
  assert.deepEqual(sent.filter((type) => !allow.includes(type)), [], `every request is on the read-only allowlist: ${sent.join(", ")}`);
  const html = renderToStaticMarkup(createElement(CompactQueue, { model }));
  assert.match(html, /class="compact-queue" data-phase="ready"/);
  assert.match(html, /3 open.*2 attention/);
  assert.ok(html.indexOf("Pinned") < html.indexOf("First in order") && html.indexOf("First in order") < html.indexOf("Second in order"));
  assert.doesNotMatch(html, /Archived/, "an archived task stays out of the compact queue");
  assert.match(html, /compact-queue-row needs-attention/);
  assert.match(html, /tone-needs-you[^>]*>Waiter</);
});

test("an event updates the window with one task.get and no other request", async () => {
  const { bridge, db } = seeded();
  const model = createCompactQueueModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  const before = bridge.calls.length;
  db.set("t1", { ...db.get("t1"), archived: true, revision: 2 });
  bridge.event(model.current.loadId, "task.updated", { type: "task.updated", payload: { task_id: "t1", project_id: PROJECT.project_id, changed: { archived: true } } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(bridge.calls.slice(before).map((c) => c.type), ["task.get"]);
  assert.deepEqual(compactRows(model.current, NOW).map((r) => r.taskId), ["t2", "t3"], "archiving elsewhere drops the row live");
  // The clock ticks (useNow) but nothing is re-read: with no event, no request leaves.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(bridge.calls.length, before + 1);
});

test("a failed load says so and offers a retry; an empty project says so", async () => {
  const failing = new FakeBridge();
  failing.on("project.list", async () => new Error("socket closed"));
  const model = createCompactQueueModel(failing);
  await model.load();
  assert.match(renderToStaticMarkup(createElement(CompactQueue, { model })), /role="alert"[^>]*>Coordinator unavailable: socket closed<button[^>]*>Retry/);
  const { bridge } = seeded([]);
  const empty = createCompactQueueModel(bridge);
  await empty.load();
  assert.match(renderToStaticMarkup(createElement(CompactQueue, { model: empty })), /No open tasks/);
});

test("the palette offers the compact queue window only on a host with windows", () => {
  const base = Object.fromEntries(["togglePalette", "setMode", "newTask", "toggleRail", "closePanel", "resetLayout", "toggleInspector"].map((n) => [n, () => {}]));
  assert.equal(appCommands(base).some((c) => c.id === "queue.compact"), false);
  let opened = 0;
  const command = appCommands({ ...base, openCompactQueue: () => { opened += 1; } }).find((c) => c.id === "queue.compact");
  assert.ok(command, "registered with a window API");
  assert.equal(command.shortcut, undefined, "no reserved shortcut is taken");
  command.run();
  assert.equal(opened, 1);
});
