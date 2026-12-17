// KAI-187: the built-in All project. Choosing it lists every project's open tasks (task.list with no
// project_id), events from any project apply live, cards name their project, the sort defaults to
// Priority, the project menu puts All first above a divider, and Process is off in All.
import assert from "node:assert/strict";
import { test } from "node:test";
import { APP_PROJECT_ID } from "@kairos/domain/project-rules";
import { ListModel } from "../dist/renderer/load.js";
import { cardProjectName, rememberedSort, rememberSort } from "../dist/renderer/queue/queue-view.js";
import { orderedProjects } from "../dist/renderer/queue/ProjectHeader.js";
import { processProjectOf } from "../dist/renderer/development/model.js";
import { appCommands, IDLE_CONTEXT } from "../dist/renderer/commands/app-commands.js";
import { FakeBridge, taskView } from "./fake-bridge.mjs";

const ALL = { project_id: APP_PROJECT_ID, name: "All", task_prefix: "ALL" };
const KAIROS = { project_id: "p1", name: "Kairos" };
const ECC = { project_id: "p2", name: "ECC" };

function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
}

function seeded() {
  const bridge = new FakeBridge();
  const rows = [
    taskView({ task_id: "t1", project_id: "p1", order_key: "b0" }),
    taskView({ task_id: "t2", project_id: "p2", title: "ECC task", order_key: "a0" }),
    taskView({ task_id: "t3", project_id: APP_PROJECT_ID, title: "Unsorted", order_key: "c0" }),
  ];
  bridge.on("project.list", async () => ({ projects: [ALL, KAIROS, ECC], next_cursor: null }));
  bridge.on("task.list", async (body) => {
    if (body.statuses?.includes("resolved")) return { tasks: [], next_cursor: null };
    const listed = body.project_id === undefined ? rows : rows.filter((t) => t.project_id === body.project_id);
    return { tasks: listed, next_cursor: null };
  });
  bridge.on("task.get", async (body) => ({ task: rows.find((t) => t.task_id === body.task_id) ?? taskView({ task_id: body.task_id, project_id: "p2", title: "New ECC task", order_key: "d0" }) }));
  bridge.on("attention.list", async () => ({ records: [], next_cursor: null }));
  return { bridge, rows };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

test("All lists every project's open tasks through one task.list with no project_id", async (t) => {
  globalThis.localStorage = memoryStorage();
  t.after(() => { delete globalThis.localStorage; });
  const { bridge } = seeded();
  const model = new ListModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  assert.equal(model.current.selectedProjectId, APP_PROJECT_ID, "a fresh device starts on All, the first project");
  assert.deepEqual(model.current.tasks.map((task) => task.task_id), ["t2", "t1", "t3"]);
  const lists = bridge.callsOf("task.list");
  assert.equal(lists.length, 1);
  assert.equal("project_id" in lists[0].body, false);
});

test("in All, a task created in any project appears live; in a project, another project's does not", async (t) => {
  globalThis.localStorage = memoryStorage();
  t.after(() => { delete globalThis.localStorage; });
  const { bridge } = seeded();
  const model = new ListModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  bridge.event(model.current.loadId, "task.created", { aggregate_type: "task", task_id: "t4", project_id: "p2" });
  await settle();
  assert.ok(model.current.tasks.some((task) => task.task_id === "t4"), "All shows ECC's new task");

  await model.selectProject("p1");
  assert.deepEqual(bridge.callsOf("task.list").at(-1).body.project_id, "p1");
  assert.deepEqual(model.current.tasks.map((task) => task.task_id), ["t1"]);
  bridge.event(model.current.loadId, "task.created", { aggregate_type: "task", task_id: "t5", project_id: "p2" });
  await settle();
  assert.equal(model.current.tasks.some((task) => task.task_id === "t5"), false, "Kairos ignores ECC's task");
});

test("cards name their project only in All, and never for All's own tasks", () => {
  const projects = [ALL, KAIROS, ECC];
  assert.equal(cardProjectName({ project_id: "p2" }, APP_PROJECT_ID, projects), "ECC");
  assert.equal(cardProjectName({ project_id: APP_PROJECT_ID }, APP_PROJECT_ID, projects), null);
  assert.equal(cardProjectName({ project_id: "p2" }, "p2", projects), null);
});

test("All keeps its own sort, Priority by default; projects keep theirs", (t) => {
  globalThis.localStorage = memoryStorage();
  t.after(() => { delete globalThis.localStorage; });
  assert.equal(rememberedSort("all"), "priority");
  assert.equal(rememberedSort(), "queue");
  rememberSort("state", "all");
  assert.equal(rememberedSort("all"), "state");
  assert.equal(rememberedSort("project"), "queue");
});

test("the project menu puts All first, whatever order the list arrives in", () => {
  assert.deepEqual(orderedProjects([KAIROS, ALL, ECC]).map((p) => p.name), ["All", "Kairos", "ECC"]);
  assert.deepEqual(orderedProjects([KAIROS, ECC]).map((p) => p.name), ["Kairos", "ECC"]);
});

test("All has no development process: Process reads nothing and its command is off", () => {
  assert.equal(processProjectOf(APP_PROJECT_ID), null);
  assert.equal(processProjectOf("p1"), "p1");
  const process = appCommands({ newTask() {}, openProcess() {} }).find((c) => c.id === "process.open");
  assert.ok(process !== undefined, "the Process command exists");
  const ctx = { ...IDLE_CONTEXT, hasProject: true };
  assert.equal(process.enabled(ctx), true);
  assert.equal(process.enabled({ ...ctx, appScope: true }), false);
});
