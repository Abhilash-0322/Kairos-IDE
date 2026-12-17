// KAI-236: the task orchestrator's icon, its drag, the menus, and the change they send (agent-role.tsx).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoleDrag, moveRole, roleChoices, roleDragText, roleDropClass, roleMenuItems, rolePeers, roleState, toldText } from "../dist/renderer/agent-role.js";
import { AgentRow } from "../dist/renderer/queue/AgentRow.js";
import { announceOrchestrator, NewTaskSheet, orchestratorPlan } from "../dist/renderer/queue/Sheets.js";
import { ListModel } from "../dist/renderer/load.js";

import { FakeBridge, agentView, statusView, taskView } from "./fake-bridge.mjs";

const agent = (id, extra = {}) => agentView({ agent_id: id, title: `Agent ${id}`, revision: 4, role: null, role_source: null, role_notice: null, ...extra });
const lead = agent("a", { role: "orchestrator", role_source: "appointed" });
const other = agent("b");
const shell = agent("c", { provider: "generic" });
const far = agent("d", { host: { host_id: "h2", label: "MacBook", online: true } });
const task = taskView({ key: "KAI-7", agents: [lead, other, shell, far, agent("e", { resolution: "completed" })] });
const modelOf = (...tasks) => ({ current: { tasks, closedTasks: null }, applied: [], refreshed: [], applyAgent(a) { this.applied.push(a); }, refreshAgent(id) { this.refreshed.push(id); } });
const phone = () => Object.assign(new FakeBridge(), { control: { onState() {} } });

test("the role goes to the task's other open agents on the same Mac, never a shell", () => {
  assert.deepEqual(rolePeers(task, lead).map((a) => a.agent_id), ["b"]);
  assert.deepEqual(rolePeers(null, lead), []);
});

test("the menus: make, make instead of the holder, remove; none for a shell or on a phone", () => {
  const labels = (t, a) => roleChoices(t, a).map((c) => c.label);
  assert.deepEqual(labels(taskView({ agents: [other] }), other), ["Make orchestrator"]);
  assert.deepEqual(labels(task, other), ["Make orchestrator instead of Agent a"]);
  assert.deepEqual(roleChoices(task, other)[0].move, { to: other, from: lead });
  assert.deepEqual(labels(task, lead), ["Remove orchestrator role"]);
  assert.deepEqual(labels(task, shell), []);
  const two = taskView({ agents: [lead, other, agent("f", { role: "orchestrator" })] });
  assert.deepEqual(labels(two, other), ["Make orchestrator instead of Agent a", "Make orchestrator instead of Agent f"]);
  assert.equal(roleMenuItems(new FakeBridge(), modelOf(task), other).length, 1);
  assert.deepEqual(roleMenuItems(phone(), modelOf(task), other), []);
});

test("only the orchestrator's row has the icon; it is a plain mark where the role cannot be moved", () => {
  const row = (bridge, a, extra = {}) => renderToStaticMarkup(createElement(AgentRow, { bridge, agent: a, model: modelOf(task), selected: false, onOpen() {}, ...extra }));
  for (const compact of [false, true]) {
    assert.match(row(new FakeBridge(), lead, { compact }), /<button type="button" class="role-badge" aria-haspopup="dialog"/);
    assert.doesNotMatch(row(new FakeBridge(), other, { compact }), /role-badge/);
    const read = row(phone(), lead, { compact });
    assert.match(read, /<span class="role-badge"/);
    assert.doesNotMatch(read, /<button[^>]*role-badge/);
  }
});

test("moveRole sends one agent.update with the revision the list holds, and says what happened", async () => {
  const bridge = new FakeBridge();
  const model = modelOf(task);
  bridge.on("agent.update", (body) => ({ agent: { ...other, role: body.role }, receipt: {} }));
  assert.equal(await moveRole(bridge, model, { to: { ...other, revision: 1 }, from: lead }), true);
  const [{ body }] = bridge.callsOf("agent.update");
  assert.deepEqual({ ...body, command_id: "" }, { command_id: "", agent_id: "b", expected_revision: 4, role: "orchestrator", role_from: "a" });
  assert.deepEqual([model.applied.length, model.refreshed], [1, ["a"]]);
  assert.match(roleState().note.text, /^Agent b is now the orchestrator\./);

  await moveRole(bridge, model, { to: null, from: lead });
  assert.equal(bridge.callsOf("agent.update")[1].body.role, "engineering");
  // Handing over to an agent that is an orchestrator already still takes the role from the first.
  await moveRole(bridge, modelOf(taskView({ agents: [lead, { ...other, role: "orchestrator" }] })), { to: other, from: lead });
  assert.equal(bridge.callsOf("agent.update")[2].body.role_from, "a");

  bridge.on("agent.update", () => Object.assign(new Error("that agent is not the orchestrator anymore"), { code: "E_INVALID_ARGUMENT" }));
  assert.equal(await moveRole(bridge, model, { to: other, from: lead }), false);
  assert.equal(roleState().note.failed, true);
  assert.match(roleState().note.text, /^The orchestrator did not change\. .*not the orchestrator anymore/);
});

