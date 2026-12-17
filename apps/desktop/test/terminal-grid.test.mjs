// KAI-240: a terminal's grid follows the cell xterm draws, so a pane is not left 12 % empty.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SCROLLBAR_WIDTH, drawnCell, gridFor, webglWidth } from "../dist/renderer/terminal-grid.js";

const term = (cell) => ({ _core: { _renderService: { dimensions: { css: { cell } } } } });

test("the grid fills the pane up to the scrollbar, whichever renderer draws", () => {
  for (const [width, dpr] of [[7.83, 1], [7.83, 2], [7.2, 1.5]]) {
    for (const pane of [334, 544, 1092]) {
      for (const cell of [{ width: webglWidth(width, dpr), height: 15 }, { width, height: 15 }]) {
        const { cols, rows } = gridFor({ clientWidth: pane, clientHeight: 300 }, cell);
        const free = pane - cols * cell.width;
        assert.ok(free >= SCROLLBAR_WIDTH - 0.01 && free < SCROLLBAR_WIDTH + cell.width, `${pane} px at ${cell.width}: ${free} px free`);
        assert.equal(rows, 20);
      }
    }
  }
  assert.equal(gridFor({ clientWidth: 334, clientHeight: 300 }, { width: 7, height: 15 }).cols, 45, "the hosted Mac's pane had 42");
});

test("WebGL draws whole device pixels: 7.83 is 7 on a plain display and 7.5 on a Retina one", () => {
  assert.deepEqual([webglWidth(7.83, 1), webglWidth(7.83, 2)], [7, 7.5]);
});

test("the drawn cell is unknown until xterm has measured its font, or if xterm changes inside", () => {
  assert.deepEqual(drawnCell(term({ width: 7, height: 15, extra: 1 })), { width: 7, height: 15 });
  for (const none of [{}, { _core: {} }, term(undefined), term({ width: 0, height: 0 })]) assert.equal(drawnCell(none), null);
  assert.deepEqual(gridFor({ clientWidth: 0, clientHeight: 0 }, { width: 7, height: 15 }), { cols: 2, rows: 1 });
});
