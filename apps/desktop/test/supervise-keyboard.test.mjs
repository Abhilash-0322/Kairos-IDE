// KAI-356: Supervise keyboard navigation (Shift+ArrowLeft steps one level out like Back;
// ArrowLeft/ArrowRight moves between panes in visual layout order, across pages, and while zoomed).
import assert from "node:assert/strict";
import { test } from "node:test";
import { stepSupervisePane, superviseKeyAction, visualTileOrder } from "../dist/renderer/supervise/keyboard.js";
import { autoLayout, reconcile } from "../dist/renderer/supervise/layout.js";
import { SUPERVISE_HOME, superviseScreen, zoomScreen } from "../dist/renderer/supervise/model.js";
import { agentView, statusView, taskView } from "./fake-bridge.mjs";

const live = (id, task) => agentView({ agent_id: id, task_id: task, runtime: { session_id: `s-${id}`, runtime_epoch: 1 }, status: statusView() });

const makeTasks = (n) => Array.from({ length: n }, (_, i) => taskView({
  task_id: `t${i + 1}`, title: `Task ${i + 1}`, order_key: `a${i}`, agents: [live(`a${i + 1}`, `t${i + 1}`)],
}));

const bigTask = (n) => taskView({
  task_id: "big", title: "Big task", agents: Array.from({ length: n }, (_, i) => live(`b${i + 1}`, "big")),
});

/** Fake DOM element whose `closest(selector)` matches any of its owned tokens. */
const el = (...matches) => ({
  closest(selector) {
    return matches.some((m) => selector.includes(m)) ? {} : null;
  },
});

const key = (k, mods = {}) => ({
  key: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, defaultPrevented: false, ...mods,
});

const baseCtx = (overrides = {}) => ({
  visible: true, inTask: false, hasPanes: true, target: null, active: null, modalOpen: false, pageOpen: false, ...overrides,
});

test("Shift+ArrowLeft returns back only while inside a task and not blocked by inputs or overlays", () => {
  assert.deepEqual(superviseKeyAction(key("ArrowLeft", { shiftKey: true }), baseCtx({ inTask: true })), { kind: "back" });
  assert.equal(superviseKeyAction(key("ArrowLeft", { shiftKey: true }), baseCtx({ inTask: false })), null, "tasks level has no back");
  assert.equal(superviseKeyAction(key("ArrowLeft", { shiftKey: true }), baseCtx({ inTask: true, visible: false })), null, "hidden supervise ignores keys");
  assert.equal(superviseKeyAction(key("ArrowLeft", { shiftKey: true }), baseCtx({ inTask: true, modalOpen: true })), null, "modal blocks back");
  assert.equal(superviseKeyAction(key("ArrowLeft", { shiftKey: true }), baseCtx({ inTask: true, pageOpen: true })), null, "overlay page blocks back");
  assert.equal(superviseKeyAction(key("ArrowLeft", { shiftKey: true, metaKey: true }), baseCtx({ inTask: true })), null, "extra modifier does not match");
  assert.equal(superviseKeyAction(key("ArrowLeft", { shiftKey: true, isComposing: true }), baseCtx({ inTask: true })), null, "IME composing ignored");
  assert.equal(superviseKeyAction(key("ArrowLeft", { shiftKey: true, defaultPrevented: true }), baseCtx({ inTask: true })), null, "already handled ignored");
  assert.equal(superviseKeyAction(key("ArrowRight", { shiftKey: true }), baseCtx({ inTask: true })), null, "Shift+ArrowRight is not back");
});

test("Shift+ArrowLeft works from a Supervise terminal pane but never steals selection from real text inputs or QChat", () => {
  const superviseTermTextarea = el(".sv .terminal-wrap", ".terminal-wrap", "textarea");
  assert.deepEqual(
    superviseKeyAction(key("ArrowLeft", { shiftKey: true }), baseCtx({ inTask: true, target: superviseTermTextarea, active: superviseTermTextarea })),
    { kind: "back" },
    "works when xterm's helper textarea inside a Supervise pane has focus",
  );

  for (const owner of ["input", "textarea", ".cm-editor", "[contenteditable]", ".qchat", ".sv-search", "[role='menu']"]) {
    assert.equal(
      superviseKeyAction(key("ArrowLeft", { shiftKey: true }), baseCtx({ inTask: true, active: el(owner) })),
      null,
      `does not steal Shift+ArrowLeft from ${owner}`,
    );
  }
});

test("plain ArrowLeft and ArrowRight navigate panes, never stealing from terminals, inputs, or widgets", () => {
  assert.deepEqual(superviseKeyAction(key("ArrowRight"), baseCtx()), { kind: "pane", direction: 1 });
  assert.deepEqual(superviseKeyAction(key("ArrowLeft"), baseCtx()), { kind: "pane", direction: -1 });
  assert.equal(superviseKeyAction(key("ArrowRight"), baseCtx({ hasPanes: false })), null);
  assert.equal(superviseKeyAction(key("ArrowRight"), baseCtx({ visible: false })), null);
  assert.equal(superviseKeyAction(key("ArrowRight"), baseCtx({ modalOpen: true })), null);
  assert.equal(superviseKeyAction(key("ArrowRight"), baseCtx({ pageOpen: true })), null);

  const superviseTerm = el(".sv .terminal-wrap", ".terminal-wrap", "textarea");
  assert.equal(superviseKeyAction(key("ArrowLeft"), baseCtx({ active: superviseTerm })), null, "terminal keeps ArrowLeft for cursor movement");
  assert.equal(superviseKeyAction(key("ArrowRight"), baseCtx({ target: superviseTerm })), null, "terminal keeps ArrowRight for cursor movement");

  for (const owner of ["input", "textarea", "select", ".cm-editor", "[role='tablist']", "[role='radiogroup']", ".sv-search", ".qchat"]) {
    assert.equal(superviseKeyAction(key("ArrowRight"), baseCtx({ active: el(owner) })), null, `does not steal ArrowRight from ${owner}`);
  }
});