test("the drag: a short press is a click, a drop on an agent of the task moves it, anything else and Escape do nothing", (t) => {
  const keys = new Set();
  globalThis.window = { addEventListener: (_, f) => keys.add(f), removeEventListener: (_, f) => keys.delete(f) };
  t.after(() => { delete globalThis.window; });
  let under = null;
  const dropped = [];
  const drag = createRoleDrag(() => ({ agent: lead, task }), (to) => dropped.push(to.agent_id), () => under);
  const at = (x, y) => ({ button: 0, pointerId: 1, clientX: x, clientY: y, currentTarget: { setPointerCapture() {} }, stopPropagation() {} });
  const press = (over) => { under = over; drag.handlers.onPointerDown(at(0, 0)); drag.handlers.onPointerMove(at(40, 0)); };

  drag.handlers.onPointerDown(at(0, 0)); drag.handlers.onPointerMove(at(3, 0)); drag.handlers.onPointerUp(at(3, 0));
  assert.deepEqual([drag.dragged(), roleState().drag], [false, null]);

  press("b");
  assert.equal(drag.dragged(), true, "its click opens nothing");
  assert.equal(roleDropClass(roleState().drag, "b"), " role-target role-over");
  assert.equal(roleDropClass(roleState().drag, "c"), "");
  assert.equal(roleDragText(roleState().drag), "Make Agent b the orchestrator");
  drag.handlers.onPointerUp(at(40, 0));
  assert.deepEqual([dropped, roleState().drag, keys.size], [["b"], null, 0]);
  drag.handlers.onMouseUp({ button: 0 });
  assert.deepEqual(dropped, ["b"], "the mouseup after a pointerup drops nothing again");

  press("b"); // the left button let go while the right one is held: no pointerup comes
  drag.handlers.onMouseUp({ button: 2 });
  assert.notEqual(roleState().drag, null);
  drag.handlers.onMouseUp({ button: 0 });
  assert.deepEqual([dropped.splice(1), roleState().drag], [["b"], null]);

  for (const [over, text] of [["c", "This agent cannot take the role"], ["elsewhere", "The role stays within its task"], ["a", "Drop on another agent of this task"], [null, "Drop on another agent of this task"]]) {
    press(over);
    assert.equal(roleDragText(roleState().drag), text);
    drag.handlers.onPointerUp(at(40, 0));
  }
  press("b");
  for (const key of [...keys]) key({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  drag.handlers.onPointerUp(at(40, 0));
  assert.deepEqual([dropped, roleState().drag], [["b"], null]);
});

test("who has been told: only an appointment is announced", () => {
  assert.equal(toldText(other, true), "Told");
  assert.equal(toldText(other, false), "");
  assert.equal(toldText({ ...other, role_notice: "follow" }, true), "Not told yet");
  assert.equal(toldText({ ...other, role_notice: "follow", runtime: null, status: statusView({ ended: "exited" }) }, true), "Not told yet: not running");
});

test("New Task: the Orchestrator checkbox sits beside Launch an agent now, off, and needs an agent launch", () => {
  const bridge = new FakeBridge();
  const sheet = (extra) => renderToStaticMarkup(createElement(NewTaskSheet, { bridge, model: new ListModel(bridge), projectId: "p1", projectName: "Kairos", onClose() {}, ...extra }));
  assert.match(sheet(), /<div class="fq-toggle-row"><label class="fq-toggle"><input type="checkbox" checked=""\/><span>Launch an agent now<\/span><\/label><label class="fq-toggle" title="[^"]*"><input type="checkbox"\/>.*?<span>Orchestrator<\/span><\/label><\/div>/);
  assert.doesNotMatch(sheet({ canLaunch: false }), /Orchestrator<\/span>/);
  const plan = { ok: true, provider: "claude", options: { binary: "/x" } };
  assert.deepEqual(orchestratorPlan(plan), { ...plan, options: { binary: "/x", role: "orchestrator" } });
  assert.deepEqual(plan.options, { binary: "/x" });
});

test("an orchestrator that joins a task with agents is appointed at the revision kairosd holds, so they are told", async () => {
  const calls = [];
  const bridge = (answer) => ({ ksp: { call: async (type, body) => { calls.push([type, body]); return answer(type, body); } } });
  assert.equal(await announceOrchestrator(bridge((type, body) => (type === "agent.get" ? { agent: { revision: 3 } } : { agent: {}, receipt: { command_id: body.command_id } })), "a1"), null);
  assert.deepEqual(calls[0], ["agent.get", { agent_id: "a1" }]);
  const { command_id, ...sent } = calls[1][1];
  assert.equal(typeof command_id, "string");
  assert.deepEqual([calls[1][0], sent], ["agent.update", { agent_id: "a1", expected_revision: 3, role: "orchestrator" }], "no role_from: an orchestrator the task has keeps its role");
  assert.match(await announceOrchestrator(bridge(() => { throw new Error("offline"); }), "a1"), /were not told/);
});
