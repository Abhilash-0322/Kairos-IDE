// KAI-110 lane 4: the development-process UI. Static renders (no effects), so
// the list and development models are loaded first; interactions are checked
// through the pure ops the controls send and the development.mutate calls the
// model makes for them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DEVELOPMENT_PHASES, PHASE_TITLES, STEP_STATUS_LABELS, defaultDevelopmentProcess, stepsIn } from "@kairos/domain/development";
import { ListModel } from "../dist/renderer/load.js";
import { QueueRail } from "../dist/renderer/queue/QueueRail.js";
import { availableSortModes, resolvedSort, sortTasks, SORT_LABELS } from "../dist/renderer/queue/queue-view.js";
import { ProcessOff } from "../dist/renderer/development/ProcessTab.js";
import { ProcessBoard } from "../dist/renderer/development/ProcessView.js";
import { developmentFor } from "../dist/renderer/development/model.js";
import { ReviewBarView } from "../dist/renderer/development/viewer-bar.js";
import { StepChip, WaitsOnLine, PhaseHeading, linkMenuItems } from "../dist/renderer/development/queue-hooks.js";
import { layoutProjectMap } from "../dist/renderer/development/panels.js";
import {
  OFF_TEXT, artifactState, contractForPath, contractOpenPath, linkOp, looseModuleTaskKeys, markIncompleteOp, markerAdvanceOp, moduleLinkOp, moduleTaskKeys, nextForYou, stepChipLabel,
} from "../dist/renderer/development/view.js";
import { PANEL_COMPONENTS } from "../dist/renderer/workbench/PanelViews.js";
import { PANEL_KINDS, defaultTitle, panelId, parseParams } from "../dist/renderer/workbench/panels.js";
import { ModeSwitcher } from "../dist/renderer/workbench/Workbench.js";
import { WorkbenchController } from "../dist/renderer/workbench/controller.js";
import { restoreLayout, serializeLayout } from "../dist/renderer/workbench/layout.js";
import { FakeBridge, PROJECT, taskView } from "./fake-bridge.mjs";
import { FakeSurface, FakeTimers, MemoryStore, dockviewPayload, settle as settleWorkbench } from "./workbench-fakes.mjs";

const NOW = "2026-12-02T12:00:00.000Z";
const noIntents = { openAgent() {}, openDocument() {}, openFiles() {}, setMode() {} };
const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const ids = (n) => Array.from({ length: n }, (_, i) => `0193a6f0-0000-7000-8000-${String(i).padStart(12, "0")}`);

function processFixture(overrides = {}) {
  return { ...defaultDevelopmentProcess(NOW), ...overrides };
}

function devGet(process, { artifacts = [], tickets = [], moduleFiles = [] } = {}) {
  return { project_id: "p1", process, project_dir: "/projects/kairos", artifacts, module_files: moduleFiles, tickets };
}

const TASKS = () => [
  taskView({ task_id: "t1", key: "KAI-1", title: "Write the concept", order_key: "a0", status: "in-progress", agents: [] }),
  taskView({ task_id: "t2", key: "KAI-2", title: "Scaffold the repo", order_key: "b0", status: "backlog", agents: [] }),
  taskView({ task_id: "t3", key: "KAI-3", title: "Unrelated chore", order_key: "c0", status: "backlog", agents: [] }),
  taskView({ task_id: "t4", key: "KAI-4", title: "Research", order_key: "d0", status: "backlog", agents: [] }),
];

