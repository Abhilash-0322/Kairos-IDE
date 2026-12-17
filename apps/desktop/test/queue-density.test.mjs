// KAI-133: Settings › Appearance › Task cards. The per-device store (two
// defaults, Task layout and Task view, each Maximal or Minimal; the ⋯ menu's
// per-card overrides; the chevron's compress-all), the desktop and phone
// Settings sections, and the minimal-layout rules in queue.css.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DEFAULT_VIEW_PREFS, viewPrefs } from "../dist/renderer/shell/view-prefs.js";
import { applyViewStyle, customizeView } from "../dist/renderer/shell/view-style.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  cardCompressed, cardLayout, DEFAULT_DENSITY_PREFS, densityPrefs, DensityStore, LAYOUT_KEY, LAYOUT_OVERRIDES_KEY, parseLayoutOverrides, parseMode, readDensityPrefs, VIEW_KEY,
} from "../dist/renderer/queue/density-prefs.js";
import { AppearanceTab } from "../dist/renderer/settings/sections/AppearanceTab.js";
import { TaskCardsSection } from "../dist/renderer/mobile/SettingsScreen.js";
import { MemoryStore } from "./workbench-fakes.mjs";
import { ListModel } from "../dist/renderer/load.js";
import { QueueRail } from "../dist/renderer/queue/QueueRail.js";
import { FakeBridge, PROJECT, taskView } from "./fake-bridge.mjs";

test("defaults: maximal layout and view; anything malformed reads as the default", () => {
  assert.deepEqual(DEFAULT_DENSITY_PREFS, { layout: "maximal", view: "maximal" });
  assert.deepEqual(readDensityPrefs(null), DEFAULT_DENSITY_PREFS);
  assert.deepEqual(readDensityPrefs(new MemoryStore()), DEFAULT_DENSITY_PREFS);
  for (const bad of [null, undefined, "", "Minimal", "condensed", "compact", "{}"]) assert.equal(parseMode(bad), "maximal");
  assert.equal(parseMode("minimal"), "minimal");
  const throwing = { getItem() { throw new Error("denied"); } };
  assert.deepEqual(readDensityPrefs(throwing), DEFAULT_DENSITY_PREFS);
  assert.deepEqual(new DensityStore(throwing).current, { layout: "maximal", view: "maximal", layoutOverrides: {}, compressed: false, compressOverrides: {} });
  for (const bad of [null, "", "[]", "nope", "{\"a\":\"huge\"}", "3"]) assert.deepEqual(parseLayoutOverrides(bad), {});
  assert.deepEqual(parseLayoutOverrides('{"a":"minimal","b":"maximal","c":7,"":"minimal"}'), { a: "minimal", b: "maximal" });
});

test("the store saves a default, drops the key at maximal, and notifies once per real change", () => {
  const storage = new MemoryStore();
  const store = new DensityStore(storage);
  let calls = 0;
  const off = store.subscribe(() => { calls += 1; });
  store.update({ layout: "minimal" });
  store.update({ layout: "minimal" });
  assert.equal(calls, 1);
  assert.equal(storage.getItem(LAYOUT_KEY), "minimal");
  store.update({ view: "minimal" });
  assert.equal(storage.getItem(VIEW_KEY), "minimal");
  store.update({ layout: "maximal", view: "maximal" });
  assert.equal(storage.getItem(LAYOUT_KEY), null);
  assert.equal(storage.getItem(VIEW_KEY), null);
  assert.equal(calls, 3);
  off();
  store.update({ layout: "minimal" });
  assert.equal(calls, 3);
});

test("view minimal starts every card compressed, in this store and in a fresh one", () => {
  const storage = new MemoryStore();
  const store = new DensityStore(storage);
  assert.equal(cardCompressed(store.current, "t1"), false);
  store.update({ view: "minimal" });
  assert.equal(cardCompressed(store.current, "t1"), true);
  assert.equal(cardCompressed(new DensityStore(storage).current, "t2"), true);
});

test("the ⋯ menu overrides one card's layout (kept per device) and view (this run only)", () => {
  const storage = new MemoryStore();
  const store = new DensityStore(storage);
  store.setTaskLayout("t1", "minimal");
  assert.equal(cardLayout(store.current, "t1"), "minimal");
  assert.equal(cardLayout(store.current, "t2"), "maximal");
  assert.deepEqual(JSON.parse(storage.getItem(LAYOUT_OVERRIDES_KEY)), { t1: "minimal" });
  assert.equal(cardLayout(new DensityStore(storage).current, "t1"), "minimal", "the layout override survives a restart");
  // Choosing the default drops the override and its key.
  store.setTaskLayout("t1", "maximal");
  assert.equal(storage.getItem(LAYOUT_OVERRIDES_KEY), null);

  store.setTaskCompressed("t1", true);
  assert.equal(cardCompressed(store.current, "t1"), true);
  assert.equal(cardCompressed(store.current, "t2"), false);
  assert.equal(cardCompressed(new DensityStore(storage).current, "t1"), false, "a compress override is never persisted");
});

