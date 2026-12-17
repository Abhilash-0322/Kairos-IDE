// KAI-091 lane 3: queue rail search, sort, and counts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentStateRank, agentsDone, canReorder, closedSortFor, matchesSearch, NO_AGENT_RANK, rememberedSort, rememberSort, sortTasks, syncAge, taskHandle, taskOfAgent, taskPriority, visibleTasks, revealForAgent, agentToHighlight } from "../dist/renderer/queue/queue-view.js";
import { agentView, statusView, taskView } from "./fake-bridge.mjs";

const t = (id, extra = {}) => taskView({ task_id: id, title: `Task ${id}`, order_key: id, ...extra });

test("search matches title, key, and summary, case-insensitively", () => {
  const task = t("t1", { title: "Streak reminders", key: "HAB-1", summary: "What: a daily nudge" });
  assert.ok(matchesSearch(task, "streak"));
  assert.ok(matchesSearch(task, "hab-1"));
  assert.ok(matchesSearch(task, "NUDGE"));
  assert.ok(matchesSearch(task, "  "));
  assert.ok(!matchesSearch(task, "onboarding"));
  assert.ok(!matchesSearch(t("t2", { summary: null }), "nudge"));
});

test("queue order puts pinned tasks first, then order_key ordinal", () => {
  const list = [t("c"), t("a"), t("b", { pinned: true }), t("B")];
  assert.deepEqual(sortTasks(list, "queue").map((x) => x.task_id), ["b", "B", "a", "c"]);
});

test("priority sort ranks critical to low, missing as medium, ties by queue order", () => {
  const list = [t("a", { priority: "low" }), t("b"), t("c", { priority: "critical" }), t("d", { priority: "medium", pinned: true }), t("e", { priority: "high" })];
  assert.deepEqual(sortTasks(list, "priority").map((x) => x.task_id), ["c", "e", "d", "b", "a"]);
  assert.equal(taskPriority(t("x")), "medium");
  assert.equal(taskPriority(t("x", { priority: "bogus" })), "medium");
});

// KAI-185: Agent state order: needs input, then review, then idle, then running (the maintainer, 2026-12-10).
const NOW = Date.parse("2026-11-21T00:05:00.000Z");
const withAgent = (id, status, extra = {}, agentExtra = {}) =>
  t(id, { agents: [agentView({ agent_id: `ag-${id}`, task_id: id, status: status === null ? null : statusView(status), ...agentExtra })], ...extra });
const unread = (kind, extra = {}) => ({ kind, raised_at: "2026-11-21T00:00:00.000Z", updated_at: "2026-11-21T00:00:00.000Z", acknowledged_at: null, resolved_at: null, ...extra });
const read = (kind, extra = {}) => unread(kind, { acknowledged_at: "2026-11-21T00:01:00.000Z", ...extra });

test("agent state sort: needs input, then review, then idle, then running; ties keep queue order", () => {
  const running = withAgent("a", { state: "running" });
  const idle = withAgent("b", { state: "waiting_input" }, {}, { attention: [read("waiting_input")] });
  const review = withAgent("c", { state: "waiting_input" }, {}, { attention: [unread("waiting_input")] });
  const question = withAgent("d", { state: "waiting_input", wait_reason: "question" });
  const approval = withAgent("e", { state: "waiting_approval" });
  const noAgent = t("f");
  const reviewPinned = withAgent("g", { state: "completed" }, { pinned: true }, { attention: [unread("completed")] });
  const list = [running, idle, review, question, approval, noAgent, reviewPinned];
  assert.deepEqual(sortTasks(list, "state", null, NOW).map((x) => x.task_id), ["d", "e", "g", "c", "b", "a", "f"]);
});

