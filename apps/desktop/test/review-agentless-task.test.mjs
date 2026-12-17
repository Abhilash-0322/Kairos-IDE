// KAI-179: Review stays on the task the user picked, even one with no agent (a task a planning
// agent created). Before, picking such a task changed nothing, so Review was built from the last
// focused agent and showed another task's changes, worktree, and terminal. An empty task context
// says so by the task's key, and a folder holding only the creation seed gets a note.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkbenchController } from "../dist/renderer/workbench/controller.js";
import { REVIEW_PLAN_PATH, shownTask } from "../dist/renderer/workbench/modes.js";
import { documentParams, panelSpec } from "../dist/renderer/workbench/panels.js";
import { AgentlessTaskNote, taskLabel } from "../dist/renderer/workbench/PanelViews.js";
import { badgeTaskById } from "../dist/renderer/shell/TaskBadge.js";
import { contextUnwritten, evidenceSections, isSeedText } from "../dist/renderer/viewers/evidence.js";
import { EvidenceList, emptyContextMessage } from "../dist/renderer/viewers/EvidencePanel.js";
import { FakeSurface, FakeTimers, MemoryStore, settle } from "./workbench-fakes.mjs";

const planId = (taskId) => panelSpec(documentParams({ kind: "task", task_id: taskId }, REVIEW_PLAN_PATH)).id;

function setup(opts = {}) {
  const storage = opts.storage ?? new MemoryStore();
  const tasks = new Map(Object.entries({ a1: "t1", a2: "t2" }));
  const plans = [];
  const controller = new WorkbenchController({
    windowId: "main", storage, timers: new FakeTimers(), initialAgentId: "a1",
    taskForAgent: (id) => tasks.get(id) ?? null,
    planExists: async (taskId) => { plans.push(taskId); return true; },
  });
  const surface = new FakeSurface({ groups: true });
  return { controller, surface, storage, plans };
}

/** No panel of another agent or task: the misroute this task fixes. */
function assertOnlyTask(surface, taskId) {
  const ids = surface.ids();
  assert.ok(!ids.some((id) => id.includes("a1") || id.includes("a2") || /t[0-8]\b/.test(id)), `no other task's panels: ${ids.join(", ")}`);
  assert.ok(ids.includes("placeholder:diff"), "the Changes slot explains there is no agent");
  assert.ok(ids.includes(`evidence:${taskId}`), "the picked task's context is the Evidence tab");
}

test("an agentless task picked in Supervise is what Review shows, not the last focused agent's task", async () => {
  const { controller, surface, plans } = setup();
  controller.attach(surface);
  await settle();
  assert.equal(controller.current.mode, "supervise");
  controller.selectTask("t9", null);
  await settle();
  assert.deepEqual(surface.ids(), ["multiplexer"], "a card pick in Supervise opens nothing");
  controller.setMode("review");
  await settle();
  assertOnlyTask(surface, "t9");
  assert.ok(surface.ids().includes(planId("t9")), "the task's plan opens as it does for an agent's task");
  assert.deepEqual(plans, ["t9"]);
  assert.equal(controller.current.shownAgentId, null);
  assert.equal(controller.current.shownTaskId, "t9", "the badge and the placeholder name the task");
});

test("picking an agentless task while in Review retargets Review to it; picking an agent goes back to agents", async () => {
  const { controller, surface } = setup();
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  assert.ok(surface.ids().includes("changes:a1"));
  controller.selectTask("t9", null);
  await settle();
  assertOnlyTask(surface, "t9");
  assert.equal(controller.current.shownTaskId, "t9");
  controller.openAgent("a2");
  await settle();
  const ids = surface.ids();
  for (const id of ["changes:a2", "files:workspace:a2", "evidence:t2", "agent:a2"]) assert.ok(ids.includes(id), id);
  assert.ok(!ids.includes("evidence:t9") && !ids.includes("placeholder:diff") && !ids.includes(planId("t9")));
  assert.equal(controller.current.shownAgentId, "a2");
  assert.equal(controller.current.shownTaskId, null);
});

test("a card whose task owns the focus agent, or a card with an agent, clears the pick", async () => {
  const { controller, surface } = setup();
  controller.attach(surface);
  await settle();
  controller.selectTask("t9", null);
  controller.selectTask("t1", null); // a1's own task: agentToHighlight answers null for it
  controller.setMode("review");
  await settle();
  assert.ok(surface.ids().includes("changes:a1"), "Review shows the focus agent of the picked task");
  controller.setMode("supervise");
  await settle();
  controller.selectTask("t9", null);
  controller.selectTask("t2", "a2");
  controller.setMode("review");
  await settle();
  assert.ok(surface.ids().includes("changes:a2"), "a card with an agent highlights it and Review follows");
  assert.ok(!surface.ids().includes("evidence:t9"));
});

test("a restored Review of an agentless task names the task and keeps building for it", async () => {
  const first = setup();
  first.controller.attach(first.surface);
  first.controller.setMode("review");
  first.controller.selectTask("t9", null);
  await settle();
  first.controller.flush();
  const again = setup({ storage: first.storage });
  const restored = new FakeSurface({ groups: true });
  again.controller.attach(restored);
  await settle();
  assert.equal(again.controller.current.mode, "review");
  assert.equal(again.controller.current.shownTaskId, "t9");
  again.controller.resetLayout();
  await settle();
  assertOnlyTask(restored, "t9");
});