/** A loaded list model and a started development model over one fake bridge. */
async function loaded({ get, tasks = TASKS(), projects = [PROJECT], mutate } = {}) {
  const bridge = new FakeBridge();
  const db = new Map(tasks.map((t) => [t.task_id, t]));
  bridge.on("project.list", async () => ({ projects, next_cursor: null }));
  bridge.on("task.list", async (body) => ({ tasks: [...db.values()].filter((t) => body.statuses.includes(t.status)).map(({ agents: _a, ...row }) => row), next_cursor: null }));
  bridge.on("task.get", async (body) => ({ task: db.get(body.task_id) }));
  bridge.on("attention.list", async () => ({ records: [], next_cursor: null }));
  let current = get ?? devGet(processFixture());
  bridge.on("development.get", async () => current);
  bridge.on("development.contracts", async () => ({ contracts: [] }));
  bridge.on("development.steward_state", async () => ({ running: false }));
  bridge.on("development.fq_projects", async () => ({ projects: [] }));
  bridge.on("development.mutate", mutate ?? (async () => ({ process: current.process })));
  const model = new ListModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  const mint = ids(20);
  const dev = developmentFor(bridge, model);
  dev.options.mintId = () => mint.shift();
  dev.start();
  await settle(5);
  return { bridge, model, dev, setGet: (g) => { current = g; } };
}

const mutateCalls = (bridge) => bridge.calls.filter((c) => c.type === "development.mutate");

/** The ProcessContext a loaded development model hands to the full-screen ProcessBoard. */
function boardCtx(dev, model) {
  const snap = dev.current;
  return { dev, snap, data: snap.data, process: snap.data.process, projectId: "p1", projectName: "Kairos", intents: noIntents, tasksByKey: new Map(model.current.tasks.map((t) => [t.key, t])), focusTask() {}, now: Date.parse(NOW) };
}

// ------------------------------------------------- Process in the toolbar

test("the rail shows Focus and Completed (Archived is in their right-click menu); Process is a choice in the toolbar's mode switcher", async () => {
  const { bridge, model } = await loaded();
  const html = renderToStaticMarkup(createElement(QueueRail, { bridge, model, intents: noIntents, selectedAgentId: null }));
  assert.doesNotMatch(html, />Process</);
  const focus = html.indexOf(">Focus "), completed = html.indexOf(">Completed");
  assert.ok(focus > 0 && completed > focus, "Focus, then Completed");
  assert.doesNotMatch(html, />Archived/, "Archived is not a tab until chosen from the right-click menu");
  assert.match(html, /role="tab" aria-selected="true"[^>]*>Focus /, "Focus stays a selected tab");

  const bar = renderToStaticMarkup(createElement(ModeSwitcher, { mode: "supervise", onMode: () => {}, onReset: () => {}, onProcess: () => {}, processDisabled: false }));
  const segmented = bar.indexOf('role="radiogroup"');
  const process = bar.indexOf('>Process<span class="wb-experimental">Experimental</span></button>');
  assert.ok(process > segmented && process < bar.indexOf('class="wb-mode-menu"'), "Process is inside the mode switcher's control and says it is experimental");
  // Without a selected project the button is disabled, like the process.open command.
  const disabled = renderToStaticMarkup(createElement(ModeSwitcher, { mode: "supervise", onMode: () => {}, onReset: () => {}, onProcess: () => {}, processDisabled: true }));
  assert.match(disabled, /<button type="button" role="radio" class="wb-mode-process"[^>]*disabled=""[^>]*>Process</);
});

test("off, the Process view shows Focus Queue's text and Enable; Enable sends set_enabled true", async () => {
  const { bridge, dev } = await loaded({ get: devGet(processFixture({ enabled: false })) });
  const html = renderToStaticMarkup(createElement(ProcessOff, { dev, snap: dev.current, projectName: "Kairos" }));
  assert.ok(html.includes(OFF_TEXT.replace(/→/g, "→")), "the off text");
  assert.match(html, />Enable development process</);

  await dev.mutate({ kind: "set_enabled", enabled: true }, "Enabling…");
  const [call] = mutateCalls(bridge);
  assert.deepEqual(call.body, { command_id: ids(1)[0], project_id: "p1", op: { kind: "set_enabled", enabled: true } });
});