test("agent state rank: a task takes its most pressing shown agent; archived agents and failures", () => {
  const mixed = t("m", { agents: [
    agentView({ agent_id: "x1", task_id: "m", status: statusView({ state: "running" }) }),
    agentView({ agent_id: "x2", task_id: "m", status: statusView({ state: "waiting_input", wait_reason: "question" }) }),
  ] });
  assert.equal(agentStateRank(mixed, NOW), agentStateRank(withAgent("q", { state: "waiting_input", wait_reason: "question" }), NOW));
  // Task-level attention records name the agent when it carries none of its own (as AgentPane reads them).
  const taskRecords = t("r", { agents: [agentView({ agent_id: "r1", task_id: "r", status: statusView({ state: "completed" }) })], attention: [{ ...unread("completed"), agent_id: "r1" }] });
  assert.ok(agentStateRank(taskRecords, NOW) < agentStateRank(withAgent("i", { state: "completed" }), NOW), "unread completion ranks as review, above idle");
  // A failed agent needs a look: below needs-input, above review.
  const failed = agentStateRank(withAgent("x", { state: "failed" }), NOW);
  assert.ok(failed > agentStateRank(withAgent("q", { state: "waiting_approval" }), NOW) && failed < agentStateRank(taskRecords, NOW));
  // An agent ended and resolved (archived, KAI-125) no longer counts; nor does a long-sleeping one (KAI-172).
  const resolved = withAgent("z", { state: "waiting_input", wait_reason: "question", ended: "exited" }, {}, { runtime: null, resolution: "done" });
  assert.equal(agentStateRank(resolved, NOW), NO_AGENT_RANK);
  const slept = withAgent("s", { state: "sleeping", ended: "exited", since: "2026-11-21T00:00:00.000Z" }, {}, { runtime: null });
  assert.equal(agentStateRank(slept, NOW + 11 * 60_000), NO_AGENT_RANK);
  // Stale or unknown status sorts after running, before a task with no agent.
  const stale = agentStateRank(withAgent("st", { state: "waiting_input", wait_reason: "question", stale: true }), NOW);
  assert.ok(stale > agentStateRank(withAgent("w", { state: "running" }), NOW) && stale < NO_AGENT_RANK);
  assert.equal(agentStateRank(withAgent("u", null), NOW), stale);
});

test("agent state sort is remembered, and closed tabs fall back to recently updated", () => {
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  try {
    rememberSort("state");
    assert.equal(rememberedSort(), "state");
  } finally { delete globalThis.localStorage; }
  assert.equal(closedSortFor("state"), "updated");
  assert.equal(closedSortFor("queue"), "updated");
  assert.equal(closedSortFor("phase"), "updated");
  assert.equal(closedSortFor("priority"), "priority");
});

test("recently updated sorts newest first and missing timestamps last", () => {
  const list = [t("a", { updated_at: "2026-11-26T10:00:00.000Z" }), t("b"), t("c", { updated_at: "2026-11-26T12:00:00.000Z" })];
  assert.deepEqual(sortTasks(list, "updated").map((x) => x.task_id), ["c", "a", "b"]);
});

test("visibleTasks filters then sorts; reorder only in unfiltered queue order", () => {
  const list = [t("b", { title: "alpha" }), t("a", { title: "beta" }), t("c", { title: "alphabet" })];
  assert.deepEqual(visibleTasks(list, "alpha", "queue").map((x) => x.task_id), ["b", "c"]);
  assert.equal(canReorder("queue", ""), true);
  assert.equal(canReorder("queue", "x"), false);
  assert.equal(canReorder("priority", ""), false);
});

test("x/N done counts verified completions only", () => {
  const agents = [
    agentView({ agent_id: "a1", latest_completion: { completion_id: "c1", claimed_outcome: "x", validation_artifacts: [], verified: true, failing_rules: [] } }),
    agentView({ agent_id: "a2", latest_completion: { completion_id: "c2", claimed_outcome: "x", validation_artifacts: [], verified: false, failing_rules: [] } }),
    agentView({ agent_id: "a3" }),
  ];
  assert.deepEqual(agentsDone(agents), { done: 1, total: 3 });
  assert.deepEqual(agentsDone(undefined), { done: 0, total: 0 });
});

test("the card handle is the key, or a short ID without one", () => {
  assert.equal(taskHandle(t("0193b7c2-aaaa", { key: "KAI-9" })), "KAI-9");
  assert.equal(taskHandle(t("0193b7c2-aaaa")), "0193b7c2");
});

