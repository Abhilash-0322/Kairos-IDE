// KAI-104 phase 2: the Live agent status switch beside each Proactive Data Extraction switch.
// Settings writes `activity.enabled`; Advanced features sends `agent_activity` in prompt.record,
// only when it differs from Settings, and only for a launch that has an agent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { activityEnabled, promptRecordBody } from "../dist/renderer/api/core-agents.js";
import { AdvancedFeatures, LIVE_STATUS_HELP } from "../dist/renderer/queue/Sheets.js";
import { HarnessTab } from "../dist/renderer/settings/sections/HarnessTab.js";
import { FakeBridge } from "./fake-bridge.mjs";

const record = { taskId: "t1", agentId: "a1", prompt: "Build the filter", taskCreated: false, proactiveExtraction: undefined, nameTask: [], nameAgent: [] };

test("prompt.record carries agent_activity only when Advanced features changed it, and only with an agent", () => {
  assert.equal("agent_activity" in promptRecordBody("c1", record), false, "unchanged: Settings decides");
  assert.equal(promptRecordBody("c1", { ...record, agentActivity: false }).agent_activity, false);
  assert.equal(promptRecordBody("c1", { ...record, agentActivity: true }).agent_activity, true);
  assert.equal("agent_activity" in promptRecordBody("c1", { ...record, agentId: null, agentActivity: false }), false, "a task without an agent has no status line");
});

test("activity.enabled reads as on when kairosd does not report it yet, else as stored", () => {
  assert.equal(activityEnabled({}), true);
  assert.equal(activityEnabled(null), true);
  assert.equal(activityEnabled({ "activity.enabled": false }), false);
  assert.equal(activityEnabled({ "activity.enabled": true }), true);
});

test("Advanced features shows Live agent status with its help line for an agent launch, not for a task alone", () => {
  const on = { value: true, set() {} };
  const agent = renderToStaticMarkup(createElement(AdvancedFeatures, { extraction: on, activity: { value: false, set() {} }, subject: "agent" }));
  assert.match(agent, /aria-label="Proactive Data Extraction"/);
  assert.match(agent, /<input type="checkbox" aria-label="Live agent status"\/>/, "unchecked when off");
  assert.ok(agent.includes(LIVE_STATUS_HELP.replace("'", "&#x27;")));
  assert.equal(LIVE_STATUS_HELP, "Each prompt updates the agent's one-phrase status in its task card.");
  const task = renderToStaticMarkup(createElement(AdvancedFeatures, { extraction: on, subject: "task" }));
  assert.doesNotMatch(task, /Live agent status/);
});

test("Settings lists Live agent status in the data placement section, after Proactive Data Extraction", () => {
  // KAI-127: the old Settings sheet became Settings › Harness Configs; the switch keeps its place.
  const model = { current: { projects: [], selectedProjectId: null }, subscribe: () => () => {} };
  const ctx = { bridge: new FakeBridge(), model, intents: {}, settings: null, malformed: false, disabled: true, change() {}, openAnalytics() {}, close() {} };
  const html = renderToStaticMarkup(createElement(HarnessTab, { ctx }));
  const extraction = html.indexOf('aria-label="Proactive Data Extraction"');
  const live = html.indexOf('aria-label="Live agent status"');
  assert.ok(extraction > 0 && live > extraction, "beside the extraction switch");
  assert.ok(html.indexOf("Run extraction on") > live, "before the extraction model rows");
});