test("shownTask: only the agentless Review template names a task", () => {
  const p = (params) => ({ kind: params.kind, params });
  assert.equal(shownTask([p({ kind: "placeholder", slot: "diff" }), p({ kind: "evidence", taskId: "t9" })]), "t9");
  assert.equal(shownTask([p({ kind: "changes", agentId: "a1" }), p({ kind: "placeholder", slot: "diff" }), p({ kind: "evidence", taskId: "t1" })]), null);
  assert.equal(shownTask([p({ kind: "evidence", taskId: "t1" })]), null);
  assert.equal(shownTask([p({ kind: "placeholder", slot: "diff" })]), null);
});

test("the placeholder, the badge, and the label name the task by its key", () => {
  const state = { tasks: [{ task_id: "t9", key: "KAI-179", title: "Keep review tied to task context" }], closedTasks: [{ task_id: "t8", key: null, title: "" }] };
  assert.equal(taskLabel({ current: state }, "t9"), "KAI-179");
  assert.equal(taskLabel({ current: state }, "t8"), "t8", "no key: the short ID");
  assert.equal(taskLabel({ current: state }, "zz"), null);
  assert.deepEqual(badgeTaskById(state, "t9"), { taskId: "t9", handle: "KAI-179", title: "Keep review tied to task context" });
  assert.equal(badgeTaskById(state, null), null);
  const note = renderToStaticMarkup(createElement(AgentlessTaskNote, { label: "KAI-179" }));
  assert.match(note, /No agent on KAI-179 yet/);
  assert.match(note, /no worktree or changes to review/);
});

const file = (name, size = 100) => ({ name, path: name, kind: "file", size, mtime_ms: 1 });
// The seeds kairosd writes at task creation (packages/context/src/files/layout.ts) and the
// placement agent's plan when it recorded nothing (services/kairosd/src/core-agents/plan.ts).
const SEED_PLAN = "# KAI-179: When a task doesn’t have proper files…\n\n- **What:** \n- **Why:** \n- **How:** \n\n## Success criteria\n\n## Progress\n";
const SEED_LOG = "# KAI-179 agent log\n\nAppend-only decisions, configuration, progress, and evidence.\n";
const PLACED_EMPTY = "# KAI-1: T\n\n- **What:** Not recorded yet.\n- **Why:** Not recorded yet.\n- **How:** Not recorded yet.\n\n## Success criteria\n\nNot recorded yet.\n\n## Progress\n";

test("seed text is recognized; any written line is context", () => {
  for (const text of [SEED_PLAN, SEED_LOG, PLACED_EMPTY, "", "\n"]) assert.equal(isSeedText(text), true, JSON.stringify(text));
  assert.equal(isSeedText(SEED_PLAN.replace("**What:** ", "**What:** Fix Review.")), false);
  assert.equal(isSeedText(SEED_PLAN.replace("## Progress\n", "## Progress\n\n- [x] done\n")), false);
  assert.equal(isSeedText(`${SEED_LOG}\n2026-12-09: chose X.\n`), false);
});

test("an empty or missing task folder says No files in KEY task context yet; a seed-only folder gets a note", () => {
  const empty = evidenceSections([], []);
  assert.equal(renderToStaticMarkup(createElement(EvidenceList, { sections: empty, onOpen: () => {}, taskLabel: "KAI-179" })),
    '<div class="pane-empty">No files in KAI-179 task context yet.</div>');
  assert.equal(emptyContextMessage(), "No files in this task context yet.");

  const root = [file("plan.md"), file("data.md", 0), file("agent-log.md"), file("context.json")];
  const seeded = evidenceSections(root, [], new Map([["plan.md", SEED_PLAN], ["agent-log.md", SEED_LOG]]));
  const docs = new Map([["plan.md", SEED_PLAN], ["agent-log.md", SEED_LOG], ["data.md", ""]]);
  assert.equal(contextUnwritten(seeded, docs), true);
  const out = renderToStaticMarkup(createElement(EvidenceList, { sections: seeded, onOpen: () => {}, taskLabel: "KAI-179", unwritten: true }));
  assert.match(out, /Nothing is written in KAI-179 task context yet: plan.md is still the blank template/);
  assert.match(out, /plan\.md/, "the seed files stay listed, so the plan can be opened and filled");

  // Any written document, evidence file, or unread document is context.
  assert.equal(contextUnwritten(seeded, new Map([...docs, ["plan.md", SEED_PLAN.replace("**Why:** ", "**Why:** Misroute.")]])), false);
  assert.equal(contextUnwritten(seeded, new Map([["agent-log.md", SEED_LOG]])), false, "plan.md not read: assume written");
  assert.equal(contextUnwritten(evidenceSections(root, [file("evidence/run.log")], docs), docs), false);
  assert.equal(contextUnwritten(evidenceSections([...root, file("prompts.md")], [], docs), docs), false);
  assert.equal(contextUnwritten(empty, docs), false, "an empty folder says No files instead");
});