test("an agent's task comes from the open list first, then the closed list", () => {
  const openTask = t("open", { agents: [agentView({ agent_id: "a1", task_id: "open" })] });
  const closedTask = t("closed", { agents: [agentView({ agent_id: "a2", task_id: "closed" })] });
  assert.equal(taskOfAgent([openTask], [closedTask], "a1")?.task_id, "open");
  assert.equal(taskOfAgent([openTask], [closedTask], "a2")?.task_id, "closed");
  assert.equal(taskOfAgent([openTask], null, "a1")?.task_id, "open");
  assert.equal(taskOfAgent([openTask], null, "a2"), undefined, "a closed task that is not loaded yet finds nothing");
  assert.equal(taskOfAgent([openTask], [closedTask], "a9"), undefined);
  assert.equal(taskOfAgent([t("none", { agents: undefined })], null, "a9"), undefined);
});

test("sync age reads from the local clock", () => {
  assert.equal(syncAge(null, 0), "never");
  assert.equal(syncAge(1_000, 3_000), "just now");
  assert.equal(syncAge(0, 42_000), "42s ago");
  assert.equal(syncAge(0, 3 * 60_000), "3m ago");
  assert.equal(syncAge(0, 2 * 3_600_000), "2h ago");
});

test("menus open below the trigger, flip above near the bottom, and stay inside the window", async () => {
  const { menuPosition } = await import("../dist/renderer/queue/Menu.js");
  const view = { width: 1000, height: 800 };
  assert.deepEqual(menuPosition({ left: 100, right: 130, top: 100, bottom: 120 }, 300, view, "start"), { left: 100, top: 124 });
  assert.deepEqual(menuPosition({ left: 300, right: 330, top: 100, bottom: 120 }, 300, view, "end"), { left: 110, top: 124 });
  assert.deepEqual(menuPosition({ left: 100, right: 130, top: 700, bottom: 720 }, 300, view, "start"), { left: 100, top: 396 });
  assert.deepEqual(menuPosition({ left: 100, right: 130, top: 200, bottom: 220 }, 700, view, "start"), { left: 100, top: 92 });
  assert.deepEqual(menuPosition({ left: 950, right: 990, top: 10, bottom: 30 }, 100, view, "start").left, 772);
});

test("KAI-121: a selected agent's task shows on the tab that holds it", () => {
  const live = t("live", { agents: [agentView({ agent_id: "a1", task_id: "live" })] });
  const shelved = t("shelved", { archived: true, agents: [agentView({ agent_id: "a2", task_id: "shelved" })] });
  const done = t("done", { status: "resolved", agents: [agentView({ agent_id: "a3", task_id: "done" })] });
  assert.deepEqual(revealForAgent([live, shelved], [done], "a1"), { taskId: "live", tab: "focus" });
  assert.deepEqual(revealForAgent([live, shelved], [done], "a2"), { taskId: "shelved", tab: "archived" });
  assert.deepEqual(revealForAgent([live, shelved], [done], "a3"), { taskId: "done", tab: "completed" });
  assert.equal(revealForAgent([live], null, "a3"), null, "an unloaded closed task reveals nothing");
});

test("KAI-121: a selected card highlights its lead agent unless it already holds the selection", () => {
  const ended = agentView({ agent_id: "old", task_id: "t", runtime: null });
  const running = agentView({ agent_id: "lead", task_id: "t" });
  const task = t("t", { agents: [ended, running] });
  assert.equal(agentToHighlight([task], "t", null), "lead", "the lead is the first live agent, as the tile shows");
  assert.equal(agentToHighlight([task], "t", "x9"), "lead");
  assert.equal(agentToHighlight([task], "t", "old"), null, "the task already holds the selected agent");
  assert.equal(agentToHighlight([t("empty", { agents: [] })], "empty", null), null, "no agents, nothing to highlight");
  assert.equal(agentToHighlight([task], "closed", null), null, "closed tasks have no tiles");
});
