// KAI-128: click to move the cursor. A real xterm buffer (the CJS build runs
// in node without a DOM) holds the text, so soft wraps and wide characters are
// xterm's own; clickCursorKeys must answer with the arrows a shell or Claude
// Code needs, and with nothing when a click is off the cursor's line.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { cellAt, clickCursorKeys } from "../dist/renderer/terminal-click-cursor.js";

const require = createRequire(import.meta.url);
const { Terminal } = require("@xterm/xterm");

const RIGHT = "\x1b[C";
const LEFT = "\x1b[D";

async function terminal(text, { cols = 20, rows = 5 } = {}) {
  const term = new Terminal({ cols, rows, allowProposedApi: true });
  await new Promise((resolve) => term.write(text, resolve));
  return term;
}

const click = (term, col, row, applicationCursor = false) =>
  clickCursorKeys({ buffer: term.buffer.active, cols: term.cols, col, row: term.buffer.active.viewportY + row, applicationCursor });

test("a click left of the cursor on its line sends one left arrow per cell", async () => {
  const term = await terminal("$ hello world");
  assert.equal(term.buffer.active.cursorX, 13);
  assert.equal(click(term, 8, 0), LEFT.repeat(5)); // on the "w"
  assert.equal(click(term, 2, 0), LEFT.repeat(11)); // on the "h"
});

test("a click right of the cursor moves right, and stops at the end of the text", async () => {
  const term = await terminal("$ hello world\x1b[6D"); // cursor on the "w"
  assert.equal(term.buffer.active.cursorX, 7);
  assert.equal(click(term, 10, 0), RIGHT.repeat(3));
  // Past the text: to its end, not into the blank cells.
  assert.equal(click(term, 18, 0), RIGHT.repeat(6));
});

test("a click on the cursor, or past the end with the cursor at the end, sends nothing", async () => {
  const term = await terminal("$ hello");
  assert.equal(click(term, 7, 0), null);
  assert.equal(click(term, 15, 0), null);
});

test("application cursor mode (DECCKM) uses SS3 arrows", async () => {
  const term = await terminal("$ hello\x1b[?1h");
  assert.equal(term.modes.applicationCursorKeysMode, true);
  assert.equal(click(term, 4, 0, true), "\x1bOD".repeat(3));
});

test("a click on another row of a soft-wrapped line crosses the wrap", async () => {
  // 20 columns: "$ " + 25 letters wraps once; the cursor ends on row 1.
  const term = await terminal(`$ ${"abcdefghijklmnopqrstuvwxy"}`);
  const b = term.buffer.active;
  assert.equal(b.getLine(1).isWrapped, true);
  assert.deepEqual([b.cursorX, b.cursorY], [7, 1]);
  assert.equal(click(term, 2, 0), LEFT.repeat(25)); // on the "a"
  assert.equal(click(term, 3, 1), LEFT.repeat(4));
});

test("a click on a different logical line sends nothing: up and down would recall history", async () => {
  const term = await terminal("$ ls\r\nfile-a  file-b\r\n$ echo hi");
  assert.equal(term.buffer.active.cursorY, 2);
  assert.equal(click(term, 3, 1), null);
  assert.equal(click(term, 2, 0), null);
  assert.equal(click(term, 4, 3), null); // the empty row under the prompt
});

test("wide characters take one arrow each, and their right half counts as the character", async () => {
  const term = await terminal("$ 日本語abc");
  // "日本語" fills columns 2 to 7; the cursor is at 11.
  assert.equal(term.buffer.active.cursorX, 11);
  assert.equal(click(term, 2, 0), LEFT.repeat(6)); // "日": 3 letters and 3 wide characters
  assert.equal(click(term, 3, 0), LEFT.repeat(6)); // the right half of "日"
  assert.equal(click(term, 4, 0), LEFT.repeat(5)); // "本"
});

test("a Claude Code style prompt row: the caret moves within the row", async () => {
  // Claude Code draws "❯ " and the text, then puts the real cursor at the caret.
  const term = await terminal("────────────────────\r\n❯ fix the bug\x1b[K\r\n────────────────────\x1b[1A\r\x1b[13C");
  assert.deepEqual([term.buffer.active.cursorX, term.buffer.active.cursorY], [13, 1]);
  assert.equal(click(term, 6, 1), LEFT.repeat(7)); // on "the"
  assert.equal(click(term, 5, 0), null); // the rule above
  assert.equal(click(term, 5, 2), null); // the rule below
});

test("a scrolled viewport maps the clicked row through viewportY", async () => {
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\r\n");
  const term = await terminal(`${lines}\r\n$ tail`, { rows: 5 });
  const b = term.buffer.active;
  assert.ok(b.baseY > 0);
  term.scrollLines(-3);
  assert.equal(b.viewportY, b.baseY - 3);
  // Viewport row 4 is now 3 lines above the prompt: no move.
  assert.equal(click(term, 1, 4), null);
  term.scrollToBottom();
  assert.equal(click(term, 2, 4), LEFT.repeat(4));
});

test("clicks outside the grid are ignored", async () => {
  const term = await terminal("$ hi");
  assert.equal(clickCursorKeys({ buffer: term.buffer.active, cols: term.cols, col: -1, row: 0, applicationCursor: false }), null);
  assert.equal(clickCursorKeys({ buffer: term.buffer.active, cols: term.cols, col: 20, row: 0, applicationCursor: false }), null);
  assert.equal(clickCursorKeys({ buffer: term.buffer.active, cols: term.cols, col: 0, row: 999, applicationCursor: false }), null);
});

test("cellAt maps a point in the drawn screen to a cell", () => {
  const screen = { left: 100, top: 50, width: 800, height: 480 }; // 80x24 of 10x20 cells
  assert.deepEqual(cellAt({ x: 100, y: 50 }, screen, 80, 24), { col: 0, row: 0 });
  assert.deepEqual(cellAt({ x: 155, y: 95 }, screen, 80, 24), { col: 5, row: 2 });
  assert.deepEqual(cellAt({ x: 899, y: 529 }, screen, 80, 24), { col: 79, row: 23 });
  assert.equal(cellAt({ x: 900, y: 60 }, screen, 80, 24), null);
  assert.equal(cellAt({ x: 99, y: 60 }, screen, 80, 24), null);
});
