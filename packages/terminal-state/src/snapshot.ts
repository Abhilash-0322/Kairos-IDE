// Snapshot payload construction in the M3 section 5.1 restore order. Every
// segment is a VT byte stream; written to a fresh terminal of the same size,
// the whole payload reproduces the model's state, including the parser
// position (segment 11).
import { attrWords, cellExtras, type BufferProbe, type EngineState } from "./engine-probe.js";
import { isDefaultAttr, sgrFor } from "./sgr.js";

/** Restoration steps a test can switch off to prove each one matters (M3-C18). */
export const RESTORE_ITEMS = [
  "modes",
  "mouse_encoding",
  "margins",
  "cursor_visibility",
  "sync_output",
  "saved_cursor",
  "charsets",
  "cursor_style",
  "tab_stops",
  "pending_wrap",
  "parser_carry",
  "pen",
  "normal_extras",
] as const;
export type RestoreItem = (typeof RESTORE_ITEMS)[number];

/** The public surface of a serializer and terminal this builder needs. */
export type SerializeFn = (options: { scrollback: number; excludeModes: boolean; excludeAltBuffer: boolean }) => string;

export type PublicBuffer = {
  readonly length: number;
  getLine(y: number): { readonly isWrapped: boolean; getCell(x: number): unknown } | undefined;
};

export type PublicModes = {
  applicationCursorKeysMode: boolean;
  applicationKeypadMode: boolean;
  bracketedPasteMode: boolean;
  insertMode: boolean;
  mouseTrackingMode: "none" | "x10" | "vt200" | "drag" | "any";
  originMode: boolean;
  reverseWraparoundMode: boolean;
  sendFocusMode: boolean;
  wraparoundMode: boolean;
};

export type BuildInput = {
  cols: number;
  rows: number;
  scrollback: number;
  serialize: SerializeFn;
  state: EngineState;
  modes: PublicModes;
  activeBuffer: PublicBuffer;
  normalBuffer: PublicBuffer;
  altBuffer: PublicBuffer;
  /** True once the application sent ?12h or ?12l. */
  blinkTouched: boolean;
  disabled: ReadonlySet<RestoreItem>;
};

const CSI = "\x1b[";
const ALT_MARK = "\x1b[?1049h\x1b[H";

function defaultTabs(cols: number): number[] {
  const tabs: number[] = [];
  for (let i = 0; i < cols; i += 8) {
    tabs.push(i);
  }
  return tabs;
}

