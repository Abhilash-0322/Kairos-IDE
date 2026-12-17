import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentModel } from "../dist/renderer/agent-state.js";
import { AgentPane } from "../dist/renderer/AgentPane.js";
import { ListModel } from "../dist/renderer/load.js";
import { FakeBridge, PROJECT, agentView, taskView, statusView } from "./fake-bridge.mjs";
const turn = () => new Promise((resolve) => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; }
function fixture(t) {
  const bridge = new FakeBridge();
  bridge.on("project.list", async () => ({ projects: [PROJECT], next_cursor: null }));
  bridge.on("task.list", async () => ({ tasks: [taskView()], next_cursor: null }));
  bridge.on("task.get", async () => ({ task: taskView() }));
  bridge.on("agent.get", async () => ({ agent: agentView() }));
  bridge.on("attention.list", async () => ({ records: [], next_cursor: null }));
  const loads = new ListModel(bridge); bridge.ksp.onEvent((msg) => loads.handleMessage(msg));
  const header = new AgentModel(loads, "a1"); header.start();
  t.after(() => { header.dispose(); loads.dispose(); });
  return { bridge, loads, header };
}

test("the actual header model performs no read until the shared subscription boundary resolves", async (t) => {
  const { bridge, loads, header } = fixture(t); const gate = deferred(); const original = bridge.ksp;
  Object.defineProperty(bridge, "ksp", { value: { ...original, beginLoad: async () => { await gate.promise; return original.beginLoad(); } } });
  const loading = loads.load(); await turn(); assert.equal(bridge.callsOf("agent.get").length, 0);
  gate.resolve(); await loading; await turn(); assert.equal(header.current.vm.agent.agent_id, "a1");
});

test("a previous-generation agent result never reaches the mounted header", async (t) => {
  const { bridge, loads, header } = fixture(t); const gate = deferred(); const entered = deferred(); let first = true;
  bridge.on("agent.get", async () => {
    if (first) { first = false; entered.resolve(); await gate.promise; return { agent: agentView({ provider: "old" }) }; }
    return { agent: agentView({ provider: "new" }) };
  });
  await loads.load(); await entered.promise; await loads.load();
  gate.resolve(); await turn(); await turn();
  assert.equal(header.current.vm.agent.provider, "new"); assert.equal(header.current.error, null);
});

test("durable semantic events reread the active header while old load IDs are ignored", async (t) => {
  const { bridge, loads, header } = fixture(t); await loads.load(); await turn();
  const before = bridge.callsOf("agent.get").length;
  bridge.event("old-load", "event", { type: "agent.status_changed", payload: { agent_id: "a1" } });
  await turn(); assert.equal(bridge.callsOf("agent.get").length, before);
  bridge.event(loads.current.loadId, "event", { type: "agent.status_changed", aggregate_type: "agent", aggregate_id: "a1", payload: { task_id: "t1", agent_id: "a1" } });
  await turn(); assert.equal(bridge.callsOf("agent.get").length, before + 1); assert.equal(header.current.stale, false);
});

