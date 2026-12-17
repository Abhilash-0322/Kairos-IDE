// KAI-122 lane D: the task under review, large in the window toolbar. Review and Prototype
// show it right of the queue toggle and left of the mode title; Supervise (rail visible) does
// not. The badge names the focus agent's task and opens the task and project search when clicked (KAI-241).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TaskBadge, badgeTask, taskBadgeLabel, taskBadgeTooltip } from "../dist/renderer/shell/TaskBadge.js";
import { ShellToolbar } from "../dist/renderer/shell/ShellToolbar.js";
import { railForMode, railOpened, railToggled, taskBadgeShownIn } from "../dist/renderer/shell/rail-visibility.js";
import { agentView, taskView } from "./fake-bridge.mjs";
import { WorkbenchController } from "../dist/renderer/workbench/controller.js";
import { FakeSurface, FakeTimers, MemoryStore, settle } from "./workbench-fakes.mjs";

const state = {
  tasks: [
    taskView({ task_id: "t1", key: "KAI-122", title: "Refine the review tab", agents: [agentView({ agent_id: "a1", task_id: "t1" }), agentView({ agent_id: "a2", task_id: "t1" })] }),
    taskView({ task_id: "t2", key: null, title: "No key yet", agents: [agentView({ agent_id: "a3", task_id: "t2" })] }),
  ],
  closedTasks: [taskView({ task_id: "t9", key: "KAI-100", title: "Already resolved", status: "resolved", agents: [agentView({ agent_id: "a9", task_id: "t9" })] })],
};

test("the badge names the focus agent's task: key and title, from open or closed tasks", () => {
  assert.deepEqual(badgeTask(state, "a2"), { taskId: "t1", handle: "KAI-122", title: "Refine the review tab" });
  assert.deepEqual(badgeTask(state, "a9"), { taskId: "t9", handle: "KAI-100", title: "Already resolved" });
  // No key: the short task ID, as the queue cards show it.
  assert.equal(badgeTask(state, "a3").handle, "t2");
  assert.equal(badgeTask(state, null), null);
  assert.equal(badgeTask(state, "unknown"), null);
  assert.equal(badgeTask({ tasks: [], closedTasks: null }, "a1"), null);
});

test("a different focus agent gives its own task", () => {
  assert.equal(badgeTask(state, "a1").handle, "KAI-122");
  assert.equal(badgeTask(state, "a3").title, "No key yet");
});

test("only the modes that close the rail show the badge", () => {
  assert.equal(taskBadgeShownIn("review"), true);
  assert.equal(taskBadgeShownIn("prototype"), true);
  assert.equal(taskBadgeShownIn("supervise"), false);
});

const toolbar = (badge) => renderToStaticMarkup(createElement(ShellToolbar, {
  title: "Review", badge, viewMenu: createElement("button", { className: "view-menu" }, "View"),
  sidebarVisible: false, onToggleSidebar: () => {}, inspectorVisible: false, onToggleInspector: () => {},
}));

test("placement: queue toggle, then the badge, then the mode title, all before the View menu and inspector toggle", () => {
  const html = toolbar(createElement(TaskBadge, { task: badgeTask(state, "a1"), mode: "review", onOpen: () => {} }));
  const at = (needle) => { const i = html.indexOf(needle); assert.notEqual(i, -1, `missing ${needle}`); return i; };
  const toggle = at('aria-label="Show queue"');
  const badge = at('class="task-badge"');
  const title = at('<span class="title">Review</span>');
  assert.ok(toggle < badge && badge < title, html);
  assert.ok(title < at('class="spacer"') && at('class="spacer"') < at('class="view-menu"') && at('class="view-menu"') < at('aria-label="Show inspector"'));
  // Key and title render as their own spans (the key is never cut; the title takes the ellipsis).
  assert.match(html, /<span class="task-badge-key">KAI-122<\/span><span class="task-badge-title">Refine the review tab<\/span>/);
  assert.match(html, /aria-label="Reviewing KAI-122: Refine the review tab. Switch task or project"/);
  assert.match(html, /title="KAI-122: Refine the review tab\nClick to switch task or project"/);
});

test("without a badge the toolbar is unchanged: toggle, title", () => {
  const html = toolbar(undefined);
  assert.doesNotMatch(html, /task-badge/);
  assert.ok(html.indexOf('aria-label="Show queue"') < html.indexOf('<span class="title">Review</span>'));
});

test("the empty state says no task is selected and still opens the search", () => {
  const html = renderToStaticMarkup(createElement(TaskBadge, { task: null, mode: "review", onOpen: () => {} }));
  assert.match(html, /class="task-badge empty"/);
  assert.match(html, />No task selected</);
  assert.doesNotMatch(html, /task-badge-key/);
  assert.equal(taskBadgeLabel(null, "review"), "No task selected. Switch task or project");
  assert.match(taskBadgeTooltip(null), /pick a task or the project/);
});

test("Prototype names its own verb", () => {
  assert.equal(taskBadgeLabel(badgeTask(state, "a1"), "prototype"), "Prototyping KAI-122: Refine the review tab. Switch task or project");
});

test("clicking the badge calls the open handler, for a task and for the empty state", () => {
  for (const task of [badgeTask(state, "a1"), null]) {
    let opened = 0;
    const element = TaskBadge({ task, mode: "review", onOpen: () => { opened += 1; } });
    assert.equal(element.type, "button");
    assert.equal(element.props.type, "button");
    element.props.onClick();
    assert.equal(opened, 1);
  }
});

test("the badge's handler opens the rail and never closes it, until the next mode change", () => {
  const review = railForMode("review");
  assert.deepEqual(railOpened(review, "review"), { mode: "review", visible: true });
  // Already open (the user toggled it): stays open, same object.
  const shown = railToggled(review, "review");
  assert.equal(railOpened(shown, "review"), shown);
  assert.deepEqual(railOpened(review, "prototype"), { mode: "prototype", visible: true });
  // Supervise's own default is already visible.
  assert.deepEqual(railOpened(railForMode("supervise"), "supervise"), { mode: "supervise", visible: true });
});

test("KAI-122 lane E: in Review's tabs the badge names the agent of Changes, of Worktree once Changes closes, and follows a pick", async () => {
  const tasks = { a1: "t1", a3: "t2" };
  const controller = new WorkbenchController({ windowId: "main", storage: new MemoryStore(), taskForAgent: (id) => tasks[id] ?? null, timers: new FakeTimers(), initialAgentId: "a1" });
  const surface = new FakeSurface({ groups: true });
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  assert.equal(controller.current.shownAgentId, "a1");
  assert.equal(badgeTask(state, controller.current.shownAgentId).handle, "KAI-122");
  controller.closePanel("changes:a1");
  await settle();
  assert.equal(controller.current.shownAgentId, "a1", "the Worktree tab still names the agent");
  controller.openAgent("a3");
  await settle();
  assert.equal(controller.current.shownAgentId, "a3");
  assert.equal(badgeTask(state, controller.current.shownAgentId).title, "No key yet");
  assert.ok(surface.ids().includes("files:workspace:a3") && surface.ids().includes("evidence:t2") && !surface.ids().includes("evidence:t1"), "all three tabs follow the pick");
  controller.dispose();
});
