// Shared cases for the headless node tests and the real-xterm WKWebView jobs,
// so both engines run the same checks.
import { captureState, compareStates } from "./comparator.mjs";
import { createHeadlessAdapter, openModel, probe, referenceTerminal, writeAsync } from "./harness.mjs";

const encoder = new TextEncoder();

/** Restores into a fresh headless terminal. */
export async function headlessRestore(meta, payload) {
  const term = referenceTerminal(meta.cols, meta.rows);
  await writeAsync(term, payload);
  return term;
}

export async function headlessReference(cols, rows) {
  return referenceTerminal(cols, rows);
}

// ---- SC2 / M3-C2 mutations ----

export const MUTATION_SOURCE =
  "\x1b[1;31mred bold\x1b[0m plain \x1b[4:3;58:2::200:10:10mcurly\x1b[0m\r\n" +
  "second line abcdefgh\r\n\x1b[44m   \x1b[0m wide 中文 end\x1b[3;9r\x1b[6;12H";

// The cursor sits at row 6, column 12 (1-based) with the default pen; a
// mutation that moves it returns it there with `CSI 6;12H`.
export const MUTATIONS = [
  { name: "one cell", bytes: "\x1b[2;3HZ\x1b[6;12H", expect: ["normal.line[1].cell[2].chars"] },
  { name: "one attribute", bytes: "\x1b[2;3H\x1b[1mc\x1b[0m\x1b[6;12H", expect: ["normal.line[1].cell[2].bold"] },
  { name: "one colour", bytes: "\x1b[1;1H\x1b[1;32mr\x1b[0m\x1b[6;12H", expect: ["normal.line[0].cell[0].fg"] },
  { name: "one underline style", bytes: "\x1b[1;17H\x1b[4:2;58:2::200:10:10mu\x1b[0m\x1b[6;12H", expect: ["normal.line[0].cell[16].underlineStyle"] },
  { name: "one mode", bytes: "\x1b[?2004h", expect: ["modes.bracketedPasteMode"] },
  { name: "one cursor field", bytes: "\x1b[6;13H", expect: ["cursor.x"] },
  { name: "mouse encoding", bytes: "\x1b[?1006h", expect: ["tracked.mouseEncoding"] },
  { name: "scroll region", bytes: "\x1b[3;8r\x1b[6;12H", expect: ["tracked.normal.scrollBottom"] },
  { name: "cursor visibility", bytes: "\x1b[?25l", expect: ["tracked.cursorHidden"] },
  { name: "cursor style", bytes: "\x1b[3 q", expect: ["tracked.cursorStyle", "tracked.cursorStyleBlink"] },
  { name: "tab stop", bytes: "\x1b[6;4H\x1bH\x1b[6;12H", expect: ["tracked.normal.tabs"] },
  { name: "saved cursor", bytes: "\x1b[2;2H\x1b7\x1b[6;12H", expect: ["tracked.normal.savedX", "tracked.normal.savedRow"] },
  { name: "charset", bytes: "\x1b)0", expect: ["tracked.charsets"] },
  { name: "synchronized output", bytes: "\x1b[?2026h", expect: ["modes.synchronizedOutputMode", "tracked.synchronizedOutput"] },
  { name: "pen", bytes: "\x1b[3m", expect: ["tracked.penBg"] },
];

/** Restores MUTATION_SOURCE, applies one mutation, and returns the mismatch paths. */
export async function runMutation(mutation, restore = headlessRestore) {
  const adapter = createHeadlessAdapter({ contentSerializer: "extended" });
  const model = openModel(adapter, 40, 10);
  await model.apply({ kind: "output", seq: 1, bytes: encoder.encode(MUTATION_SOURCE), replay: false });
  const snapshot = await model.snapshot({ maxBytes: 8_388_608, waitMs: 0 });
  if (!snapshot.ok) throw new Error(`snapshot ${snapshot.reason}`);
  const restored = await restore(snapshot.meta, snapshot.payload);
  if (mutation) await writeAsync(restored, mutation.bytes);
  const mismatches = compareStates(captureState(model.engineTerminal, probe), captureState(restored, probe));
  restored.dispose?.();
  model.close();
  return mismatches;
}

// ---- M3-C6, C7, C17, C18, C21: each restored item matters ----
// `before` sets the state; `tail` continues after the cut and makes hidden
// state visible on the grid. Each case must pass with restoration on and fail
// with its item off.

