// KAI-124: the toolbar's View menu and its panes-per-page limit for the
// Supervise multiplexer: the stored preference, the menu's items, the paging
// and grid shapes each choice produces, and the toolbar render. KAI-125: the
// shapes come from the layout model's automatic layout (supervise/layout.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SUPERVISE_HOME, TILES_PER_PAGE_CHOICES, superviseScreen, tilesPerPage } from "../dist/renderer/supervise/model.js";
import { leafRects, presetTree, tiledRows } from "../dist/renderer/supervise/layout.js";
import { DEFAULT_VIEW_PREFS, VIEW_PREFS_KEY, ViewPrefsStore, parseViewPrefs } from "../dist/renderer/shell/view-prefs.js";
import { ViewMenu, viewMenuItems } from "../dist/renderer/shell/ViewMenu.js";
import { ShellToolbar } from "../dist/renderer/shell/ShellToolbar.js";
import { agentView, taskView } from "./fake-bridge.mjs";
import { MemoryStore } from "./workbench-fakes.mjs";

const tasks = (n) => Array.from({ length: n }, (_, i) => taskView({ task_id: `t${i + 1}`, title: `Task ${i + 1}`, agents: [agentView({ agent_id: `a${i + 1}`, task_id: `t${i + 1}` })] }));

test("only the offered limits are accepted; anything else reads as six", () => {
  assert.deepEqual([...TILES_PER_PAGE_CHOICES], [1, 2, 3, 4, 6, 8, 9]);
  for (const n of TILES_PER_PAGE_CHOICES) assert.equal(tilesPerPage(n), n);
  for (const bad of [0, 5, 7, 10, -1, 2.5, "4", null, undefined]) assert.equal(tilesPerPage(bad), 6);
  assert.deepEqual(parseViewPrefs(null), DEFAULT_VIEW_PREFS);
  assert.deepEqual(parseViewPrefs("{bad"), DEFAULT_VIEW_PREFS);
  assert.deepEqual(parseViewPrefs('{"panesPerPage":9}'), { ...DEFAULT_VIEW_PREFS, panesPerPage: 9 });
  assert.deepEqual(parseViewPrefs('{"panesPerPage":7}'), { ...DEFAULT_VIEW_PREFS, panesPerPage: 6 });
});

test("every limit has a grid that fits its tiles", () => {
  for (let n = 1; n <= 9; n += 1) {
    const rects = [...leafRects(presetTree("auto", Array.from({ length: n }, (_, i) => `p${i}`))).values()];
    const cols = Math.max(...[...new Set(rects.map((r) => r.y.toFixed(4)))].map((y) => rects.filter((r) => r.y.toFixed(4) === y).length));
    const rows = new Set(rects.map((r) => r.y.toFixed(4))).size;
    assert.ok(rects.length === n && cols <= 4 && rows <= 3, `${n} tiles -> ${cols}x${rows}`);
  }
  assert.deepEqual(tiledRows(8), [4, 4]);
  assert.deepEqual(tiledRows(9), [3, 3, 3]);
});

test("the multiplexer pages by the chosen limit", () => {
  const list = tasks(10);
  const nine = superviseScreen(SUPERVISE_HOME, list, 9);
  assert.equal(nine.tiles.length, 9);
  assert.deepEqual(nine.tabs.map((t) => t.label), ["Tasks 1–9", "Tasks 10"]);
  const two = superviseScreen(SUPERVISE_HOME, list, 2);
  assert.equal(two.tabs.length, 5);
  assert.equal(two.tiles.length, 2);
  assert.equal(superviseScreen(SUPERVISE_HOME, list).tiles.length, 6, "the default stays six");
  // A page past the end after raising the limit clamps to the last page.
  assert.equal(superviseScreen({ ...SUPERVISE_HOME, page: 4 }, list, 9).page, 1);
  // A revealed tile's page follows the limit.
  assert.equal(superviseScreen({ taskId: null, page: 0, reveal: "t7" }, list, 3).page, 2);
});

test("the store persists a choice, notifies once, and ignores invalid values", () => {
  const storage = new MemoryStore();
  const store = new ViewPrefsStore(storage);
  let calls = 0;
  store.subscribe(() => { calls += 1; });
  store.update({ panesPerPage: 4 });
  store.update({ panesPerPage: 4 });
  store.update({ panesPerPage: 5 });
  assert.equal(calls, 2, "a repeat is no change; an invalid value resets to the default");
  assert.equal(store.current.panesPerPage, 6);
  store.update({ panesPerPage: 9 });
  assert.equal(new ViewPrefsStore(storage).current.panesPerPage, 9, "a new window reads the stored choice");
  assert.equal(JSON.parse(storage.getItem(VIEW_PREFS_KEY)).panesPerPage, 9);
  const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); } };
  const fallback = new ViewPrefsStore(broken);
  fallback.update({ panesPerPage: 3 });
  assert.equal(fallback.current.panesPerPage, 3, "storage failure keeps the choice for this run");
});

test("the menu checks the current limit and marks the default", () => {
  const picked = [];
  const items = viewMenuItems({ panesPerPage: 8 }, (patch) => picked.push(patch));
  const choices = items.filter((i) => i.kind === undefined);
  assert.deepEqual(choices.map((i) => i.label), ["1 pane", "2 panes", "3 panes", "4 panes", "6 panes", "8 panes", "9 panes"]);
  assert.deepEqual(choices.filter((i) => i.checked).map((i) => i.label), ["8 panes"]);
  assert.equal(choices.find((i) => i.hint === "default").label, "6 panes");
  choices[0].onSelect();
  assert.deepEqual(picked, [{ panesPerPage: 1 }]);
});

test("the toolbar renders the View button after the spacer, before the inspector toggle", () => {
  const html = renderToStaticMarkup(createElement(ShellToolbar, {
    title: "Supervise", viewMenu: createElement(ViewMenu, { store: new ViewPrefsStore(new MemoryStore()) }), onToggleInspector: () => {},
  }));
  const spacer = html.indexOf('class="spacer"');
  const view = html.indexOf('aria-label="View options"');
  const inspector = html.indexOf('aria-label="Show inspector"');
  assert.ok(spacer >= 0 && spacer < view && view < inspector, html);
  assert.match(html, /aria-haspopup="menu"/);
});
