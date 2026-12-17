// Content serializer: a port of addon-serialize 0.14.0's StringSerializeHandler
// (src/SerializeAddon.ts, Copyright (c) 2019 The xterm.js authors, MIT).
//
// Why a port: addon-serialize compares and emits only the public attribute
// flags, so underline style (SGR 4:2 to 4:5) and underline colour (SGR 58)
// are lost on restore (KAI-007 finding F1). This port keeps the upstream
// algorithm line for line and adds those two attributes to its equality checks
// and its SGR diff. On content without them it emits the same bytes as
// upstream; conformance/test/terminal checks that differentially.
//
// This port is the default content serializer (KAI-007 amendment A1, approved
// 2026-11-12); the pinned addon-serialize path remains selectable for the
// differential test and comparison runs.
import { cellExtras } from "./engine-probe.js";

type Cell = {
  getChars(): string;
  getWidth(): number;
  getFgColorMode(): number;
  getFgColor(): number;
  getBgColorMode(): number;
  getBgColor(): number;
  isFgRGB(): boolean;
  isFgPalette(): boolean;
  isBgRGB(): boolean;
  isBgPalette(): boolean;
  isAttributeDefault(): boolean;
  isInverse(): number;
  isBold(): number;
  isUnderline(): number;
  isOverline(): number;
  isBlink(): number;
  isInvisible(): number;
  isItalic(): number;
  isDim(): number;
  isStrikethrough(): number;
};

type Line = { isWrapped: boolean; length: number; getCell(x: number, cell?: Cell): Cell | undefined };

export type ContentBuffer = {
  length: number;
  baseY: number;
  cursorX: number;
  cursorY: number;
  getLine(y: number): Line | undefined;
  getNullCell(): Cell;
};

function constrain(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(value, high));
}

function equalFg(a: Cell, b: Cell): boolean {
  return a.getFgColorMode() === b.getFgColorMode() && a.getFgColor() === b.getFgColor();
}

function equalBg(a: Cell, b: Cell): boolean {
  return a.getBgColorMode() === b.getBgColorMode() && a.getBgColor() === b.getBgColor();
}

function extras(cell: Cell): { underlineStyle: number; underlineColor: number } {
  return cellExtras(cell);
}

/** Upstream equalFlags plus underline style and colour. */
function equalFlags(a: Cell, b: Cell): boolean {
  if (
    !(
      a.isInverse() === b.isInverse() &&
      a.isBold() === b.isBold() &&
      a.isUnderline() === b.isUnderline() &&
      a.isOverline() === b.isOverline() &&
      a.isBlink() === b.isBlink() &&
      a.isInvisible() === b.isInvisible() &&
      a.isItalic() === b.isItalic() &&
      a.isDim() === b.isDim() &&
      a.isStrikethrough() === b.isStrikethrough()
    )
  ) {
    return false;
  }
  const ea = extras(a);
  const eb = extras(b);
  return ea.underlineStyle === eb.underlineStyle && ea.underlineColor === eb.underlineColor;
}

function underlineColorParams(color: number): string {
  if (color === -1) {
    // Unreachable: _diffStyle resets with SGR 0 instead, because the engine
    // stores 59 as a value its predicates read as RGB white (KAI-007 F6).
    throw new Error("SGR 59 must never be emitted (KAI-007 F6)");
  }
  const mode = color & 0x3000000;
  if (mode === 0x3000000) {
    return `58:2::${(color >>> 16) & 0xff}:${(color >>> 8) & 0xff}:${color & 0xff}`;
  }
  return `58:5:${color & 0xff}`;
}

class StringSerializeHandler {
  private _allRows: string[] = [];
  private _allRowSeparators: string[] = [];
  private _currentRow = "";
  private _nullCellCount = 0;
  private _cursorStyle: Cell;
  private _cursorStyleRow = 0;
  private _cursorStyleCol = 0;
  private _backgroundCell: Cell;
  private _firstRow = 0;
  private _lastCursorRow = 0;
  private _lastCursorCol = 0;
  private _lastContentCursorRow = 0;
  private _lastContentCursorCol = 0;
  private _rowIndex = 0;
  private _thisRowLastChar: Cell;
  private _thisRowLastSecondChar: Cell;
  private _nextRowFirstChar: Cell;
  private readonly _buffer: ContentBuffer;
  private readonly _rows: number;
  private readonly _pen: Cell | null;

