// Cell-by-cell terminal state comparator (KAI-007 SC2, SC3; M3-C2, C3).
//
// captureState() reads one xterm Terminal, headless or the real @xterm/xterm,
// through the public buffer API plus the engine probe. compareStates() names
// every difference by path, for example `normal.line[103].cell[7].fg`, so a
// failure points at the exact location. The comparator covers state a user
// can perceive (glyphs, colours, attributes, cursor, cursor style) and state a
// program can observe (modes, margins, saved cursor, tab stops, charsets, pen,
// parser-visible flags).
//
// The probe functions are passed in, because conformance code may not import
// the engine itself; callers take them from `@kairos/terminal-state/testing`.

const FLAG_GETTERS = [
  ["bold", "isBold"],
  ["dim", "isDim"],
  ["italic", "isItalic"],
  ["underline", "isUnderline"],
  ["blink", "isBlink"],
  ["inverse", "isInverse"],
  ["invisible", "isInvisible"],
  ["strikethrough", "isStrikethrough"],
  ["overline", "isOverline"],
];

function captureCell(cell, probe) {
  const out = {
    chars: cell.getChars(),
    width: cell.getWidth(),
    fgMode: cell.getFgColorMode(),
    fg: cell.getFgColor(),
    bgMode: cell.getBgColorMode(),
    bg: cell.getBgColor(),
  };
  for (const [name, getter] of FLAG_GETTERS) {
    out[name] = cell[getter]() !== 0;
  }
  const extras = probe.cellExtras(cell);
  out.underlineStyle = extras.underlineStyle;
  out.underlineColor = extras.underlineColor;
  out.urlId = extras.urlId;
  return out;
}

function captureBuffer(buffer, cols, probe) {
  const lines = [];
  for (let y = 0; y < buffer.length; y++) {
    const line = buffer.getLine(y);
    const cells = [];
    for (let x = 0; x < cols; x++) {
      const cell = line.getCell(x);
      cells.push(cell ? captureCell(cell, probe) : null);
    }
    lines.push({ wrapped: line.isWrapped, cells });
  }
  return { length: buffer.length, baseY: buffer.baseY, cursorX: buffer.cursorX, cursorY: buffer.cursorY, lines };
}

function trackedBuffer(b) {
  return {
    scrollTop: b.scrollTop,
    scrollBottom: b.scrollBottom,
    savedX: b.savedX,
    // DECRC restores max(savedY - ybase, 0); that is what a program can observe.
    savedRow: Math.max(b.savedY - b.ybase, 0),
    savedFg: b.savedAttr.fg,
    savedBg: b.savedAttr.bg,
    savedCharset: b.savedCharset,
    tabs: b.tabs.join(","),
  };
}

/**
 * @param {object} term An xterm Terminal (headless or @xterm/xterm).
 * @param {{ readEngineState: Function, cellExtras: Function }} probe
 */
export function captureState(term, probe) {
  const engine = probe.readEngineState(term);
  const buffer = term.buffer;
  return {
    cols: term.cols,
    rows: term.rows,
    activeBuffer: buffer.active.type,
    modes: { ...term.modes },
    normal: captureBuffer(buffer.normal, term.cols, probe),
    alternate: captureBuffer(buffer.alternate, term.cols, probe),
    tracked: {
      normal: trackedBuffer(engine.normal),
      alt: trackedBuffer(engine.alt),
      mouseEncoding: engine.mouseEncoding,
      mouseProtocol: engine.mouseProtocol,
      cursorHidden: engine.cursorHidden,
      cursorStyle: engine.cursorStyle ?? "unset",
      cursorStyleBlink: engine.cursorStyleBlink ?? "unset",
      cursorBlinkOption: engine.cursorBlinkOption,
      charsets: engine.charsets.join(""),
      glevel: engine.glevel,
      charset: engine.charset,
      penFg: engine.pen.fg,
      penBg: engine.pen.bg,
      penUnderlineStyle: engine.pen.underlineStyle,
      penUnderlineColor: engine.pen.underlineColor,
      synchronizedOutput: engine.synchronizedOutput,
    },
  };
}

function diffFlat(prefix, a, b, out) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (a[key] !== b[key]) {
      out.push({ path: `${prefix}.${key}`, expected: a[key], actual: b[key] });
    }
  }
}

