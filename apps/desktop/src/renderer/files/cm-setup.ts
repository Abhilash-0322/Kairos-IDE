// KAI-091 Lane 5: the CodeMirror 6 pieces the editor needs that would
// normally come from @codemirror/commands, which is not in pnpm-lock.yaml
// (morning question). A small undo history on @codemirror/state, language
// loading through @codemirror/language-data, and a highlight style whose
// colors are --files-syn-* CSS variables so dark and light themes both read.
import { Annotation, StateField, Transaction, type ChangeSet, type EditorSelection, type Extension, type StateCommand, type TransactionSpec } from "@codemirror/state";
import { HighlightStyle, LanguageDescription, defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { keymap } from "@codemirror/view";
import { textEdits } from "./merge3.js";

// ---- history ----------------------------------------------------------------

type HistEvent = { changes: ChangeSet; selection: EditorSelection; at: number };
type HistState = { done: HistEvent[]; undone: HistEvent[] };

const historyOp = Annotation.define<"undo" | "redo">();
/** Typing within this many ms joins the previous undo step. */
const JOIN_MS = 500;
const MAX_EVENTS = 200;

/**
 * Maps a stack (newest last) through a change that is not in the history, so
 * undo and redo still apply to the document that change produced. Each event
 * starts on the document the next-newer event left; the mapping walks down.
 */
function mapStack(stack: HistEvent[], change: ChangeSet): HistEvent[] {
  let mapping = change;
  const out: HistEvent[] = new Array(stack.length);
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const ev = stack[i]!;
    const changes = ev.changes.map(mapping);
    const next = mapping.map(ev.changes, true);
    out[i] = { changes, selection: ev.selection.map(next), at: ev.at };
    mapping = next;
  }
  return out;
}

export const historyField = StateField.define<HistState>({
  create: () => ({ done: [], undone: [] }),
  update(value, tr: Transaction) {
    if (!tr.docChanged) return value;
    // Session edits (disk reloads, merges, Take disk) are not undo steps:
    // Cmd+Z must never remove an agent's line that arrived from disk.
    if (tr.annotation(Transaction.addToHistory) === false) return { done: mapStack(value.done, tr.changes), undone: mapStack(value.undone, tr.changes) };
    const op = tr.annotation(historyOp);
    const inverse = tr.changes.invert(tr.startState.doc);
    const event: HistEvent = { changes: inverse, selection: tr.startState.selection, at: Date.now() };
    if (op === "undo") return { done: value.done.slice(0, -1), undone: [...value.undone, event] };
    if (op === "redo") return { done: [...value.done, event], undone: value.undone.slice(0, -1) };
    const last = value.done.at(-1);
    const joinable = last !== undefined && event.at - last.at < JOIN_MS && tr.isUserEvent("input.type") && value.undone.length === 0;
    const done = joinable
      ? [...value.done.slice(0, -1), { changes: inverse.compose(last.changes), selection: last.selection, at: event.at }]
      : [...value.done, event].slice(-MAX_EVENTS);
    return { done, undone: [] };
  },
});

function step(which: "undo" | "redo"): StateCommand {
  return ({ state, dispatch }) => {
    const hist = state.field(historyField, false);
    const stack = which === "undo" ? hist?.done : hist?.undone;
    const event = stack?.at(-1);
    if (event === undefined) return false;
    dispatch(state.update({ changes: event.changes, selection: event.selection, annotations: historyOp.of(which), scrollIntoView: true, userEvent: which }));
    return true;
  };
}

export const undo = step("undo");
export const redo = step("redo");

export function historyKeymap(): Extension {
  return keymap.of([
    { key: "Mod-z", run: undo, preventDefault: true },
    { key: "Mod-Shift-z", run: redo, preventDefault: true },
    { key: "Mod-y", run: redo, preventDefault: true },
  ]);
}

// ---- languages ----------------------------------------------------------------

/** The language description for a path (basename match, then extension), or null. */
export function languageFor(path: string): LanguageDescription | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return LanguageDescription.matchFilename(languages, name);
}

// ---- highlight colors ---------------------------------------------------------

// defaultHighlightStyle's light-theme colors, each mapped to a token variable
// (files.css defines dark and light values). Reusing its specs keeps the tag
// set without a direct @lezer/highlight dependency.
const COLOR_VARS: Record<string, string> = {
  "#404740": "var(--files-syn-meta)",
  "#708": "var(--files-syn-keyword)",
  "#219": "var(--files-syn-atom)",
  "#164": "var(--files-syn-number)",
  "#a11": "var(--files-syn-string)",
  "#e40": "var(--files-syn-regexp)",
  "#00f": "var(--files-syn-definition)",
  "#30a": "var(--files-syn-local)",
  "#085": "var(--files-syn-type)",
  "#167": "var(--files-syn-class)",
  "#256": "var(--files-syn-property)",
  "#00c": "var(--files-syn-variable)",
  "#940": "var(--files-syn-comment)",
  "#f00": "var(--fq-danger)",
};

export const fqHighlightStyle = HighlightStyle.define(
  defaultHighlightStyle.specs.map((spec) => (typeof spec.color === "string" && COLOR_VARS[spec.color] ? { ...spec, color: COLOR_VARS[spec.color] } : spec)),
);

export function fqHighlighting(): Extension {
  return syntaxHighlighting(fqHighlightStyle);
}

/**
 * The transaction for a session edit (reload, merge, Take disk): minimal line
 * edits so the cursor stays, kept out of the undo history.
 */
export function sessionEdit(current: string, text: string, ...annotations: Annotation<unknown>[]): TransactionSpec {
  return { changes: textEdits(current, text), annotations: [Transaction.addToHistory.of(false), ...annotations] };
}