  constructor(buffer: ContentBuffer, rows: number, pen: Cell | null) {
    this._buffer = buffer;
    this._rows = rows;
    this._pen = pen;
    this._cursorStyle = buffer.getNullCell();
    this._backgroundCell = buffer.getNullCell();
    this._thisRowLastChar = buffer.getNullCell();
    this._thisRowLastSecondChar = buffer.getNullCell();
    this._nextRowFirstChar = buffer.getNullCell();
  }

  serialize(startRow: number, endRow: number, cols: number): string {
    const cell1 = this._buffer.getNullCell();
    const cell2 = this._buffer.getNullCell();
    let oldCell = cell1;
    this._allRows = new Array<string>(endRow - startRow);
    this._lastContentCursorRow = startRow;
    this._lastCursorRow = startRow;
    this._firstRow = startRow;
    for (let row = startRow; row <= endRow; row++) {
      const line = this._buffer.getLine(row);
      if (line) {
        const endLineColumn = row === endRow ? cols : line.length;
        for (let col = 0; col < endLineColumn; col++) {
          const c = line.getCell(col, oldCell === cell1 ? cell2 : cell1);
          if (!c) {
            continue;
          }
          this._nextCell(c, row, col);
          oldCell = c;
        }
      }
      this._rowEnd(row, row === endRow);
    }
    return this._serializeString();
  }

  private _rowEnd(row: number, isLastRow: boolean): void {
    if (this._nullCellCount > 0 && !equalBg(this._cursorStyle, this._backgroundCell)) {
      this._currentRow += `\u001b[${this._nullCellCount}X`;
      // Upstream does not count a colour erase as content, so trailing rows of
      // coloured blanks are trimmed when there is no scrollback (KAI-007 F5).
      // ECH leaves the cursor in place, at the start of this run.
      if (this._lastCursorRow === row) {
        this._lastContentCursorRow = row;
        this._lastContentCursorCol = this._lastCursorCol;
      }
    }
    let rowSeparator = "";
    if (!isLastRow) {
      if (row - this._firstRow >= this._rows) {
        this._buffer.getLine(this._cursorStyleRow)?.getCell(this._cursorStyleCol, this._backgroundCell);
      }
      const currentLine = this._buffer.getLine(row) as Line;
      const nextLine = this._buffer.getLine(row + 1) as Line;
      if (!nextLine.isWrapped) {
        rowSeparator = "\r\n";
        this._lastCursorRow = row + 1;
        this._lastCursorCol = 0;
      } else {
        rowSeparator = "";
        const thisRowLastChar = currentLine.getCell(currentLine.length - 1, this._thisRowLastChar) as Cell;
        const thisRowLastSecondChar = currentLine.getCell(currentLine.length - 2, this._thisRowLastSecondChar) as Cell;
        const nextRowFirstChar = nextLine.getCell(0, this._nextRowFirstChar) as Cell;
        const isNextRowFirstCharDoubleWidth = nextRowFirstChar.getWidth() > 1;
        let isValid = false;
        // Upstream's precedence, kept exactly: (getChars() && wide) ? n <= 1 : n <= 0.
        if (nextRowFirstChar.getChars() && isNextRowFirstCharDoubleWidth ? this._nullCellCount <= 1 : this._nullCellCount <= 0) {
          if ((thisRowLastChar.getChars() || thisRowLastChar.getWidth() === 0) && equalBg(thisRowLastChar, nextRowFirstChar)) {
            isValid = true;
          }
          if (
            isNextRowFirstCharDoubleWidth &&
            (thisRowLastSecondChar.getChars() || thisRowLastSecondChar.getWidth() === 0) &&
            equalBg(thisRowLastChar, nextRowFirstChar) &&
            equalBg(thisRowLastSecondChar, nextRowFirstChar)
          ) {
            isValid = true;
          }
        }
        if (!isValid) {
          rowSeparator = "-".repeat(this._nullCellCount + 1);
          rowSeparator += "\u001b[1D\u001b[1X";
          if (this._nullCellCount > 0) {
            // Upstream emits CSI 0 C and CSI 0 D for an all-blank row; a zero
            // parameter means 1, which leaves a stray "-" (KAI-007 finding F4).
            const content = currentLine.length - this._nullCellCount;
            rowSeparator += "\u001b[A";
            if (content > 0) rowSeparator += `\u001b[${content}C`;
            rowSeparator += `\u001b[${this._nullCellCount}X`;
            if (content > 0) rowSeparator += `\u001b[${content}D`;
            rowSeparator += "\u001b[B";
          }
          this._lastContentCursorRow = row + 1;
          this._lastContentCursorCol = 0;
          this._lastCursorRow = row + 1;
          this._lastCursorCol = 0;
        }
      }
    }
    this._allRows[this._rowIndex] = this._currentRow;
    this._allRowSeparators[this._rowIndex++] = rowSeparator;
    this._currentRow = "";
    this._nullCellCount = 0;
  }