test("each phase's step lanes carry Focus Queue's titles, summaries and status labels", async () => {
  for (const phase of DEVELOPMENT_PHASES) {
    const { dev, model } = await loaded({ get: devGet(processFixture({ currentPhase: phase })) });
    const html = renderToStaticMarkup(createElement(ProcessBoard, { ctx: boardCtx(dev, model), maximized: true }));
    const esc = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    for (const step of stepsIn(phase)) {
      assert.ok(html.includes(esc(step.title)), `${phase}: ${step.title}`);
      // The Modules phase shows its steps as header rows; the other phases' lanes carry the summaries.
      if (phase !== "implementation") assert.ok(html.includes(esc(step.summary)), `${phase}: ${step.id} summary`);
    }
    assert.ok(html.includes(STEP_STATUS_LABELS.pending), `${phase}: Not started label`);
    // The phase timeline names every phase and marks the current one as viewed.
    for (const p of DEVELOPMENT_PHASES) assert.ok(html.includes(esc(PHASE_TITLES[p])), `${phase}: timeline ${p}`);
    assert.match(html, /class="dev-tl current viewed"/);
  }
});

test("the marker advances pending → done → accepted and Mark incomplete returns to pending, through development.mutate", async () => {
  assert.deepEqual(markerAdvanceOp("concept", "pending"), { kind: "set_step_status", step: "concept", status: "done" });
  assert.deepEqual(markerAdvanceOp("concept", "inProgress"), { kind: "set_step_status", step: "concept", status: "done" });
  assert.deepEqual(markerAdvanceOp("concept", "done"), { kind: "set_step_status", step: "concept", status: "accepted" });
  assert.deepEqual(markIncompleteOp("concept"), { kind: "set_step_status", step: "concept", status: "pending" });

  const accepted = processFixture({ steps: { concept: { status: "accepted", updatedAt: NOW, source: "human", checkedArtifacts: [] } } });
  const { bridge, dev } = await loaded({ mutate: async () => ({ process: accepted }) });
  assert.equal(await dev.mutate(markerAdvanceOp("concept", "done")), true);
  assert.equal(await dev.mutate(markIncompleteOp("concept")), true);
  assert.deepEqual(mutateCalls(bridge).map((c) => c.body.op), [
    { kind: "set_step_status", step: "concept", status: "accepted" },
    { kind: "set_step_status", step: "concept", status: "pending" },
  ]);
  // The response's process shows at once.
  assert.equal(dev.current.data.process.steps.concept.status, "accepted");
});

test("a refused mutation shows Focus Queue's message without the error code", async () => {
  const refused = Object.assign(new Error("Accept the criteria of M1 first."), { code: "E_REFUSED" });
  const { dev } = await loaded({ mutate: async () => refused });
  assert.equal(await dev.mutate({ kind: "set_module_status", module_id: "m2", status: "criteriaAccepted" }), false);
  assert.equal(dev.current.message, "Accept the criteria of M1 first.");
});

test("artifact chips: checked, exists, or missing, with matching classes in the full view", async () => {
  const artifacts = [
    { artifact: "concept.md", file: "concept.md", step_id: "concept", exists: true, checked: true },
    { artifact: "research.md", file: "research.md", step_id: "research", exists: true, checked: false },
    { artifact: "prd.md", file: "prd.md", step_id: "prd", exists: false, checked: false },
  ];
  assert.deepEqual(artifacts.map(artifactState), ["checked", "exists", "missing"]);
  const { dev, model } = await loaded({ get: devGet(processFixture(), { artifacts }) });
  const html = renderToStaticMarkup(createElement(ProcessBoard, { ctx: boardCtx(dev, model), maximized: true }));
  assert.match(html, /class="dev-chip doc checked"[^>]*>[\s\S]*?concept\.md/);
  assert.match(html, /class="dev-chip doc exists"[^>]*>[\s\S]*?research\.md/);
  assert.match(html, /class="dev-chip doc missing" disabled=""[^>]*>[\s\S]*?prd\.md/);
  // Next for you: the existing, unchecked document comes first.
  assert.equal(nextForYou(devGet(processFixture(), { artifacts }), null).title, "Review research.md");
});