test("stepSupervisePane moves in visual layout order and wraps on a single page", () => {
  const list = makeTasks(3);
  const screen = superviseScreen(SUPERVISE_HOME, list, 6);
  const ids = screen.tiles.map((t) => t.key);

  // Main on right (main-vertical-mirrored): visual order puts rest (t2, t3) on the left and main (t1) on the right.
  const mirrored = { preset: "main-vertical-mirrored", order: ids };
  assert.deepEqual(visualTileOrder(screen.tiles, mirrored).map((t) => t.key), ["t2", "t3", "t1"]);

  const step = (direction, focusAgentId) => stepSupervisePane({
    direction, screen, layout: mirrored, focusAgentId, zoomAgentId: null,
    nav: SUPERVISE_HOME, search: { query: "", page: 0 }, tasks: list, panesPerPage: 6, stale: false, getLayout: () => null,
  });

  // Unfocused: Right enters first visual pane (a2), Left enters last visual pane (a1).
  assert.deepEqual(step(1, null), { kind: "focus", agentId: "a2" });
  assert.deepEqual(step(-1, null), { kind: "focus", agentId: "a1" });
  // Stepping forward through visual order: a2 -> a3 -> a1 -> wraps to a2.
  assert.deepEqual(step(1, "a2"), { kind: "focus", agentId: "a3" });
  assert.deepEqual(step(1, "a3"), { kind: "focus", agentId: "a1" });
  assert.deepEqual(step(1, "a1"), { kind: "focus", agentId: "a2" });
  // Stepping backward: a2 -> wraps to a1 -> a3.
  assert.deepEqual(step(-1, "a2"), { kind: "focus", agentId: "a1" });
  assert.deepEqual(step(-1, "a1"), { kind: "focus", agentId: "a3" });
});

test("stepSupervisePane crosses page boundaries on multi-page levels and focuses the entry pane", () => {
  const list = makeTasks(4);
  const nav0 = { taskId: null, page: 0, reveal: null };
  const screen0 = superviseScreen(nav0, list, 2); // Page 0: t1, t2; Page 1: t3, t4
  const layout0 = reconcile(null, screen0.tiles.map((t) => t.key));

  // From last pane of page 0 going right -> page 1, first pane (a3).
  assert.deepEqual(stepSupervisePane({
    direction: 1, screen: screen0, layout: layout0, focusAgentId: "a2", zoomAgentId: null,
    nav: nav0, search: { query: "", page: 0 }, tasks: list, panesPerPage: 2, stale: false, getLayout: () => null,
  }), { kind: "page", page: 1, agentId: "a3" });

  // From first pane of page 0 going left -> wraps to page 1, last pane (a4).
  assert.deepEqual(stepSupervisePane({
    direction: -1, screen: screen0, layout: layout0, focusAgentId: "a1", zoomAgentId: null,
    nav: nav0, search: { query: "", page: 0 }, tasks: list, panesPerPage: 2, stale: false, getLayout: () => null,
  }), { kind: "page", page: 1, agentId: "a4" });

  // Single pane on a single page: no-op when already focused.
  const one = makeTasks(1);
  const screenOne = superviseScreen(SUPERVISE_HOME, one, 6);
  assert.equal(stepSupervisePane({
    direction: 1, screen: screenOne, layout: autoLayout(["t1"]), focusAgentId: "a1", zoomAgentId: null,
    nav: SUPERVISE_HOME, search: { query: "", page: 0 }, tasks: one, panesPerPage: 6, stale: false, getLayout: () => null,
  }), null);
});

test("stepSupervisePane cycles through a task's agents while zoomed", () => {
  const list = [bigTask(3)];
  const nav = { taskId: "big", page: 0, reveal: null };
  const screen = zoomScreen(superviseScreen(nav, list, 6), "b1", false);
  const layout = autoLayout(screen.tiles.map((t) => t.key));

  assert.deepEqual(stepSupervisePane({
    direction: 1, screen, layout, focusAgentId: "b1", zoomAgentId: "b1",
    nav, search: { query: "", page: 0 }, tasks: list, panesPerPage: 6, stale: false, getLayout: () => null,
  }), { kind: "zoom", agentId: "b2" });

  assert.deepEqual(stepSupervisePane({
    direction: -1, screen, layout, focusAgentId: "b1", zoomAgentId: "b1",
    nav, search: { query: "", page: 0 }, tasks: list, panesPerPage: 6, stale: false, getLayout: () => null,
  }), { kind: "zoom", agentId: "b3" });

  // Single-agent task zoomed: no-op.
  const solo = [bigTask(1)];
  const soloScreen = zoomScreen(superviseScreen(nav, solo, 6), "b1", false);
  assert.equal(stepSupervisePane({
    direction: 1, screen: soloScreen, layout: autoLayout(["b1"]), focusAgentId: "b1", zoomAgentId: "b1",
    nav, search: { query: "", page: 0 }, tasks: solo, panesPerPage: 6, stale: false, getLayout: () => null,
  }), null);
});
