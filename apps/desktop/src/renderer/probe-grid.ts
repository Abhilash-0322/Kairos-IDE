// Visible-grid capture for live fidelity runs (M15-C1; M3's cell comparison).
// Reads any xterm Terminal, the real @xterm/xterm in the webview or a headless
// one built from the model's snapshot, through the public buffer API only, with
// the same cell fields as conformance/terminal/comparator.mjs. Probe code only:
// the production bundle never imports it.

type Cell = {
  getChars(): string; getWidth(): number;
  getFgColorMode(): number; getFgColor(): number; getBgColorMode(): number; getBgColor(): number;
  isBold(): number; isDim(): number; isItalic(): number; isUnderline(): number; isBlink(): number;
  isInverse(): number; isInvisible(): number; isStrikethrough(): number; isOverline(): number;
};
type Line = { getCell(x: number): Cell | undefined; isWrapped: boolean };
type Buffer = { type: string; viewportY: number; cursorX: number; cursorY: number; getLine(y: number): Line | undefined };
export type GridTerminal = { cols: number; rows: number; buffer: { active: Buffer } };

export type GridCell = { chars: string; width: number; fgMode: number; fg: number; bgMode: number; bg: number; flags: string };
export type Grid = { cols: number; rows: number; buffer: string; cursor: [number, number]; lines: GridCell[][] };

const FLAGS: [string, keyof Cell][] = [["b", "isBold"], ["d", "isDim"], ["i", "isItalic"], ["u", "isUnderline"], ["k", "isBlink"], ["r", "isInverse"], ["h", "isInvisible"], ["s", "isStrikethrough"], ["o", "isOverline"]];

export function captureGrid(term: GridTerminal): Grid {
  const buffer = term.buffer.active;
  const lines: GridCell[][] = [];
  for (let row = 0; row < term.rows; row += 1) {
    const line = buffer.getLine(buffer.viewportY + row);
    const cells: GridCell[] = [];
    for (let x = 0; x < term.cols; x += 1) {
      const cell = line?.getCell(x);
      if (cell === undefined) { cells.push({ chars: "", width: 1, fgMode: 0, fg: 0, bgMode: 0, bg: 0, flags: "" }); continue; }
      cells.push({
        chars: cell.getChars(), width: cell.getWidth(),
        fgMode: cell.getFgColorMode(), fg: cell.getFgColor(), bgMode: cell.getBgColorMode(), bg: cell.getBgColor(),
        flags: FLAGS.filter(([, get]) => (cell[get] as () => number)() !== 0).map(([f]) => f).join(""),
      });
    }
    lines.push(cells);
  }
  return { cols: term.cols, rows: term.rows, buffer: buffer.type, cursor: [buffer.cursorX, buffer.cursorY], lines };
}

/** Every differing cell, as `row,col field: expected != actual`, plus dimension, buffer, and cursor differences. */
export function compareGrids(expected: Grid, actual: Grid): string[] {
  const out: string[] = [];
  for (const key of ["cols", "rows", "buffer"] as const) if (expected[key] !== actual[key]) out.push(`${key}: ${expected[key]} != ${actual[key]}`);
  if (expected.cursor.join() !== actual.cursor.join()) out.push(`cursor: ${expected.cursor.join()} != ${actual.cursor.join()}`);
  const rows = Math.min(expected.lines.length, actual.lines.length);
  for (let r = 0; r < rows; r += 1) {
    const cols = Math.min(expected.lines[r]!.length, actual.lines[r]!.length);
    for (let c = 0; c < cols; c += 1) {
      const e = expected.lines[r]![c]!; const a = actual.lines[r]![c]!;
      for (const field of ["chars", "width", "fgMode", "fg", "bgMode", "bg", "flags"] as const) {
        if (e[field] !== a[field]) out.push(`${r},${c} ${field}: ${JSON.stringify(e[field])} != ${JSON.stringify(a[field])}`);
      }
    }
  }
  return out;
}
