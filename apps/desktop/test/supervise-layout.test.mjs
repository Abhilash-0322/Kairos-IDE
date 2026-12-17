// KAI-125: the Supervise layout model (supervise/layout.ts). tmux presets,
// the automatic layout (the maintainer 2026-12-03 decision 1: three panes are
// main-horizontal), every drop zone (decision 2: swap, split, main, tile),
// keeping the user's arrangement as panes come and go, and storage.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CORNER_SCALE, MAX_SAVED_LAYOUTS, PRESETS, SuperviseLayouts, applyDrop, autoLayout, autoPreset, cornerIndex, dropCaption, dropTarget,
  insertLeaf, layoutOrder, layoutStorageKey, layoutTree, leafRects, leaves, normalize, pageKey, parseLayout, parseLayouts, presetTree,
  reconcile, removeLeaf, serializeLayouts, sideBand, splitBeside, swapLeaves, tiledRows,
} from "../dist/renderer/supervise/layout.js";
import { WorkbenchController } from "../dist/renderer/workbench/controller.js";
import { FakeTimers, MemoryStore } from "./workbench-fakes.mjs";

const ids = (n) => Array.from({ length: n }, (_, i) => String.fromCharCode(97 + i)); // a, b, c, ...
const rect = (x, y, w, h) => ({ x, y, w, h });
/** Rects rounded so float sums compare. */
function rectsOf(tree) {
  const out = {};
  for (const [id, r] of leafRects(tree)) out[id] = rect(...[r.x, r.y, r.w, r.h].map((n) => Math.round(n * 1e4) / 1e4));
  return out;
}
const rectsOfLayout = (layout) => rectsOf(layoutTree(layout));

test("tmux's seven presets plus automatic", () => {
  assert.deepEqual(PRESETS, ["auto", "even-horizontal", "even-vertical", "main-horizontal", "main-horizontal-mirrored", "main-vertical", "main-vertical-mirrored", "tiled"]);
  const [a, b, c] = ["a", "b", "c"];
  assert.deepEqual(rectsOf(presetTree("even-horizontal", [a, b])), { a: rect(0, 0, 0.5, 1), b: rect(0.5, 0, 0.5, 1) });
  assert.deepEqual(rectsOf(presetTree("even-vertical", [a, b])), { a: rect(0, 0, 1, 0.5), b: rect(0, 0.5, 1, 0.5) });
  assert.deepEqual(rectsOf(presetTree("main-horizontal", [a, b, c])), { a: rect(0, 0, 1, 0.5), b: rect(0, 0.5, 0.5, 0.5), c: rect(0.5, 0.5, 0.5, 0.5) });
  assert.deepEqual(rectsOf(presetTree("main-horizontal-mirrored", [a, b, c])), { b: rect(0, 0, 0.5, 0.5), c: rect(0.5, 0, 0.5, 0.5), a: rect(0, 0.5, 1, 0.5) });
  assert.deepEqual(rectsOf(presetTree("main-vertical", [a, b, c])), { a: rect(0, 0, 0.5, 1), b: rect(0.5, 0, 0.5, 0.5), c: rect(0.5, 0.5, 0.5, 0.5) });
  assert.deepEqual(rectsOf(presetTree("main-vertical-mirrored", [a, b, c])), { b: rect(0, 0, 0.5, 0.5), c: rect(0, 0.5, 0.5, 0.5), a: rect(0.5, 0, 0.5, 1) });
  assert.deepEqual(rectsOf(presetTree("tiled", [a, b, c])), { a: rect(0, 0, 0.5, 0.5), b: rect(0.5, 0, 0.5, 0.5), c: rect(0, 0.5, 1, 0.5) });
  assert.equal(presetTree("tiled", []), null);
  assert.deepEqual(presetTree("main-vertical", ["solo"]), { leaf: "solo" }, "one pane fills the view in every preset");
});