test("the actual AgentPane renders state, age, stale status and explicit completion evidence", async (t) => {
  const { bridge, loads, header } = fixture(t);
  bridge.on("agent.get", async () => ({ agent: agentView({ status: statusView({ stale: true }), latest_completion: { completion_id: "c1", claimed_outcome: "claim", validation_artifacts: [], verified: false, failing_rules: [] } }) }));
  await loads.load(); await turn();
  const html = renderToStaticMarkup(createElement(AgentPane, { bridge, loads, agentId: "a1", stateModel: header }));
  assert.match(html, />running, stale · /); assert.match(html, /title="running · hook · stale · /); assert.match(html, /claimed, not verified/);
  assert.match(html, /Task one/); assert.doesNotMatch(html, />completed</);
});

test("a status from a different runtime generation is displayed stale", async (t) => {
  const { bridge, loads, header } = fixture(t);
  bridge.on("agent.get", async () => ({ agent: agentView({ runtime: { session_id: "s1", runtime_epoch: 2 }, status_runtime: { session_id: "s1", runtime_epoch: 1, runtime_id: "r1" } }) }));
  await loads.load(); await turn(); assert.equal(header.current.vm.agent.status.stale, true);
});

test("ended headers offer Relaunch without conversation continuity and Resume only for an existing Codex runtime", async (t) => {
  for (const [provider, runtime, action] of [
    ["generic", { session_id: "s1", runtime_epoch: 1 }, "Relaunch"],
    ["codex", null, "Relaunch"],
    ["codex", { session_id: "s1", runtime_epoch: 1 }, "Resume"],
  ]) {
    const { bridge, loads, header } = fixture(t);
    bridge.on("agent.get", async () => ({ agent: agentView({ provider, runtime, status: statusView({ state: "sleeping" }) }) }));
    await loads.load(); await turn();
    const html = renderToStaticMarkup(createElement(AgentPane, { bridge, loads, agentId: "a1", stateModel: header }));
    if (action === "Relaunch") {
      assert.match(html, /Relaunch \(fresh conversation\)/);
      assert.doesNotMatch(html, />Resume</);
    } else {
      assert.match(html, />Resume</);
      assert.doesNotMatch(html, /Relaunch \(fresh conversation\)/);
    }
  }
});

test("KAI-220: the pane offers Pause while live, and Play for a paused or sleeping agent whose runtime kairosd cleared", async (t) => {
  const key = { session_id: "s1", runtime_epoch: 1 };
  const base = { provider: "claude", provider_session_id: "c1", status_runtime: { ...key, runtime_id: "r1" } };
  for (const [agent, shown, hidden] of [
    [{ ...base, runtime: key }, />Pause</, />(Play|Resume)</],
    [{ ...base, runtime: null, status: statusView({ state: "sleeping", ended: "exited" }), end_cause: { reason: "paused", by: "user", paused_at: "2026-12-14T12:00:00.000Z" } }, />Play</, />(Pause|Resume)<|Relaunch/],
    [{ ...base, runtime: null, status: statusView({ state: "sleeping", ended: "exited" }) }, />Play</, />(Pause|Resume)<|Relaunch/],
  ]) {
    const { bridge, loads, header } = fixture(t);
    bridge.on("agent.get", async () => ({ agent: agentView(agent) }));
    await loads.load(); await turn();
    const html = renderToStaticMarkup(createElement(AgentPane, { bridge, loads, agentId: "a1", stateModel: header }));
    assert.match(html, shown); assert.doesNotMatch(html, hidden);
  }
});

test("disposing the header ignores late reads and sends no follow-up task request", async (t) => {
  const { bridge, loads, header } = fixture(t); const entered = deferred(); const gate = deferred();
  bridge.on("agent.get", async () => { entered.resolve(); await gate.promise; return { agent: agentView() }; });
  await loads.load(); await entered.promise; header.dispose(); const before = bridge.callsOf("task.get").length;
  gate.resolve(); await turn(); assert.equal(header.current.vm, null);
  assert.equal(bridge.callsOf("task.get").length, before);
});

test("sidebar snapshot and header reads share one eight-request budget", async (t) => {
  const { bridge, loads, header } = fixture(t); const gate = deferred(); let active = 0; let maximum = 0;
  bridge.on("task.list", async () => ({ tasks: Array.from({ length: 10 }, (_, i) => taskView({ task_id: `t${i}` })), next_cursor: null }));
  bridge.on("task.get", async (body) => {
    active += 1; maximum = Math.max(maximum, active);
    await gate.promise; active -= 1; return { task: taskView({ task_id: body.task_id }) };
  });
  const loading = loads.load(); await turn();
  assert.equal(maximum, 8); gate.resolve(); await loading; await turn();
  assert.ok(maximum <= 8); assert.equal(header.current.vm.agent.agent_id, "a1");
});

test("KAI-240: the pane says why messages do not reach an agent without hooks, with the command as code; gone with the notice", async (t) => {
  const { bridge, loads, header } = fixture(t);
  const text = "This agent cannot receive messages or scheduled prompts, because other accounts can change ~/.local: run `chmod go-w ~/.local`, then restart the agent.";
  let agent = agentView({ hooks_off: { messages: "none", text, command: "chmod go-w ~/.local" } });
  bridge.on("agent.get", async () => ({ agent }));
  const pane = () => renderToStaticMarkup(createElement(AgentPane, { bridge, loads, agentId: "a1", stateModel: header }));
  await loads.load(); await turn();
  assert.match(pane(), /<div class="banner bad" role="status" data-hooks-off="none">This agent cannot receive messages or scheduled prompts, because other accounts can change ~\/\.local: run <code[^>]*>chmod go-w ~\/\.local<\/code>, then restart the agent\.<\/div>/);
  agent = agentView();
  await header.refresh();
  assert.doesNotMatch(pane(), /data-hooks-off/);
});

test("KAI-240: the pane says that a message waits for a draft in the input box; gone once it is delivered", async (t) => {
  const { bridge, loads, header } = fixture(t);
  const text = "A message is waiting for this agent, because its input box holds text that was not sent. Send or clear that text, and Kairos delivers the message.";
  let agent = agentView({ messages_waiting: { count: 1, text } });
  bridge.on("agent.get", async () => ({ agent }));
  const pane = () => renderToStaticMarkup(createElement(AgentPane, { bridge, loads, agentId: "a1", stateModel: header }));
  await loads.load(); await turn();
  assert.ok(pane().includes(`<div class="banner" role="status" data-messages-waiting="1">${text}</div>`), pane());
  agent = agentView();
  await header.refresh();
  assert.doesNotMatch(pane(), /data-messages-waiting/);
});