  private _diffStyle(cell: Cell, oldCell: Cell): string[] {
    const sgrSeq: string[] = [];
    let old = oldCell;
    let fgChanged = !equalFg(cell, old);
    let bgChanged = !equalBg(cell, old);
    let flagsChanged = !equalFlags(cell, old);
    if (fgChanged || bgChanged || flagsChanged) {
      const e = extras(cell);
      const isDefault = cell.isAttributeDefault() && e.underlineColor === -1;
      if (isDefault) {
        if (!old.isAttributeDefault() || extras(old).underlineColor !== -1) {
          sgrSeq.push("0");
        }
      } else {
        // KAI-007 finding F6: xterm 6.0.0's ExtendedAttrs.underlineColor setter
        // masks the value into 26 bits, so SGR 59 lands as 0x3ffffff, which the
        // engine's predicates read as RGB white. SGR 0 is the only sequence
        // that stores the default raw 0. When the target returns to a default
        // underline colour, reset and re-assert the rest of the style against
        // a default cell instead of emitting 59. (Intentional RGB white stores
        // the same raw value, so the engine itself cannot tell the two apart.)
        if (flagsChanged && e.underlineColor === -1 && extras(old).underlineColor !== -1) {
          sgrSeq.push("0");
          old = this._buffer.getNullCell();
          fgChanged = !equalFg(cell, old);
          bgChanged = !equalBg(cell, old);
          flagsChanged = !equalFlags(cell, old);
        }
        if (fgChanged) {
          const color = cell.getFgColor();
          if (cell.isFgRGB()) sgrSeq.push("38", "2", String((color >>> 16) & 0xff), String((color >>> 8) & 0xff), String(color & 0xff));
          else if (cell.isFgPalette()) {
            if (color >= 16) sgrSeq.push("38", "5", String(color));
            else sgrSeq.push(String(color & 8 ? 90 + (color & 7) : 30 + (color & 7)));
          } else sgrSeq.push("39");
        }
        if (bgChanged) {
          const color = cell.getBgColor();
          if (cell.isBgRGB()) sgrSeq.push("48", "2", String((color >>> 16) & 0xff), String((color >>> 8) & 0xff), String(color & 0xff));
          else if (cell.isBgPalette()) {
            if (color >= 16) sgrSeq.push("48", "5", String(color));
            else sgrSeq.push(String(color & 8 ? 100 + (color & 7) : 40 + (color & 7)));
          } else sgrSeq.push("49");
        }
        if (flagsChanged) {
          const o = extras(old);
          // Flags go in their own list, in upstream order, so the 22 fix-up
          // below never mistakes a colour component for a flag.
          const flags: string[] = [];
          if (cell.isInverse() !== old.isInverse()) flags.push(cell.isInverse() ? "7" : "27");
          if (cell.isBold() !== old.isBold()) flags.push(cell.isBold() ? "1" : "22");
          if (cell.isUnderline() !== old.isUnderline() || (cell.isUnderline() && e.underlineStyle !== o.underlineStyle)) {
            flags.push(cell.isUnderline() ? (e.underlineStyle > 1 ? `4:${e.underlineStyle}` : "4") : "24");
          }
          if (cell.isOverline() !== old.isOverline()) flags.push(cell.isOverline() ? "53" : "55");
          if (cell.isBlink() !== old.isBlink()) flags.push(cell.isBlink() ? "5" : "25");
          if (cell.isInvisible() !== old.isInvisible()) flags.push(cell.isInvisible() ? "8" : "28");
          if (cell.isItalic() !== old.isItalic()) flags.push(cell.isItalic() ? "3" : "23");
          if (cell.isDim() !== old.isDim()) flags.push(cell.isDim() ? "2" : "22");
          if (cell.isStrikethrough() !== old.isStrikethrough()) flags.push(cell.isStrikethrough() ? "9" : "29");
          // SGR 22 clears bold and dim together, so upstream's "1;...;22"
          // (dim to bold) loses bold (KAI-007 finding F3). Re-assert whatever
          // the cell still needs after the last 22; other cases keep upstream bytes.
          const last22 = flags.lastIndexOf("22");
          if (last22 !== -1) {
            if (cell.isBold() && !flags.slice(last22).includes("1")) flags.push("1");
            if (cell.isDim() && !flags.slice(last22).includes("2")) flags.push("2");
          }
          if (e.underlineColor !== o.underlineColor) flags.push(underlineColorParams(e.underlineColor));
          sgrSeq.push(...flags);
        }
      }
    }
    return sgrSeq;
  }