test("automatic: one fills, two side by side, three main on top, four or more tiled in KAI-124's grids", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 8, 9].map(autoPreset), ["even-horizontal", "even-horizontal", "main-horizontal", "tiled", "tiled", "tiled", "tiled", "tiled"]);
  // The View menu's limits (1, 2, 3, 4, 6, 8, 9) keep KAI-124's shapes: 2×2, 3×2, 4×2, 3×3.
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9].map(tiledRows), [[1], [2], [2, 1], [2, 2], [3, 2], [3, 3], [4, 3], [4, 4], [3, 3, 3]]);
  assert.deepEqual(rectsOf(presetTree("auto", ids(1))), { a: rect(0, 0, 1, 1) });
  assert.deepEqual(rectsOf(presetTree("auto", ids(2))), { a: rect(0, 0, 0.5, 1), b: rect(0.5, 0, 0.5, 1) });
  assert.deepEqual(rectsOf(presetTree("auto", ids(3))), { a: rect(0, 0, 1, 0.5), b: rect(0, 0.5, 0.5, 0.5), c: rect(0.5, 0.5, 0.5, 0.5) });
  assert.deepEqual(rectsOf(presetTree("auto", ids(4))), { a: rect(0, 0, 0.5, 0.5), b: rect(0.5, 0, 0.5, 0.5), c: rect(0, 0.5, 0.5, 0.5), d: rect(0.5, 0.5, 0.5, 0.5) });
  const five = rectsOf(presetTree("auto", ids(5)));
  assert.deepEqual(five.a, rect(0, 0, 0.3333, 0.5));
  assert.deepEqual(five.e, rect(0.5, 0.5, 0.5, 0.5), "the last row's panes widen to fill it");
  const six = rectsOf(presetTree("auto", ids(6)));
  assert.deepEqual(six.f, rect(0.6667, 0.5, 0.3333, 0.5));
});

test("tree operations: remove collapses, split nests beside, same-direction splits flatten, swap trades leaves", () => {
  const tree = presetTree("main-horizontal", ["a", "b", "c"]);
  assert.deepEqual(removeLeaf(tree, "b"), { dir: "col", children: [{ leaf: "a" }, { leaf: "c" }], sizes: [0.5, 0.5] });
  assert.equal(removeLeaf({ leaf: "a" }, "a"), null);
  // Splitting a top-level pane of a column on its top edge flattens into the column.
  const split = splitBeside(removeLeaf(tree, "b"), "a", "b", "top");
  assert.deepEqual(split, { dir: "col", children: [{ leaf: "b" }, { leaf: "a" }, { leaf: "c" }], sizes: [0.25, 0.25, 0.5] });
  assert.deepEqual(rectsOf(splitBeside({ leaf: "a" }, "a", "b", "left")), { b: rect(0, 0, 0.5, 1), a: rect(0.5, 0, 0.5, 1) });
  assert.deepEqual(leaves(swapLeaves(tree, "a", "c")), ["c", "b", "a"]);
  assert.deepEqual(normalize({ dir: "row", children: [{ leaf: "x" }], sizes: [3] }), { leaf: "x" });
  // A new pane splits the largest pane: beside it when wide, below it when tall.
  assert.deepEqual(rectsOf(insertLeaf(presetTree("main-horizontal", ["a", "b", "c"]), "d")), {
    a: rect(0, 0, 0.5, 0.5), d: rect(0.5, 0, 0.5, 0.5), b: rect(0, 0.5, 0.5, 0.5), c: rect(0.5, 0.5, 0.5, 0.5),
  });
  assert.deepEqual(rectsOf(insertLeaf(presetTree("even-horizontal", ["a", "b", "c", "d"]), "e")).e, rect(0, 0.5, 0.25, 0.5), "a tall pane splits below");
  assert.deepEqual(insertLeaf(null, "a"), { leaf: "a" });
});