test("the full view shows the module cards in the Modules phase only", async () => {
  const modules = [{ id: "m1", name: "M1 · Coordinator", file: "modules/m1.md", criteriaAccepted: false, implemented: false, qaAccepted: false }];
  const inModules = await loaded({ get: devGet(processFixture({ currentPhase: "implementation", modules })) });
  const html = renderToStaticMarkup(createElement(ProcessBoard, { ctx: boardCtx(inModules.dev, inModules.model), maximized: true }));
  assert.match(html, /class="dev-modules-phase"/);
  assert.match(html, /M1 · Coordinator/);
  assert.match(html, /Parallel review/);

  const inPlanning = await loaded({ get: devGet(processFixture({ modules })) });
  const planning = renderToStaticMarkup(createElement(ProcessBoard, { ctx: boardCtx(inPlanning.dev, inPlanning.model), maximized: true }));
  assert.doesNotMatch(planning, /dev-modules-phase/);
});

// ----------------------------------------------------------------------- full view

test("the development panel kind is registered, titled, parsed from a saved layout, and opens maximized", async () => {
  for (const kind of ["development", "guideline", "projectmap"]) {
    assert.ok(PANEL_KINDS.includes(kind), kind);
    assert.equal(typeof PANEL_COMPONENTS[kind], "function", `${kind} component`);
  }
  assert.deepEqual(parseParams("development", { kind: "development" }), { kind: "development" });
  assert.equal(panelId({ kind: "development" }), "development");
  assert.equal(defaultTitle({ kind: "development" }), "Process (experimental)");
  assert.equal(defaultTitle({ kind: "projectmap" }), "Project map (experimental)");
  assert.deepEqual(parseParams("guideline", { kind: "guideline", name: "concept-guideline.md" }), { kind: "guideline", name: "concept-guideline.md" });
  assert.equal(parseParams("guideline", { kind: "guideline", name: "../secrets.md" }), null);
  assert.deepEqual(parseParams("projectmap", { kind: "projectmap" }), { kind: "projectmap" });

  // A saved layout with the Process panel restores. KAI-123: it lives in Review; Supervise holds agents only.
  const spec = { id: "development", params: { kind: "development" }, title: "Process" };
  assert.equal(restoreLayout(serializeLayout("main", "review", dockviewPayload([spec])), "main").ok, true);
  assert.equal(restoreLayout(serializeLayout("main", "supervise", dockviewPayload([spec])), "main").ok, false);

  // openDevelopment opens it and maximizes it; the toggle restores the grid.
  const controller = new WorkbenchController({ windowId: "main", storage: new MemoryStore(), timers: new FakeTimers(), writeDelayMs: 500, taskForAgent: () => null, onLog: () => {} });
  const surface = new FakeSurface();
  let maximized = null;
  surface.maximizePanel = (id) => { maximized = id; };
  surface.isMaximized = (id) => maximized === id;
  surface.exitMaximized = () => { maximized = null; };
  controller.attach(surface);
  await settleWorkbench();
  controller.openDevelopment();
  await settleWorkbench();
  assert.ok(surface.ids().includes("development"));
  assert.equal(maximized, "development");
  controller.toggleMaximized("development");
  assert.equal(maximized, null);
});