test("the chevron compresses or expands every card and clears the ⋯ compress overrides", () => {
  const store = new DensityStore(new MemoryStore());
  store.setTaskCompressed("t1", true);
  store.setCompressedAll(true);
  assert.deepEqual(store.current.compressOverrides, {});
  for (const id of ["t1", "t2", "t3"]) assert.equal(cardCompressed(store.current, id), true);
  store.setTaskCompressed("t2", false);
  assert.equal(cardCompressed(store.current, "t2"), false);
  store.setCompressedAll(false);
  for (const id of ["t1", "t2", "t3"]) assert.equal(cardCompressed(store.current, id), false);
});

test("changing a default in Settings applies it to every card again", () => {
  const storage = new MemoryStore();
  const store = new DensityStore(storage);
  store.setTaskLayout("t1", "minimal");
  store.setTaskCompressed("t2", true);
  store.update({ layout: "minimal" });
  assert.deepEqual(store.current.layoutOverrides, {});
  assert.equal(storage.getItem(LAYOUT_OVERRIDES_KEY), null);
  assert.equal(cardCompressed(store.current, "t2"), true, "a layout change leaves the view alone");
  store.update({ view: "minimal" });
  store.setTaskCompressed("t3", false);
  store.update({ view: "maximal" });
  for (const id of ["t1", "t2", "t3"]) assert.equal(cardCompressed(store.current, id), false);
});

test("a storage error never throws; the choice still applies for this run", () => {
  const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("full"); }, removeItem() { throw new Error("denied"); } };
  const store = new DensityStore(broken);
  store.update({ layout: "minimal", view: "minimal" });
  store.setTaskLayout("t1", "maximal");
  assert.equal(cardLayout(store.current, "t1"), "maximal");
  assert.equal(cardLayout(store.current, "t2"), "minimal");
  assert.equal(cardCompressed(store.current, "t2"), true);
});

test("refresh picks up a change another window wrote", () => {
  const storage = new MemoryStore();
  const store = new DensityStore(storage);
  let calls = 0;
  store.subscribe(() => { calls += 1; });
  store.refresh();
  assert.equal(calls, 0);
  storage.setItem(LAYOUT_KEY, "minimal");
  storage.setItem(VIEW_KEY, "minimal");
  storage.setItem(LAYOUT_OVERRIDES_KEY, '{"t9":"maximal"}');
  store.refresh();
  assert.equal(calls, 1);
  assert.equal(cardLayout(store.current, "t1"), "minimal");
  assert.equal(cardLayout(store.current, "t9"), "maximal");
  assert.equal(cardCompressed(store.current, "t1"), true);
});

test("the desktop tab renders Task appearance, with a labeled Task layout and Task view, between Appearance and Terminal", () => {
  const html = renderToStaticMarkup(createElement(AppearanceTab, { ctx: {} }));
  for (const text of ["Task appearance", "Task layout", "Task view", "Maximal", "Minimal"]) {
    assert.ok(html.includes(text), text);
  }
  assert.equal(html.match(/role="radiogroup" aria-label="Task (layout|view)"/g)?.length, 2);
  assert.ok(html.indexOf("Opaque backgrounds") < html.indexOf("Task appearance"), "after the Appearance card");
  assert.ok(html.indexOf("Task appearance") < html.indexOf("Terminal preview"), "before the Terminal card");
});

test("KAI-231: Appearance holds the style, Supervise panes, Task notifications, and Capacity and scheduling", () => {
  const html = renderToStaticMarkup(createElement(AppearanceTab, { ctx: {} }));
  assert.match(html, /role="radiogroup" aria-label="Style"/);
  assert.match(html, /role="radiogroup" aria-label="Supervise panes"/);
  assert.match(html, /aria-label="Task notifications" checked=""/);
  assert.ok(html.indexOf("Task appearance") < html.indexOf('aria-label="Capacity and scheduling"'));
  assert.match(html, /<input type="checkbox" role="switch" aria-label="Capacity panel"\/>/, "KAI-129: off until the user turns it on");
});