// Hit-testing a 1000×600 grid of the automatic three-pane layout (a on top; b, c below) while dragging b.
test("drop zones: view corners and sides first, then a pane's edge quarter or its center", () => {
  const tree = presetTree("auto", ["a", "b", "c"]);
  const at = (x, y) => dropTarget(tree, "b", x, y, 1000, 600);
  assert.equal(sideBand(1000), 44);
  assert.equal(sideBand(600), 36);
  assert.equal(sideBand(100), 20, "a narrow view keeps a reachable band");
  assert.ok(CORNER_SCALE > 1);
  assert.deepEqual(at(20, 20), { kind: "corner", corner: "top-left" });
  assert.deepEqual(at(980, 20), { kind: "corner", corner: "top-right" });
  assert.deepEqual(at(20, 590), { kind: "corner", corner: "bottom-left" });
  assert.deepEqual(at(980, 590), { kind: "corner", corner: "bottom-right" });
  assert.deepEqual(at(20, 300), { kind: "side", side: "left" });
  assert.deepEqual(at(990, 300), { kind: "side", side: "right" });
  assert.deepEqual(at(500, 20), { kind: "side", side: "top" });
  assert.deepEqual(at(500, 590), { kind: "side", side: "bottom" });
  assert.deepEqual(at(500, 150), { kind: "swap", target: "a" });
  assert.deepEqual(at(500, 40), { kind: "split", target: "a", edge: "top" });
  assert.deepEqual(at(500, 280), { kind: "split", target: "a", edge: "bottom" });
  assert.deepEqual(at(100, 150), { kind: "split", target: "a", edge: "left" });
  assert.deepEqual(at(900, 450), { kind: "split", target: "c", edge: "right" });
  assert.deepEqual(at(700, 450), { kind: "swap", target: "c" });
  assert.deepEqual(at(250, 450), { kind: "stay" }, "over its own pane nothing changes");
  assert.deepEqual(at(-5, 300), { kind: "side", side: "left" }, "an overshoot past the edge still means that side");
  assert.deepEqual(at(1010, 610), { kind: "corner", corner: "bottom-right" });
  assert.deepEqual(at(-100, 300), { kind: "stay" }, "releasing far outside the grid cancels the move");
  assert.deepEqual(at(500, 700), { kind: "stay" });
  assert.equal(dropTarget(null, "b", 5, 5, 1000, 600), null);
  // One pane: no sides or corners to drop on.
  assert.deepEqual(dropTarget({ leaf: "a" }, "a", 5, 5, 1000, 600), { kind: "stay" });
});

test("drops: center swaps and keeps the preset; an edge splits into a custom tree", () => {
  const panes = ["a", "b", "c"];
  const swapped = applyDrop(null, panes, "b", { kind: "swap", target: "a" });
  assert.deepEqual(swapped, { preset: "auto", order: ["b", "a", "c"] });
  assert.deepEqual(rectsOfLayout(swapped).b, rect(0, 0, 1, 0.5), "b takes a's place as the main pane");
  const split = applyDrop(null, panes, "b", { kind: "split", target: "a", edge: "top" });
  assert.equal(split.preset, "custom");
  assert.deepEqual(rectsOfLayout(split), { b: rect(0, 0, 1, 0.25), a: rect(0, 0.25, 1, 0.25), c: rect(0, 0.5, 1, 0.5) });
  const right = applyDrop(null, panes, "a", { kind: "split", target: "c", edge: "right" });
  assert.deepEqual(rectsOfLayout(right), { b: rect(0, 0, 0.5, 1), c: rect(0.5, 0, 0.25, 1), a: rect(0.75, 0, 0.25, 1) });
  // A swap inside a custom tree trades the two leaves.
  assert.deepEqual(leaves(layoutTree(applyDrop(split, panes, "c", { kind: "swap", target: "b" }))), ["c", "a", "b"]);
  // Nothing moves for a stay, a drop on itself, or an unknown pane.
  assert.deepEqual(applyDrop(null, panes, "b", { kind: "stay" }), autoLayout(panes));
  assert.deepEqual(applyDrop(null, panes, "b", { kind: "swap", target: "b" }), autoLayout(panes));
  assert.deepEqual(applyDrop(null, panes, "zz", { kind: "side", side: "left" }), autoLayout(panes));
});