test("the full view lists the phase's steps as lanes with linked task chips and an unlinked tray", async () => {
  const process = processFixture({ links: { "KAI-1": { phase: "planning", step: "concept", source: "human", updatedAt: NOW } } });
  const tickets = [
    { id: "KAI-1", title: "Write the concept", summary: "", status: "in-progress", isOpen: true },
    { id: "KAI-3", title: "Unrelated chore", summary: "", status: "backlog", isOpen: true },
  ];
  const { dev, model } = await loaded({ get: devGet(process, { tickets }) });
  const ctx = boardCtx(dev, model);
  const html = renderToStaticMarkup(createElement(ProcessBoard, { ctx, maximized: true }));
  for (const step of stepsIn("planning")) assert.match(html, new RegExp(`data-step-id="${step.id}"`));
  assert.match(html, /data-step-id="concept"[\s\S]*?KAI-1/);
  assert.match(html, /aria-label="Unlinked tasks"[\s\S]*?KAI-3/);
  assert.match(html, /aria-label="Outside the process"/);
  // Steps phases show lanes; the module cards belong to the Modules phase only.
  assert.doesNotMatch(html, /class="dev-modules-phase"/);
  assert.match(html, />Expand to grid</);
  const grid = renderToStaticMarkup(createElement(ProcessBoard, { ctx, maximized: true, initialGrid: true }));
  assert.match(grid, /class="dev-lanes grid"/);
  assert.match(grid, />Side by side</);
});