function diffBuffer(name, a, b, opts, out) {
  // Rows are aligned from the bottom, so a snapshot that dropped old scrollback
  // compares the rows it kept. `keepRows` limits the comparison to those rows.
  const compareRows = Math.min(opts.keepRows ?? Infinity, a.length, Math.max(b.length, 0));
  if (opts.keepRows === undefined && a.length !== b.length) {
    out.push({ path: `${name}.length`, expected: a.length, actual: b.length });
  }
  const offsetA = a.length - compareRows;
  const offsetB = b.length - compareRows;
  for (let i = 0; i < compareRows; i++) {
    const la = a.lines[offsetA + i];
    const lb = b.lines[offsetB + i];
    const where = `${name}.line[${offsetA + i}]`;
    if (la.wrapped !== lb.wrapped) {
      out.push({ path: `${where}.wrapped`, expected: la.wrapped, actual: lb.wrapped });
    }
    for (let x = 0; x < la.cells.length; x++) {
      const ca = la.cells[x];
      const cb = lb.cells[x];
      if (ca === null || cb === null) {
        if (ca !== cb) out.push({ path: `${where}.cell[${x}]`, expected: ca, actual: cb });
        continue;
      }
      for (const key of Object.keys(ca)) {
        // OSC 8 hyperlinks are live-only (M3 section 4): the link is not
        // restored, and xterm draws a linked cell's underline dashed, so only
        // the underline flag is compared on a linked cell.
        if (key === "urlId" || (key === "underlineStyle" && ca.urlId !== 0)) continue;
        // After restore the client's pen holds no open link, so text the tail
        // prints inside a still-open link has no link underline (live-only).
        if (key === "underline" && ca.urlId !== 0 && opts.tailAfterRestore) continue;
        if (ca[key] !== cb[key]) {
          out.push({ path: `${where}.cell[${x}].${key}`, expected: ca[key], actual: cb[key] });
        }
      }
    }
  }
}

/**
 * Compares two captured states and returns every mismatch.
 * @param {ReturnType<typeof captureState>} expected
 * @param {ReturnType<typeof captureState>} actual
 * @param {{ keepRows?: number, tailAfterRestore?: boolean }} [opts]
 *   keepRows: normal-buffer rows the snapshot kept (scrollback_rows + rows),
 *   when it dropped old scrollback. tailAfterRestore: the actual terminal was
 *   restored and then fed a tail (continuation compare).
 */
export function compareStates(expected, actual, opts = {}) {
  const out = [];
  for (const key of ["cols", "rows", "activeBuffer"]) {
    if (expected[key] !== actual[key]) out.push({ path: key, expected: expected[key], actual: actual[key] });
  }
  diffFlat("modes", expected.modes, actual.modes, out);
  const active = expected.activeBuffer === "alternate" ? "alternate" : "normal";
  const ea = expected[active];
  const aa = actual[active];
  if (ea.cursorX !== aa.cursorX) out.push({ path: "cursor.x", expected: ea.cursorX, actual: aa.cursorX });
  if (ea.cursorY !== aa.cursorY) out.push({ path: "cursor.y", expected: ea.cursorY, actual: aa.cursorY });
  diffBuffer("normal", expected.normal, actual.normal, { keepRows: opts.keepRows, tailAfterRestore: opts.tailAfterRestore }, out);
  diffBuffer("alternate", expected.alternate, actual.alternate, { tailAfterRestore: opts.tailAfterRestore }, out);
  // Both buffers' margins, tabs, and saved cursors are compared. Leaving the
  // alternate screen resets its margins and tabs but keeps its saved cursor,
  // which a DECRC after re-entry observes.
  diffFlat("tracked.normal", expected.tracked.normal, actual.tracked.normal, out);
  diffFlat("tracked.alt", expected.tracked.alt, actual.tracked.alt, out);
  const { normal: _n, alt: _a, ...rest } = expected.tracked;
  const { normal: _n2, alt: _a2, ...restActual } = actual.tracked;
  diffFlat("tracked", rest, restActual, out);
  return out;
}

/** One line per mismatch, capped, for assertion messages. */
export function formatMismatches(mismatches, limit = 20) {
  const lines = mismatches.slice(0, limit).map((m) => `  ${m.path}: expected ${JSON.stringify(m.expected)}, actual ${JSON.stringify(m.actual)}`);
  if (mismatches.length > limit) lines.push(`  ... and ${mismatches.length - limit} more`);
  return lines.join("\n");
}