test("drops: a side makes the dragged pane the main pane there; a corner tiles with it in that corner", () => {
  const panes = ["a", "b", "c"];
  const side = (s) => applyDrop(null, panes, "c", { kind: "side", side: s });
  assert.deepEqual(side("left"), { preset: "main-vertical", order: ["c", "a", "b"] });
  assert.deepEqual(rectsOfLayout(side("left")).c, rect(0, 0, 0.5, 1));
  assert.deepEqual(rectsOfLayout(side("right")).c, rect(0.5, 0, 0.5, 1));
  assert.deepEqual(rectsOfLayout(side("top")).c, rect(0, 0, 1, 0.5));
  assert.deepEqual(rectsOfLayout(side("bottom")).c, rect(0, 0.5, 1, 0.5));
  assert.equal(side("right").preset, "main-vertical-mirrored");
  assert.equal(side("bottom").preset, "main-horizontal-mirrored");
  const four = ["a", "b", "c", "d"];
  assert.deepEqual([["top-left", 0], ["top-right", 1], ["bottom-left", 2], ["bottom-right", 3]].map(([c]) => cornerIndex(c, 4)), [0, 1, 2, 3]);
  assert.equal(cornerIndex("bottom-left", 5), 3, "five tiles: the bottom row starts at the fourth");
  const corner = (c, dragged) => applyDrop(null, four, dragged, { kind: "corner", corner: c });
  assert.deepEqual(corner("top-left", "d"), { preset: "tiled", order: ["d", "a", "b", "c"] });
  assert.deepEqual(rectsOfLayout(corner("top-left", "d")).d, rect(0, 0, 0.5, 0.5));
  assert.deepEqual(rectsOfLayout(corner("top-right", "d")).d, rect(0.5, 0, 0.5, 0.5));
  assert.deepEqual(rectsOfLayout(corner("bottom-left", "a")).a, rect(0, 0.5, 0.5, 0.5));
  assert.deepEqual(rectsOfLayout(corner("bottom-right", "a")).a, rect(0.5, 0.5, 0.5, 0.5));
  // From a custom tree, a side drop reads the tree's order.
  const custom = applyDrop(null, panes, "b", { kind: "split", target: "a", edge: "top" });
  assert.deepEqual(applyDrop(custom, panes, "c", { kind: "side", side: "left" }), { preset: "main-vertical", order: ["c", "b", "a"] });
});

test("the user's arrangement survives panes coming and going", () => {
  // A preset keeps its order for the panes still here and appends new ones.
  assert.deepEqual(reconcile({ preset: "main-vertical", order: ["c", "a", "b"] }, ["a", "b", "d"]), { preset: "main-vertical", order: ["a", "b", "d"] });
  assert.deepEqual(reconcile(null, ["x", "y"]), autoLayout(["x", "y"]));
  // A custom tree loses the pane that left and splits its largest pane for a new one.
  const custom = applyDrop(null, ["a", "b", "c"], "b", { kind: "split", target: "a", edge: "top" });
  const shrunk = reconcile(custom, ["a", "c"]);
  assert.equal(shrunk.preset, "custom");
  assert.deepEqual(rectsOfLayout(shrunk), { a: rect(0, 0, 1, 0.3333), c: rect(0, 0.3333, 1, 0.6667) });
  const grown = reconcile(shrunk, ["a", "c", "d"]);
  assert.deepEqual(rectsOfLayout(grown), { a: rect(0, 0, 1, 0.3333), c: rect(0, 0.3333, 0.5, 0.6667), d: rect(0.5, 0.3333, 0.5, 0.6667) });
  // Every pane of a custom tree gone: back to automatic.
  assert.deepEqual(reconcile(custom, ["z"]), autoLayout(["z"]));
  assert.deepEqual(layoutOrder(custom), ["b", "a", "c"]);
});

test("layouts round-trip through storage; malformed entries are dropped and the rest kept", () => {
  const custom = applyDrop(null, ["a", "b", "c"], "b", { kind: "split", target: "a", edge: "left" });
  const map = new Map([["tasks:0", { preset: "tiled", order: ["t1", "t2"] }], ["task:t9:0", custom]]);
  assert.deepEqual(parseLayouts(serializeLayouts(map)), map);
  for (const raw of [null, "", "{bad", "{}", "null", "[1]"]) assert.equal(parseLayouts(raw).size, 0, String(raw));
  const bad = [
    { preset: "spiral", order: ["a"] },
    { preset: "tiled", order: ["a", "a"] },
    { preset: "tiled", order: [""] },
    { preset: "custom", tree: { dir: "row", children: [{ leaf: "a" }, { leaf: "a" }], sizes: [1, 1] } },
    { preset: "custom", tree: { dir: "row", children: [{ leaf: "a" }, { leaf: "b" }], sizes: [1, -1] } },
    { preset: "custom", tree: { dir: "diag", children: [{ leaf: "a" }, { leaf: "b" }], sizes: [1, 1] } },
    { preset: "custom", tree: { dir: "row", children: [{ leaf: "a" }], sizes: [1] } },
  ];
  for (const layout of bad) assert.equal(parseLayout(layout), null, JSON.stringify(layout));
  let deep = { leaf: "z" };
  for (let i = 0; i < 12; i += 1) deep = { dir: i % 2 ? "row" : "col", children: [deep, { leaf: `n${i}` }], sizes: [1, 1] };
  assert.equal(parseLayout({ preset: "custom", tree: deep }), null, "a tree deeper than eight levels is refused");
  const mixed = JSON.stringify([["tasks:0", bad[0]], ["tasks:1", { preset: "auto", order: ["a"] }], ["", { preset: "auto", order: [] }]]);
  assert.deepEqual([...parseLayouts(mixed).keys()], ["tasks:1"]);
  assert.equal(pageKey(null, 2), "tasks:2");
  assert.equal(pageKey("t1", 0), "task:t1:0");
  assert.equal(layoutStorageKey("main"), "kairos.supervise.layout:main");
});