test("the Modules phase shows one card per module in review order, its tasks as rows, and the sequential wait (canvas fb-3)", async () => {
  const modules = [
    { id: "m1", name: "Coordinator", file: "modules/m1.md", criteriaAccepted: false, implemented: true, qaAccepted: false },
    { id: "m2", name: "PTY host", criteriaAccepted: false, implemented: false, qaAccepted: false },
  ];
  const process = processFixture({
    currentPhase: "implementation", moduleReviewOrder: "sequential", modules,
    links: {
      "KAI-1": { phase: "implementation", step: "build", moduleID: "m1", source: "human", updatedAt: NOW },
      "KAI-4": { phase: "implementation", step: "module-qa", moduleID: "m1", source: "human", updatedAt: NOW },
      "KAI-2": { phase: "implementation", step: "build", source: "human", updatedAt: NOW },
    },
  });
  const tickets = ["KAI-1", "KAI-2", "KAI-4"].map((id) => ({ id, title: id, summary: "", status: "backlog", isOpen: true }));
  const { dev, model } = await loaded({ get: devGet(process, { tickets }) });
  const ctx = boardCtx(dev, model);
  const html = renderToStaticMarkup(createElement(ProcessBoard, { ctx, maximized: true }));
  assert.match(html, /class="dev-modules-phase"/);
  // Real-app check: an earlier phase left open is overdue, not done; the view follows the current phase.
  assert.match(html, /class="dev-tl overdue"[^>]*>\s*<button[^>]*aria-label="View Planning steps"/);
  assert.match(html, /class="dev-tl current viewed"[^>]*>\s*<button[^>]*aria-label="View Modules steps"/);
  assert.doesNotMatch(html, /class="dev-tl done/);
  assert.doesNotMatch(html, /class="dev-lanes( grid)?"/, "no step lanes in the Modules phase");
  assert.doesNotMatch(html, />Expand to grid</);
  const m1 = html.indexOf('data-module-id="m1"'), m2 = html.indexOf('data-module-id="m2"'), loose = html.indexOf('aria-label="No module yet"');
  assert.ok(m1 > 0 && m2 > m1 && loose > m2, "M1, M2, then No module yet");
  assert.match(html.slice(m1, m2), /Tasks \(2\)[\s\S]*KAI-1[\s\S]*BUILD[\s\S]*KAI-4[\s\S]*>QA</);
  assert.match(html.slice(m2, loose), /Waits on M1 · Coordinator: accept its criteria first/);
  assert.match(html.slice(loose), /KAI-2/);
  assert.deepEqual(moduleTaskKeys(process, "m1"), ["KAI-1", "KAI-4"]);
  assert.deepEqual(looseModuleTaskKeys(devGet(process, { tickets })), ["KAI-2"]);
  // Dropping a task on a card links it to that module; a QA task stays on the QA step.
  assert.deepEqual(moduleLinkOp(process, "kai-2", "m2"), { kind: "link", task_key: "KAI-2", step: "build", module: "m2" });
  assert.deepEqual(moduleLinkOp(process, "KAI-4", "m2"), { kind: "link", task_key: "KAI-4", step: "module-qa", module: "m2" });
  assert.deepEqual(moduleLinkOp(process, "KAI-1", null), { kind: "link", task_key: "KAI-1", step: "build" });
});

test("dropping a task on a step sends one link op with the uppercase key; on Outside the process, a null step", async () => {
  assert.deepEqual(linkOp("kai-3", "research"), { kind: "link", task_key: "KAI-3", step: "research" });
  assert.deepEqual(linkOp("KAI-3", null), { kind: "link", task_key: "KAI-3", step: null });
  const { bridge, dev } = await loaded();
  await dev.mutate(linkOp("kai-3", "research"), "Linking…");
  assert.deepEqual(mutateCalls(bridge)[0].body, { command_id: ids(1)[0], project_id: "p1", op: { kind: "link", task_key: "KAI-3", step: "research" } });
});

// ----------------------------------------------------------------------- queue hooks

test("Phase order groups by the linked phase, then No phase yet, then Outside the process, keeping waits-on order", () => {
  const process = processFixture({
    links: {
      "KAI-1": { phase: "planning", step: "concept", source: "human", updatedAt: NOW },
      "KAI-2": { phase: "phase0", step: "scaffolding", source: "human", updatedAt: NOW },
      "KAI-3": { phase: "planning", step: null, source: "human", updatedAt: NOW },
      "KAI-4": { phase: "planning", step: "research", source: "human", updatedAt: NOW },
    },
    dependencies: { "KAI-1": ["KAI-4"] },
  });
  const tasks = [...TASKS(), taskView({ task_id: "t5", key: "KAI-5", title: "No link", order_key: "e0", status: "backlog", agents: [] })];
  assert.deepEqual(sortTasks(tasks, "phase", process).map((t) => t.key), ["KAI-4", "KAI-1", "KAI-2", "KAI-5", "KAI-3"]);
  assert.equal(SORT_LABELS.phase, "Phase order");
  assert.deepEqual(availableSortModes(false), ["queue", "priority", "state", "updated"]);
  assert.deepEqual(availableSortModes(true), ["queue", "priority", "state", "updated", "phase"]);
  assert.equal(resolvedSort("phase", false), "queue");
  assert.match(renderToStaticMarkup(createElement(PhaseHeading, { title: "Planning", count: 2 })), /PLANNING[\s\S]*2/);
});

test("a card shows its step chip and the Waits on line; the chip menu lists each phase's steps, then Outside the process", async () => {
  const process = processFixture({
    links: { "KAI-2": { phase: "phase0", step: "scaffolding", source: "human", updatedAt: NOW } },
    dependencies: { "KAI-2": ["KAI-1", "KAI-4"] },
  });
  const { dev } = await loaded();
  const tasks = TASKS();
  const development = { process, dev, openTasks: tasks };
  assert.equal(stepChipLabel(process, "KAI-2"), "Phase 0 · Scaffolding & environment");
  const chip = renderToStaticMarkup(createElement(StepChip, { task: tasks[1], development }));
  assert.match(chip, /Phase 0 · Scaffolding &amp; environment/);
  const waits = renderToStaticMarkup(createElement(WaitsOnLine, { task: tasks[1], development }));
  assert.match(waits, /Waits on/);
  assert.match(waits, /KAI-1[\s\S]*→[\s\S]*KAI-4/);
  assert.equal(renderToStaticMarkup(createElement(WaitsOnLine, { task: tasks[0], development })), "");

  const linked = [];
  const items = linkMenuItems(process, "kai-2", (step) => linked.push(step));
  assert.deepEqual(items.filter((i) => i.kind === "section").map((i) => i.label), DEVELOPMENT_PHASES.map((p) => PHASE_TITLES[p]));
  assert.equal(items.at(-1).label, "Outside the process");
  assert.equal(items.find((i) => i.label === "Scaffolding & environment").checked, true);
  items.at(-1).onSelect();
  assert.deepEqual(linked, [null]);
});

// ----------------------------------------------------------------------- viewer

test("the viewer bar marks a step document reviewed through set_artifact_checked", async () => {
  const artifacts = [{ artifact: "research.md", file: "research.md", step_id: "research", exists: true, checked: false }];
  const { bridge, dev } = await loaded({ get: devGet(processFixture(), { artifacts }) });
  const html = renderToStaticMarkup(createElement(ReviewBarView, { dev, snap: dev.current, projectId: "p1", path: "research.md", text: "# Research" }));
  assert.match(html, /○ Mark reviewed/);
  assert.match(html, /Research &amp; system design/);
  assert.equal(renderToStaticMarkup(createElement(ReviewBarView, { dev, snap: dev.current, projectId: "p1", path: "notes.md", text: "" })), "");
  await dev.mutate({ kind: "set_artifact_checked", step: "research", artifact: "research.md", checked: true });
  assert.deepEqual(mutateCalls(bridge)[0].body.op, { kind: "set_artifact_checked", step: "research", artifact: "research.md", checked: true });
});

// ----------------------------------------------------------------------- project map

test("the project map lays out phase columns in dependency order, with ghost tasks", () => {
  const layout = layoutProjectMap({
    tasks: [
      { id: "KAI-1", title: "Concept", phase: "planning", step: "concept" },
      { id: "KAI-4", title: "Research", phase: "planning", step: "research" },
      { id: "KAI-3", title: "Chore", phase: "planning", step: null },
      { id: "KAI-9", title: "Loose" },
    ],
    ghosts: [{ title: "Scaffold", phase: "phase0", step: "scaffolding" }],
    edges: [{ from: "KAI-4", to: "KAI-1" }],
  });
  assert.deepEqual(layout.columns, ["Planning", "Phase 0", "No phase yet", "Outside the process"]);
  const planning = layout.nodes.filter((n) => n.column === 0).map((n) => n.id);
  assert.deepEqual(planning, ["KAI-4", "KAI-1"]);
  assert.equal(layout.edges.length, 1);
  assert.ok(layout.nodes.some((n) => n.ghost && n.title === "Scaffold"));
});

// KAI-183: kairosd lists contracts by absolute path; Open (Settings › Harness and the Process view)
// must hand the workbench the project-relative name, or the panel validator refuses it and the
// click only closes Settings onto Supervise.
test("contract Open paths are project-relative and the viewer's sign-off bar matches them", () => {
  const dir = "/Users/x/Library/Application Support/Kairos/projects/p1";
  const live = { role: "engineering", file: `${dir}/agent-contract.md`, draft_file: `${dir}/agent-contract.draft.md`, has_draft: false, file_exists: true, state: "live", lint: [] };
  const drafted = { role: "orchestrator", file: `${dir}/orchestration.md`, draft_file: `${dir}/orchestration.draft.md`, has_draft: true, file_exists: true, state: "unsigned", lint: [] };
  const root = { kind: "project", project_id: "p1" };
  assert.equal(contractOpenPath(live), "agent-contract.md");
  assert.equal(contractOpenPath(drafted), "orchestration.draft.md");
  for (const status of [live, drafted]) {
    assert.notEqual(parseParams("document", { root, path: contractOpenPath(status) }), null);
    assert.equal(parseParams("document", { root, path: status.has_draft ? status.draft_file : status.file }), null, "the absolute path is what the validator refused");
  }
  const contracts = { contracts: [live, drafted] };
  assert.deepEqual(contractForPath(contracts, "agent-contract.md"), { status: live, isDraft: false });
  assert.deepEqual(contractForPath(contracts, "orchestration.draft.md"), { status: drafted, isDraft: true });
  assert.equal(contractForPath(contracts, "plan.md"), null);
});