  private _nextCell(cell: Cell, row: number, col: number): void {
    const isPlaceHolderCell = cell.getWidth() === 0;
    if (isPlaceHolderCell) {
      return;
    }
    const isEmptyCell = cell.getChars() === "";
    const sgrSeq = this._diffStyle(cell, this._cursorStyle);
    const styleChanged = isEmptyCell ? !equalBg(this._cursorStyle, cell) : sgrSeq.length > 0;
    if (styleChanged) {
      if (this._nullCellCount > 0) {
        if (!equalBg(this._cursorStyle, this._backgroundCell)) {
          this._currentRow += `\u001b[${this._nullCellCount}X`;
        }
        this._currentRow += `\u001b[${this._nullCellCount}C`;
        this._nullCellCount = 0;
      }
      this._lastContentCursorRow = this._lastCursorRow = row;
      this._lastContentCursorCol = this._lastCursorCol = col;
      this._currentRow += `\u001b[${sgrSeq.join(";")}m`;
      const line = this._buffer.getLine(row);
      if (line !== undefined) {
        line.getCell(col, this._cursorStyle);
        this._cursorStyleRow = row;
        this._cursorStyleCol = col;
      }
    }
    if (isEmptyCell) {
      this._nullCellCount += cell.getWidth();
    } else {
      if (this._nullCellCount > 0) {
        if (equalBg(this._cursorStyle, this._backgroundCell)) {
          this._currentRow += `\u001b[${this._nullCellCount}C`;
        } else {
          this._currentRow += `\u001b[${this._nullCellCount}X`;
          this._currentRow += `\u001b[${this._nullCellCount}C`;
        }
        this._nullCellCount = 0;
      }
      this._currentRow += cell.getChars();
      this._lastContentCursorRow = this._lastCursorRow = row;
      this._lastContentCursorCol = this._lastCursorCol = col + cell.getWidth();
    }
  }

  private _serializeString(): string {
    let rowEnd = this._allRows.length;
    if (this._buffer.length - this._firstRow <= this._rows) {
      rowEnd = this._lastContentCursorRow + 1 - this._firstRow;
      this._lastCursorCol = this._lastContentCursorCol;
      this._lastCursorRow = this._lastContentCursorRow;
    }
    let content = "";
    for (let i = 0; i < rowEnd; i++) {
      content += this._allRows[i];
      if (i + 1 < rowEnd) {
        content += this._allRowSeparators[i];
      }
    }
    const realCursorRow = this._buffer.baseY + this._buffer.cursorY;
    const realCursorCol = this._buffer.cursorX;
    const cursorMoved = realCursorRow !== this._lastCursorRow || realCursorCol !== this._lastCursorCol;
    const moveRight = (offset: number): void => {
      if (offset > 0) content += `\u001b[${offset}C`;
      else if (offset < 0) content += `\u001b[${-offset}D`;
    };
    const moveDown = (offset: number): void => {
      if (offset > 0) content += `\u001b[${offset}B`;
      else if (offset < 0) content += `\u001b[${-offset}A`;
    };
    if (cursorMoved) {
      moveDown(realCursorRow - this._lastCursorRow);
      moveRight(realCursorCol - this._lastCursorCol);
    }
    if (this._pen) {
      const sgrSeq = this._diffStyle(this._pen, this._cursorStyle);
      if (sgrSeq.length > 0) {
        content += `\u001b[${sgrSeq.join(";")}m`;
      }
    }
    return content;
  }
}

/** Equivalent of SerializeAddon._serializeBufferByScrollback with extended attributes. */
export function serializeBuffer(buffer: ContentBuffer, cols: number, rows: number, scrollback: number | undefined, pen: unknown): string {
  const maxRows = buffer.length;
  const correctRows = scrollback === undefined ? maxRows : constrain(scrollback + rows, 0, maxRows);
  const handler = new StringSerializeHandler(buffer, rows, pen as Cell | null);
  return handler.serialize(maxRows - correctRows, maxRows - 1, cols);
}