test("the window's layout store writes through, keeps the newest 40 pages, and clears on reset", () => {
  const storage = new MemoryStore();
  const store = new SuperviseLayouts(storage, "w1");
  let notified = 0;
  store.subscribe(() => { notified += 1; });
  store.set("tasks:0", { preset: "tiled", order: ["a", "b"] });
  assert.equal(store.current, 1);
  assert.equal(notified, 1);
  store.set("tasks:0", { preset: "tiled", order: ["a", "b"] });
  assert.equal(notified, 1, "an unchanged layout writes nothing");
  assert.deepEqual(new SuperviseLayouts(storage, "w1").get("tasks:0"), { preset: "tiled", order: ["a", "b"] }, "a new window object reads it back");
  assert.equal(new SuperviseLayouts(storage, "w2").get("tasks:0"), null, "layouts are per window");
  for (let i = 0; i < MAX_SAVED_LAYOUTS + 5; i += 1) store.set(`task:t${i}:0`, { preset: "auto", order: [`a${i}`] });
  assert.equal(store.get("tasks:0"), null, "the oldest page is forgotten first");
  assert.notEqual(store.get(`task:t${MAX_SAVED_LAYOUTS + 4}:0`), null);
  assert.equal(parseLayouts(storage.getItem(layoutStorageKey("w1"))).size, MAX_SAVED_LAYOUTS);
  store.clear();
  assert.equal(store.get(`task:t${MAX_SAVED_LAYOUTS + 4}:0`), null);
  assert.equal(parseLayouts(storage.getItem(layoutStorageKey("w1"))).size, 0);
  // Blocked storage never breaks the layout for this session.
  const blocked = new SuperviseLayouts({ getItem() { throw new Error("blocked"); }, setItem() { throw new Error("full"); } }, "w3");
  blocked.set("tasks:0", { preset: "auto", order: ["a"] });
  assert.deepEqual(blocked.get("tasks:0"), { preset: "auto", order: ["a"] });
});

test("the workbench controller owns the window's layout store", () => {
  const storage = new MemoryStore({ [layoutStorageKey("main")]: JSON.stringify([["tasks:0", { preset: "even-vertical", order: ["t1", "t2"] }]]) });
  const controller = new WorkbenchController({ windowId: "main", storage, taskForAgent: () => null, timers: new FakeTimers() });
  assert.deepEqual(controller.superviseLayouts.get("tasks:0"), { preset: "even-vertical", order: ["t1", "t2"] });
});

test("the drop caption says what a drop does", () => {
  const titleOf = (id) => `Pane ${id}`;
  assert.equal(dropCaption({ kind: "swap", target: "a" }, titleOf), "Swap with Pane a");
  assert.equal(dropCaption({ kind: "split", target: "a", edge: "left" }, titleOf), "Split Pane a: this pane takes its left half");
  assert.equal(dropCaption({ kind: "side", side: "right" }, titleOf), "Main on right: this pane is the main pane");
  assert.equal(dropCaption({ kind: "corner", corner: "bottom-left" }, titleOf), "Tiled grid, this pane in the bottom left corner");
  assert.equal(dropCaption(null, titleOf), "Drop to keep this pane where it is");
});
