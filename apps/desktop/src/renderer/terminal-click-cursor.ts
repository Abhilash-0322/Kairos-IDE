// KAI-128: click to move the cursor. A terminal app owns its cursor, so the
// view can only ask it to move by typing arrow keys, as iTerm's Option-click
// and Ghostty's click-to-move do. This file computes the keys from the xterm
// buffer and does no DOM work, so node tests drive it with fake buffers.
//
// Safety rule: the keys stay on the cursor's logical line (rows joined by
// xterm's soft wrap) and are left and right arrows only. Up and down recall
// history in shells and in Claude Code's input, so a click on another row
// sends nothing. A click past the end of the text stops at the end of the
// text, or at the cursor if the cursor is already further right.

/** The parts of xterm's IBufferCell, IBufferLine, and IBuffer this file reads. */
export type CellLike = { getChars(): string; getWidth(): number };
export type LineLike = { readonly isWrapped: boolean; getCell(x: number): CellLike | undefined };
export type BufferLike = {
  readonly cursorX: number;
  readonly cursorY: number;
  readonly baseY: number;
  readonly length: number;
  getLine(y: number): LineLike | undefined;
};

export type ClickTarget = {
  buffer: BufferLike;
  cols: number;
  /** The clicked cell: a column, and a row counted from the top of the buffer (viewportY + the viewport row). */
  col: number;
  row: number;
  /** DECCKM: the app asked for SS3 arrows (ESC O C) instead of CSI arrows (ESC [ C). */
  applicationCursor: boolean;
};

const ESC = "\x1b";

/** The first row of the logical line `row` belongs to. */
function lineStart(buffer: BufferLike, row: number): number {
  let r = row;
  while (r > 0 && buffer.getLine(r)?.isWrapped === true) r -= 1;
  return r;
}

/** The arrow keys that move the cursor to the clicked cell, or null when the click should not move it. */
export function clickCursorKeys(target: ClickTarget): string | null {
  const { buffer, cols } = target;
  if (cols <= 0 || target.col < 0 || target.col >= cols || target.row < 0 || target.row >= buffer.length) return null;
  const cursorRow = buffer.baseY + buffer.cursorY;
  const start = lineStart(buffer, cursorRow);
  if (lineStart(buffer, target.row) !== start) return null;
  let end = cursorRow + 1;
  while (end < buffer.length && buffer.getLine(end)?.isWrapped === true) end += 1;

  // Cells of the logical line, in reading order.
  const cells: CellLike[] = [];
  for (let r = start; r < end; r += 1) {
    const line = buffer.getLine(r);
    for (let c = 0; c < cols; c += 1) cells.push(line?.getCell(c) ?? { getChars: () => "", getWidth: () => 1 });
  }
  const at = (row: number, col: number) => (row - start) * cols + col;
  const cursor = Math.min(at(cursorRow, Math.min(buffer.cursorX, cols)), cells.length);
  let clicked = at(target.row, target.col);
  // The right half of a wide character belongs to the character.
  while (clicked > 0 && cells[clicked]?.getWidth() === 0) clicked -= 1;

  // One past the last character that is not blank.
  let textEnd = 0;
  for (let i = cells.length - 1; i >= 0; i -= 1) {
    const chars = cells[i]!.getChars();
    if (chars !== "" && chars !== " ") { textEnd = i + Math.max(1, cells[i]!.getWidth()); break; }
  }
  const goal = Math.min(clicked, Math.max(textEnd, cursor));
  if (goal === cursor) return null;

  // One arrow per character: the trailing cell of a wide character takes no key.
  const [from, to] = goal > cursor ? [cursor, goal] : [goal, cursor];
  let presses = 0;
  for (let i = from; i < to; i += 1) if ((cells[i]?.getWidth() ?? 1) !== 0) presses += 1;
  if (presses === 0) return null;
  const arrow = `${ESC}${target.applicationCursor ? "O" : "["}${goal > cursor ? "C" : "D"}`;
  return arrow.repeat(presses);
}

/** The cell under a point, from the drawn screen's box and the grid size; null outside the grid. */
export function cellAt(point: { x: number; y: number }, screen: { left: number; top: number; width: number; height: number }, cols: number, rows: number): { col: number; row: number } | null {
  if (cols <= 0 || rows <= 0 || screen.width <= 0 || screen.height <= 0) return null;
  const col = Math.floor(((point.x - screen.left) / screen.width) * cols);
  const row = Math.floor(((point.y - screen.top) / screen.height) * rows);
  if (col < 0 || row < 0 || col >= cols || row >= rows) return null;
  return { col, row };
}