test("KAI-231: a style sets every part at once, and changing one part makes it Custom", (t) => {
  t.after(() => { applyViewStyle("maximal"); viewPrefs.update({ ...DEFAULT_VIEW_PREFS }); });
  const now = () => [viewPrefs.current.viewStyle, densityPrefs.current.layout, densityPrefs.current.view, viewPrefs.current.supervisePanes, viewPrefs.current.capacityPanel];
  assert.equal(viewPrefs.current.viewStyle, "custom", "an upgrade keeps the user's own mix");
  applyViewStyle("minimal");
  assert.deepEqual(now(), ["minimal", "minimal", "minimal", "minimal", false]);
  applyViewStyle("maximal");
  assert.deepEqual(now(), ["maximal", "maximal", "maximal", "maximal", true]);
  customizeView({ capacityPanel: false });
  assert.deepEqual(now(), ["custom", "maximal", "maximal", "maximal", false]);
  applyViewStyle("minimal");
  customizeView({ layout: "maximal" });
  assert.deepEqual(now(), ["custom", "maximal", "minimal", "minimal", false]);
});

test("the phone's Settings has the same two choices", () => {
  const html = renderToStaticMarkup(createElement(TaskCardsSection));
  for (const text of ["Task cards", "Task layout", "Task view", "Maximal", "Minimal"]) assert.ok(html.includes(text), text);
  assert.equal(html.match(/aria-label="Task (layout|view)"/g)?.length, 2);
});

async function railHtml() {
  const tasks = [
    taskView({ task_id: "t1", key: "HAB-1", title: "Streak reminders", order_key: "a0", status: "backlog", priority: "high", summary: "A daily nudge.", agents: [] }),
    taskView({ task_id: "t2", key: "HAB-2", title: "Onboarding", order_key: "b0", status: "backlog", priority: "low", summary: "First run.", agents: [] }),
  ];
  const bridge = new FakeBridge();
  bridge.on("project.list", async () => ({ projects: [PROJECT], next_cursor: null }));
  bridge.on("task.list", async () => ({ tasks: tasks.map(({ agents: _a, ...row }) => row), next_cursor: null }));
  bridge.on("task.get", async (body) => ({ task: tasks.find((t) => t.task_id === body.task_id) }));
  bridge.on("attention.list", async () => ({ records: [], next_cursor: null }));
  const model = new ListModel(bridge);
  await model.load();
  const intents = { openAgent() {}, openDocument() {}, openFiles() {}, setMode() {} };
  return renderToStaticMarkup(createElement(QueueRail, { bridge, model, intents, selectedAgentId: null }));
}
const cardOf = (html, id) => html.slice(html.indexOf(`data-task-id="${id}"`) - 300, html.indexOf(`data-task-id="${id}"`) + 4000);
const classOf = (html, id) => /class="(task fq-card[^"]*)"[^>]*data-task-id="/.exec(html.slice(html.lastIndexOf("<", html.indexOf(`data-task-id="${id}"`))))?.[1] ?? "";

test("the rail follows the defaults and each card's ⋯ override", async () => {
  try {
    let html = await railHtml();
    assert.doesNotMatch(classOf(html, "t1"), /condensed/, "maximal by default");
    assert.match(cardOf(html, "t1"), /aria-label="Collapse task HAB-1"/);

    densityPrefs.update({ layout: "minimal", view: "minimal" });
    densityPrefs.setTaskLayout("t2", "maximal");
    densityPrefs.setTaskCompressed("t2", false);
    html = await railHtml();
    assert.match(classOf(html, "t1"), /condensed/, "minimal layout from Settings");
    assert.match(cardOf(html, "t1"), /aria-label="Expand task HAB-1"/, "minimal view starts compressed");
    assert.doesNotMatch(classOf(html, "t2"), /condensed/, "the ⋯ layout override");
    assert.match(cardOf(html, "t2"), /aria-label="Collapse task HAB-2"/, "the ⋯ view override");
  } finally {
    densityPrefs.update({ layout: "maximal", view: "maximal" });
  }
});

test("queue.css carries the condensed card: small type, a no-wrap badge row, the full-width summary, and one-line agents", () => {
  const css = readFileSync(new URL("../src/renderer/queue/queue.css", import.meta.url), "utf8");
  const blockOf = (selector) => {
    const start = css.indexOf(`${selector} {`);
    assert.ok(start >= 0, `missing ${selector}`);
    return css.slice(start, css.indexOf("}", start));
  };
  assert.match(blockOf(".fq-card.condensed .fq-badges"), /flex-wrap: nowrap/);
  assert.match(blockOf(".queue-rail .fq-card.condensed .fq-badge"), /font-size: 8\.5px/);
  assert.match(blockOf(".queue-rail .fq-view-context-inline"), /font-size: 8\.5px/);
  assert.match(blockOf(".queue-rail .fq-summary-toggle"), /font-size: 8\.5px/);
  assert.match(blockOf(".fq-summary-full .fq-summary"), /font-size: 11\.5px/);
  assert.match(blockOf(".queue-rail .fq-agent.compact .fq-agent-body"), /flex-direction: row/);
});