export const TRACKED_CASES = [
  { item: "mouse_encoding", criterion: "M3-C6", before: "\x1b[?1000h\x1b[?1006hmouse", tail: "!" },
  { item: "margins", criterion: "M3-C7", before: "top\x1b[3;6r\x1b[6;1H", tail: "a\nb\nc\nd\n\re" },
  { item: "margins", criterion: "M3-C7 (alternate)", before: "\x1b[?1049h\x1b[2;5r\x1b[5;1H", tail: "a\nb\nc\n\rd" },
  { item: "cursor_visibility", criterion: "M3-C18 ?25", before: "\x1b[?25lhidden", tail: "!" },
  { item: "sync_output", criterion: "M3-C17", before: "\x1b[?2026hframe", tail: " more" },
  { item: "saved_cursor", criterion: "M3-C18 DECSC", before: "\x1b[4;6H\x1b[1;33m\x1b(0\x1b7\x1b[0m\x1b(B\x1b[1;1Hx", tail: "\x1b8qq" },
  { item: "charsets", criterion: "M3-C18 charsets", before: "\x1b)0\x1b*A\x0e", tail: "lqqk\x0f#\x1bn#" },
  { item: "cursor_style", criterion: "M3-C18 DECSCUSR", before: "\x1b[4 q", tail: "!" },
  { item: "cursor_style", criterion: "M3-C18 ?12", before: "\x1b[?12h", tail: "!" },
  { item: "tab_stops", criterion: "M3-C18 tab stops", before: "\x1b[3g\x1b[5G\x1bH\x1b[17G\x1bH\x1b[1G", tail: "\ta\tb\tc" },
  { item: "pending_wrap", criterion: "M3-C21 pending wrap", before: "\x1b[1;79Hab", tail: "c" },
  { item: "modes", criterion: "M3-C21 origin mode", before: "\x1b[5;15r\x1b[?6h\x1b[3;4H", tail: "\x1b[1;1Ho" },
  { item: "modes", criterion: "M3-C3 modes", before: "\x1b[?2004h\x1b[?1h\x1b[4hab\x1b[1G", tail: "X" },
  // The serializer ends with the pen, but step 5 (saved cursor) sets another pen after it.
  { item: "pen", criterion: "M3-C3 pen after saved cursor", before: "\x1b[4;6H\x1b[32m\x1b7\x1b[1;31m", tail: "red" },
  { item: "parser_carry", criterion: "M3-C5 carry", before: "abc\x1b[3", tail: "1mred" },
  { item: "pending_wrap", criterion: "join state (combining mark after cut)", before: "cafe", tail: "́!" },
  { item: "normal_extras", criterion: "M3-C18 normal saved cursor under alt", before: "\x1b[2;5r\x1b[3;3H\x1b[32m\x1b7\x1b[0m\x1b[?1049halt", tail: "\x1b[?1049lX" },
];

/**
 * Runs one tracked case. Returns static and continuation mismatches.
 * restore(meta, payload) -> terminal; makeReference(cols, rows) -> terminal.
 */
export async function runTrackedCase(c, { disabled = false, restore = headlessRestore, makeReference = headlessReference } = {}) {
  const cols = 80;
  const rows = 24;
  const adapter = createHeadlessAdapter({ contentSerializer: "extended", disabledRestore: disabled ? [c.item] : [] });
  const model = openModel(adapter, cols, rows);
  await model.apply({ kind: "output", seq: 1, bytes: encoder.encode(c.before), replay: false });
  const snapshot = await model.snapshot({ maxBytes: 8_388_608, waitMs: 0 });
  if (!snapshot.ok) throw new Error(`snapshot ${snapshot.reason}`);
  const restored = await restore(snapshot.meta, snapshot.payload);
  const staticMismatches = compareStates(captureState(model.engineTerminal, probe), captureState(restored, probe));
  const reference = await makeReference(cols, rows);
  await writeAsync(reference, c.before + c.tail);
  await writeAsync(restored, c.tail);
  const continuation = compareStates(captureState(reference, probe), captureState(restored, probe), { tailAfterRestore: true });
  restored.dispose?.();
  reference.dispose?.();
  model.close();
  return { staticMismatches, continuation, failed: staticMismatches.length + continuation.length > 0 };
}