function sameTabs(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function margins(buffer: BufferProbe, rows: number): string {
  if (buffer.scrollTop === 0 && buffer.scrollBottom === rows - 1) {
    return "";
  }
  return `${CSI}${buffer.scrollTop + 1};${buffer.scrollBottom + 1}r`;
}

function tabStops(buffer: BufferProbe, cols: number): string {
  if (sameTabs(buffer.tabs, defaultTabs(cols))) {
    return "";
  }
  return `${CSI}3g${buffer.tabs.map((column) => `${CSI}${column + 1}G\x1bH`).join("")}`;
}

/** Designates `designator` into G0 and shifts to G0. */
function useCharset(designator: string): string {
  return `\x1b(${designator}\x0f`;
}

/** Saved cursor of a buffer, ending with DECSC. The viewport row is clamped like DECRC clamps. */
function savedCursor(buffer: BufferProbe, cols: number): string {
  const row = Math.max(buffer.savedY - buffer.ybase, 0);
  const column = Math.min(buffer.savedX, cols - 1);
  return `${CSI}${row + 1};${column + 1}H${sgrFor({ ...buffer.savedAttr, underlineStyle: 1, underlineColor: -1 })}${useCharset(buffer.savedCharset)}\x1b7`;
}

function savedCursorIsDefault(buffer: BufferProbe): boolean {
  return buffer.savedX === 0 && buffer.savedY - buffer.ybase <= 0 && isDefaultAttr(buffer.savedAttr) && buffer.savedCharset === "B";
}

function modeSequences(modes: PublicModes): { early: string; late: string } {
  let early = "";
  if (modes.applicationCursorKeysMode) early += `${CSI}?1h`;
  if (modes.applicationKeypadMode) early += `${CSI}?66h`;
  if (modes.bracketedPasteMode) early += `${CSI}?2004h`;
  if (modes.reverseWraparoundMode) early += `${CSI}?45h`;
  if (modes.sendFocusMode) early += `${CSI}?1004h`;
  if (!modes.wraparoundMode) early += `${CSI}?7l`;
  const mouse = { none: "", x10: "?9h", vt200: "?1000h", drag: "?1002h", any: "?1003h" }[modes.mouseTrackingMode];
  if (mouse) early += `${CSI}${mouse}`;
  // ?6h homes the cursor, so it goes before the final CUP. Insert mode would
  // shift the pending-wrap reprint, so it goes after it.
  if (modes.originMode) early += `${CSI}?6h`;
  const late = modes.insertMode ? `${CSI}4h` : "";
  return { early, late };
}

function cursorStyle(state: EngineState, blinkTouched: boolean): string {
  let out = "";
  if (blinkTouched) {
    out += `${CSI}?12${state.cursorBlinkOption ? "h" : "l"}`;
  }
  if (state.cursorStyle !== undefined) {
    const base = { block: 1, underline: 3, bar: 5 }[state.cursorStyle];
    out += `${CSI}${state.cursorStyleBlink ? base : base + 1} q`;
  }
  return out;
}

type CellLike = { getChars(): string; getWidth(): number };

/** The cell the parser printed last: just left of the cursor, or the last cell in pending wrap. */
function lastPrinted(input: BuildInput): { column: number; rowParam: number; chars: string; penMatches: boolean } | null {
  const { state, cols } = input;
  const buffer = state.activeBuffer === "alternate" ? state.alt : state.normal;
  const line = input.activeBuffer.getLine(buffer.ybase + buffer.y);
  if (!line || buffer.x === 0) {
    return null;
  }
  let column = Math.min(buffer.x, cols) - 1;
  let cell = line.getCell(column) as CellLike | undefined;
  if (cell && cell.getWidth() === 0 && column > 0) {
    column -= 1;
    cell = line.getCell(column) as CellLike | undefined;
  }
  if (!cell || cell.getChars() === "" || column + cell.getWidth() !== Math.min(buffer.x, cols)) {
    return null;
  }
  const words = attrWords(cell, "cell");
  const pen = state.pen;
  // A hyperlinked cell draws an underline the live pen cannot carry after
  // restore (hyperlinks are live-only), so it is never reprinted.
  const linked = cellExtras(cell).urlId !== 0;
  const penMatches =
    !linked && words.fg === pen.fg && words.bg === pen.bg && words.underlineStyle === pen.underlineStyle && words.underlineColor === pen.underlineColor;
  const origin = state.originMode && !input.disabled.has("modes");
  return { column, rowParam: buffer.y - (origin ? buffer.scrollTop : 0) + 1, chars: cell.getChars(), penMatches };
}

/** Reprints the last cell of the cursor row so the cursor lands in the pending-wrap column. */
function pendingWrap(input: BuildInput, rowParam: number, resetCharset: boolean): string {
  const { state, cols } = input;
  const buffer = state.activeBuffer === "alternate" ? state.alt : state.normal;
  const line = input.activeBuffer.getLine(buffer.ybase + buffer.y);
  if (!line) {
    return "";
  }
  let column = cols - 1;
  let cell = line.getCell(column) as { getChars(): string; getWidth(): number } | undefined;
  if (cell && cell.getWidth() === 0 && column > 0) {
    column -= 1;
    cell = line.getCell(column) as typeof cell;
  }
  if (!cell) {
    return "";
  }
  const chars = cell.getChars() || " ";
  return `${CSI}${rowParam};${column + 1}H${sgrFor(attrWords(cell, "cell"))}${resetCharset ? useCharset("B") : ""}${chars}`;
}

/**
 * Serialized content always starts on a fresh line 0, so a first line whose
 * wrap flag is set (its predecessor scrolled away) would lose the flag, which
 * changes reflow on a later resize. Wrap onto line 1, scroll the blank line 0
 * away with SU (which discards it, never into scrollback), and erase the
 * filler: line 0 is then wrapped and blank, ready for the content.
 */
function wrappedFirstLine(buffer: PublicBuffer, firstLine: number, cols: number): string {
  if (!buffer.getLine(firstLine)?.isWrapped) {
    return "";
  }
  return `${"-".repeat(cols + 1)}${CSI}S${CSI}H${CSI}X`;
}

/** Builds the payload text. The caller appends the parser carry bytes. */
export function buildPayload(input: BuildInput): { text: string; approximations: string[] } {
  const { state, cols, rows, disabled } = input;
  const on = (item: RestoreItem): boolean => !disabled.has(item);
  const approximations: string[] = [];
  const altActive = state.activeBuffer === "alternate";
  const active = altActive ? state.alt : state.normal;
  let out = "";

  // 1. Normal buffer content.
  const firstNormal = Math.max(0, input.normalBuffer.length - (input.scrollback + rows));
  if (on("normal_extras")) out += wrappedFirstLine(input.normalBuffer, firstNormal, cols);
  out += input.serialize({ scrollback: input.scrollback, excludeModes: true, excludeAltBuffer: true });

  if (altActive) {
    // 2. Normal extras: margins, tab stops, and the saved cursor that ?1049l restores.
    if (on("normal_extras")) {
      if (on("margins")) out += margins(state.normal, rows);
      if (on("tab_stops")) out += tabStops(state.normal, cols);
      if (on("saved_cursor")) out += savedCursor(state.normal, cols);
      out += `${CSI}0m${useCharset("B")}`;
    }
    // 3. Alternate buffer. ?1047h switches without overwriting the saved cursor set above.
    const full = input.serialize({ scrollback: input.scrollback, excludeModes: true, excludeAltBuffer: false });
    const at = full.indexOf(ALT_MARK);
    const altContent = at === -1 ? "" : full.slice(at + ALT_MARK.length);
    out += on("normal_extras") ? `${CSI}?1047h${CSI}H${wrappedFirstLine(input.altBuffer, 0, cols)}${altContent}` : `${ALT_MARK}${altContent}`;
  }

  // 3b. xterm keeps the alternate buffer's saved cursor across leaving and
  // re-entering it, so a DECRC after re-entry observes it. Restore it with a
  // round trip through the alternate screen; leaving it again clears only content.
  if (!altActive && on("saved_cursor") && on("normal_extras") && !savedCursorIsDefault(state.alt)) {
    out += `${CSI}?1047h${savedCursor(state.alt, cols)}${CSI}?1047l`;
  }

  // 4. Active margins. DECSTBM homes the cursor.
  if (on("margins")) out += margins(active, rows);

  // 5. Saved cursor of the active buffer.
  if (on("saved_cursor") && !savedCursorIsDefault(active)) {
    out += savedCursor(active, cols);
    if (active.savedX >= cols) approximations.push("saved_cursor_pending_wrap");
  }

  // 6. Modes from the public API.
  const modes = on("modes") ? modeSequences(input.modes) : { early: "", late: "" };
  out += modes.early;

  // 7. Tracked modes without cursor side effects (tab stops move the cursor; step 8 fixes it).
  if (on("cursor_visibility") && state.cursorHidden) out += `${CSI}?25l`;
  if (on("mouse_encoding")) {
    if (state.mouseEncoding === "SGR") out += `${CSI}?1006h`;
    if (state.mouseEncoding === "SGR_PIXELS") out += `${CSI}?1016h`;
  }
  if (on("cursor_style")) out += cursorStyle(state, input.blinkTouched);
  if (on("tab_stops")) out += tabStops(active, cols);

  // 8 and 9. Final cursor (with pending wrap), insert mode, pen, charsets.
  const origin = state.originMode && on("modes");
  const rowParam = active.y - (origin ? active.scrollTop : 0) + 1;
  const pending = active.x >= cols && on("pending_wrap");
  const finalCursor = (resetCharset: boolean): string =>
    pending ? pendingWrap(input, rowParam, resetCharset) : `${CSI}${rowParam};${Math.min(active.x, cols - 1) + 1}H`;
  // The parser remembers the last printed character until any other action
  // (xterm's precedingJoinState). A combining mark, ZWJ, or REP in the tail
  // depends on it, so the payload must end by reprinting that character with
  // the live pen. Every CSI after the reprint would clear it again.
  const last = state.joinState !== 0 && on("pending_wrap") ? lastPrinted(input) : null;
  const joinRestore = last !== null && !input.modes.insertMode && last.penMatches;
  if (state.joinState !== 0 && !joinRestore) approximations.push("preceding_character");

  out += finalCursor(true);
  out += modes.late;
  if (on("pen")) out += sgrFor(state.pen);
  if (on("charsets")) {
    const [g0, g1, g2, g3] = state.charsets;
    out += `\x1b(${g0}\x1b)${g1}\x1b*${g2}\x1b+${g3}`;
    out += ["\x0f", "\x0e", "\x1bn", "\x1bo"][state.glevel] ?? "";
    if (state.charset !== state.charsets[state.glevel]) {
      // DECRC can leave a charset in effect that no G-set holds. When the saved
      // cursor still carries it, ending with DECRC reproduces it exactly.
      if (on("saved_cursor") && active.savedCharset === state.charset) {
        out += `\x1b8${finalCursor(false)}${on("pen") ? sgrFor(state.pen) : ""}`;
      } else {
        approximations.push("charset_after_decrc");
      }
    }
  }

  if (state.penLinked) approximations.push("hyperlink_open");

  // 10. Synchronized output, after all paint.
  if (on("sync_output") && state.synchronizedOutput) out += `${CSI}?2026h`;

  // 11 (before the carry). Reprint the last printed character, leaving the cursor where it was.
  if (joinRestore && last) out += `${CSI}${last.rowParam};${last.column + 1}H${last.chars}`;

  return { text: out, approximations };
}
