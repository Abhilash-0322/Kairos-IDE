// KAI-172 (the maintainer, 2026-12-07): agents whose session ended sleeping or cancelled are archived
// automatically after a grace period, as a view rule (kairosd's record is unchanged). Archived
// agents leave the Supervise panes and the compact queue, and fold away in their task card,
// where the ⋯ menu or a right-click on "Agents (N)" shows them again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AUTO_ARCHIVE_AFTER_MS, isArchivedAgent, isAutoArchived, shownInSupervise, superviseAgents, superviseScreen, SUPERVISE_HOME } from "../dist/renderer/supervise/model.js";
import { compactRows } from "../dist/renderer/queue/CompactQueue.js";
import { TaskCard } from "../dist/renderer/queue/TaskCard.js";
import { ListModel } from "../dist/renderer/load.js";
import { FakeBridge, agentView, statusView, taskView } from "./fake-bridge.mjs";

const NOW = Date.parse("2026-12-07T12:00:00.000Z");
const ago = (ms) => new Date(NOW - ms).toISOString();
const OLD = ago(AUTO_ARCHIVE_AFTER_MS + 1);
const FRESH = ago(AUTO_ARCHIVE_AFTER_MS - 60_000);

/** An agent whose session ended in `state` at `since` (as kairosd reports it: no runtime, an end reason). */
const endedAgent = (id, state, since, extra = {}) =>
  agentView({ agent_id: id, title: `Agent ${id}`, runtime: null, status: statusView({ state, since, confirmed_at: since, ended: state === "cancelled" ? "terminated" : "exited" }), ...extra });
const liveAgent = (id, extra = {}) => agentView({ agent_id: id, title: `Agent ${id}`, runtime: { session_id: `s-${id}`, runtime_epoch: 1 }, status: statusView({ state: "running" }), ...extra });

test("sleeping and cancelled agents archive once the grace period has passed", () => {
  assert.equal(AUTO_ARCHIVE_AFTER_MS, 10 * 60_000);
  assert.equal(isAutoArchived(endedAgent("s", "sleeping", OLD), NOW), true);
  assert.equal(isAutoArchived(endedAgent("c", "cancelled", OLD), NOW), true);
  assert.equal(isAutoArchived(endedAgent("s", "sleeping", FRESH), NOW), false, "inside the grace a drain's auto-resume can wake it in place");
  assert.equal(isAutoArchived(endedAgent("c", "cancelled", FRESH), NOW), false);
  assert.equal(isAutoArchived(endedAgent("s", "sleeping", "not a time"), NOW), true, "an unreadable since counts as old");
});

test("failed, completed, live and unknown agents are never auto-archived", () => {
  assert.equal(isAutoArchived(endedAgent("f", "failed", OLD), NOW), false, "a failure needs a look");
  assert.equal(isAutoArchived(endedAgent("d", "completed", OLD), NOW), false);
  assert.equal(isAutoArchived(liveAgent("l"), NOW), false);
  assert.equal(isAutoArchived(agentView({ agent_id: "u", runtime: null, status: null }), NOW), false, "no status, no verdict");
  // A live session never hides, even when an old status record says it slept.
  assert.equal(isArchivedAgent(liveAgent("l", { status: statusView({ state: "sleeping", since: OLD }) }), NOW), false);
});

test("a resolved agent whose session ended is archived whatever its state (KAI-125)", () => {
  assert.equal(isArchivedAgent(endedAgent("r", "failed", FRESH, { resolution: "archived" }), NOW), true);
  assert.equal(isArchivedAgent(liveAgent("r", { resolution: "closed" }), NOW), false);
  assert.equal(isArchivedAgent(endedAgent("o", "failed", OLD), NOW), false);
});

test("archived agents leave the Supervise panes; a task with only archived agents leaves too", () => {
  const live = liveAgent("l1");
  const sleeping = endedAgent("z1", "sleeping", ago(AUTO_ARCHIVE_AFTER_MS * 6));
  const failed = endedAgent("f1", "failed", ago(AUTO_ARCHIVE_AFTER_MS * 6));
  assert.equal(shownInSupervise(sleeping), false);
  const busy = taskView({ task_id: "t1", agents: [sleeping, live, failed] });
  const dormant = taskView({ task_id: "t2", agents: [endedAgent("c2", "cancelled", ago(AUTO_ARCHIVE_AFTER_MS * 6))] });
  assert.deepEqual(superviseAgents(busy).map((a) => a.agent_id), ["l1", "f1"]);
  const screen = superviseScreen(SUPERVISE_HOME, [busy, dormant]);
  assert.deepEqual(screen.tiles.map((t) => t.key), ["t1"]);
  assert.equal(screen.tiles[0].agentCount, 2);
});

test("the compact queue lists only the agents that are not archived", () => {
  const task = taskView({ task_id: "t1", title: "Task", agents: [liveAgent("l1"), endedAgent("z1", "sleeping", OLD), endedAgent("z2", "sleeping", FRESH)] });
  const rows = compactRows({ tasks: [task], stale: false }, NOW);
  assert.deepEqual(rows[0].agents.map((a) => a.agentId), ["l1", "z2"]);
});

function card(agents, selectedAgentId = null) {
  const bridge = new FakeBridge();
  const model = new ListModel(bridge);
  const task = taskView({ task_id: "t1", key: "KAI-1", title: "Task", status: "in-progress", agents });
  const intents = { openAgent() {}, openFiles() {} };
  return renderToStaticMarkup(createElement(TaskCard, { bridge, model, task, intents, selectedAgentId, stale: false }));
}

test("the task card folds archived agents behind a count", () => {
  const old = ago(AUTO_ARCHIVE_AFTER_MS * 6);
  const html = card([liveAgent("l1"), endedAgent("z1", "sleeping", old), endedAgent("c1", "cancelled", old)]);
  assert.match(html, /Agents \(1\)/);
  assert.match(html, /2 archived/);
  assert.match(html, /Agent l1/);
  assert.doesNotMatch(html, /Agent z1|Agent c1/, "archived rows stay hidden until shown");
  assert.match(html, /Right-click to show or hide archived agents/);
});

test("the selected agent stays in the card even when archived", () => {
  const old = ago(AUTO_ARCHIVE_AFTER_MS * 6);
  const html = card([liveAgent("l1"), endedAgent("z1", "sleeping", old)], "z1");
  assert.match(html, /Agents \(2\)/);
  assert.match(html, /Agent z1/);
  assert.doesNotMatch(html, /archived/);
});
