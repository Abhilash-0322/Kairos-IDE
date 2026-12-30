// KAI-091 lane 9 (outline 3.7, M14 Review mode): one changed file, base against work, on
// Mobile counterpart: mobile/ReviewScreen.tsx DiffScreen (parity.ts row "review", KAI-186).
// @codemirror/merge. Read-only both sides; side by side by default with a unified toggle;
// unchanged stretches collapse. Binary and too-large files show a notice instead of texts.
// A file that only gains lines shows the worktree alone, added lines marked (KAI-122 lane A).
// KAI-221: "Edit" (it replaced "Open file") and a double-click inside the diff open the worktree
// file editable with its changed lines marked (WorkbenchIntents.editFile, else openDocument).
import { MergeView, unifiedMergeView } from "@codemirror/merge";
import { Compartment, EditorState, RangeSetBuilder, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, GutterMarker, gutter, highlightSpecialChars, lineNumbers, WidgetType } from "@codemirror/view";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { joinDisplayParts } from "@kairos/domain/format-status";
import type { KairosBridge } from "../bridge.js";
import { fqHighlighting, languageFor } from "../files/cm-setup.js";
import type { WorkbenchIntents } from "../workbench/intents.js";
import { addedLines, collapsedRuns, describeError, diffKind, diffNotice, invisibleChangeNotice, type ErrorLike } from "./changes-model.js";
import { readDiff, type DiffFile } from "./diff-api.js";
import { EditIcon, RefreshIcon, SplitIcon, UnifiedIcon } from "./icons.js";

export type DiffLayout = "split" | "unified";
export type DiffState =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "ready"; file: DiffFile; refreshing: boolean };

/** Collapse unchanged runs of 4+ lines, keeping 3 lines of context, like a review tool. */
const COLLAPSE = { margin: 3, minSize: 4 } as const;
/** Above this many characters the views skip syntax highlighting, so a big file stays responsive. */
export const HIGHLIGHT_MAX_CHARS = 200_000;
export const LAYOUT_KEY = "kairos.review.diffLayout";

function readOnly(): Extension {
  return [EditorState.readOnly.of(true), EditorView.editable.of(false)];
}

function common(language: Compartment): Extension {
  return [lineNumbers(), highlightSpecialChars(), readOnly(), fqHighlighting(), language.of([]), EditorState.tabSize.of(4)];
}

/** Loads the path's language once and installs it in every view. */
function installLanguage(path: string, chars: number, views: { view: EditorView; language: Compartment }[], alive: () => boolean): void {
  if (chars > HIGHLIGHT_MAX_CHARS) return;
  const description = languageFor(path);
  if (description === null) return;
  void description.load().then((support) => {
    if (!alive()) return;
    for (const { view, language } of views) view.dispatch({ effects: language.reconfigure(support) });
  }).catch(() => { /* Plain text stays. */ });
}

/** The CodeMirror host. Recreated when the texts or the layout change. */
function MergeHost({ path, base, work, layout }: { path: string; base: string; work: string; layout: DiffLayout }) {
  const parent = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = parent.current;
    if (el === null) return;
    // A per-effect flag object: a late language load after cleanup never touches a destroyed view.
    const life = { alive: true };
    const chars = base.length + work.length;
    if (layout === "split") {
      const a = new Compartment();
      const b = new Compartment();
      const view = new MergeView({
        parent: el,
        a: { doc: base, extensions: common(a) },
        b: { doc: work, extensions: common(b) },
        highlightChanges: true,
        gutter: true,
        collapseUnchanged: COLLAPSE,
      });
      installLanguage(path, chars, [{ view: view.a, language: a }, { view: view.b, language: b }], () => life.alive);
      return () => { life.alive = false; view.destroy(); };
    }
    const language = new Compartment();
    const view = new EditorView({
      parent: el,
      state: EditorState.create({
        doc: work,
        extensions: [common(language), unifiedMergeView({ original: base, mergeControls: false, highlightChanges: true, gutter: true, syntaxHighlightDeletions: chars <= HIGHLIGHT_MAX_CHARS, collapseUnchanged: COLLAPSE })],
      }),
    });
    installLanguage(path, chars, [{ view, language }], () => life.alive);
    return () => { life.alive = false; view.destroy(); };
  }, [path, base, work, layout]);
  return <div className={`review-merge review-merge-${layout}`} ref={parent} />;
}

// KAI-122 lane A: an additions-only file is the worktree text in a plain read-only editor with
// the added lines marked. Not a merge view: its character diff can start an insertion mid-line
// (7 of 91 real additions-only files in agent worktrees), which drags the neighboring base line
// into the chunk and draws it as a deleted line. These marks come from whole-line matching.
const addedLineDeco = Decoration.line({ class: "review-added-line" });
class AddedMark extends GutterMarker {
  override elementClass = "review-added-mark";
}
const addedMark = new AddedMark();
const expandRun = StateEffect.define<number>();

class FoldedLines extends WidgetType {
  readonly lines: number;
  constructor(lines: number) { super(); this.lines = lines; }
  override eq(other: FoldedLines) { return other.lines === this.lines; }
  toDOM(view: EditorView) {
    const el = document.createElement("div");
    el.className = "cm-collapsedLines";
    el.textContent = `${this.lines} unchanged lines`;
    el.addEventListener("click", () => view.dispatch({ effects: expandRun.of(view.posAtDOM(el)) }));
    return el;
  }
  override ignoreEvent(event: Event) { return event instanceof MouseEvent; }
  override get estimatedHeight() { return 27; }
}

function addedMarks(work: string, added: readonly number[]): Extension {
  const doc = EditorState.create({ doc: work }).doc;
  const lines = new RangeSetBuilder<Decoration>();
  const marks = new RangeSetBuilder<GutterMarker>();
  for (const i of added) {
    if (i + 1 > doc.lines) break;
    const from = doc.line(i + 1).from;
    lines.add(from, from, addedLineDeco);
    marks.add(from, from, addedMark);
  }
  const lineSet = lines.finish();
  const markSet = marks.finish();
  const folded = StateField.define<DecorationSet>({
    create(state) {
      const b = new RangeSetBuilder<Decoration>();
      for (const run of collapsedRuns(state.doc.lines, added, COLLAPSE.margin, COLLAPSE.minSize)) {
        b.add(state.doc.line(run.from).from, state.doc.line(run.to).to, Decoration.replace({ widget: new FoldedLines(run.to - run.from + 1), block: true }));
      }
      return b.finish();
    },
    update(deco, tr) {
      for (const effect of tr.effects) if (effect.is(expandRun)) deco = deco.update({ filter: (from) => from !== effect.value });
      return deco.map(tr.changes);
    },
    provide: (field) => EditorView.decorations.from(field),
  });
  return [EditorView.decorations.of(lineSet), gutter({ class: "review-added-gutter", markers: () => markSet }), folded];
}

function AddedHost({ path, work, added }: { path: string; work: string; added: readonly number[] }) {
  const parent = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = parent.current;
    if (el === null) return;
    const life = { alive: true };
    const language = new Compartment();
    const view = new EditorView({ parent: el, state: EditorState.create({ doc: work, extensions: [common(language), addedMarks(work, added)] }) });
    installLanguage(path, work.length, [{ view, language }], () => life.alive);
    return () => { life.alive = false; view.destroy(); };
  }, [path, work, added]);
  return <div className="review-merge review-merge-added" ref={parent} />;
}

const lineCount = (n: number): string => `${n} ${n === 1 ? "line" : "lines"}`;

export type DiffViewProps = {
  path: string;
  oldPath: string | null;
  state: DiffState;
  layout: DiffLayout;
  onLayout: (layout: DiffLayout) => void;
  onRefresh: () => void;
  /** KAI-221: opens the worktree file editable; null when there is none (deleted, or a removed worktree). A double-click in the diff calls it too. */
  onEdit: (() => void) | null;
};

/** Header, notices, and the merge host. The host mounts CodeMirror in an effect, so static markup stays plain. */
export function DiffView(props: DiffViewProps) {
  const { state } = props;
  const file = state.phase === "ready" ? state.file : null;
  const kind = file === null ? null : diffKind(file, props.oldPath);
  const notice = file === null ? null : diffNotice(file);
  const invisible = file === null || notice !== null ? null : invisibleChangeNotice(file);
  // Only additions: the worktree alone, added lines marked; a base pane would add nothing.
  // Memoized per answer so a re-render (refreshing) does not rebuild the editor.
  const added = useMemo(() => (file === null || notice !== null ? null : addedLines(file)), [file, notice]);
  const addOnly = added !== null;
  const layout = props.layout;
  const retired = file?.retired === true; // KAI-328
  const side = retired ? "Changed" : "Worktree";
  const layoutHelp = addOnly ? "Only additions: the worktree file shows alone with the added lines marked" : null;
  const addedNote = added === null ? null : file?.base_text == null || file.base_text === "" ? `New file · ${lineCount(added.length)}` : joinDisplayParts([side, `${lineCount(added.length)} added, no base line changed`]);
  return (
    <div className="review-diff" aria-busy={state.phase === "loading" || (state.phase === "ready" && state.refreshing)}
      onDoubleClick={(event) => {
        // The toolbar's buttons keep their own meaning; anywhere else in the diff opens the file editable.
        if (props.onEdit === null || (event.target instanceof Element && event.target.closest("button, .review-toolbar") !== null)) return;
        event.preventDefault();
        props.onEdit();
      }}>
      <div className="review-toolbar">
        <div className="review-heading">
          {kind !== null ? <span className={`review-kind kind-${kind}`}>{kind}</span> : null}
          <span className="review-title mono" title={props.path}>
            {props.oldPath !== null ? <><span className="review-dir">{props.oldPath}</span> → </> : null}
            {props.path}
          </span>
        </div>
        <div className="review-actions" role="group" aria-label="Diff layout">
          <button type="button" className={`review-icon-button${!addOnly && layout === "split" ? " on" : ""}`} aria-pressed={!addOnly && layout === "split"} disabled={addOnly} title={layoutHelp ?? "Side by side"} aria-label="Side by side" onClick={() => props.onLayout("split")}>
            <SplitIcon />
          </button>
          <button type="button" className={`review-icon-button${!addOnly && layout === "unified" ? " on" : ""}`} aria-pressed={!addOnly && layout === "unified"} disabled={addOnly} title={layoutHelp ?? "Unified"} aria-label="Unified" onClick={() => props.onLayout("unified")}>
            <UnifiedIcon />
          </button>
          <button type="button" className="review-icon-button" title="Refresh diff" aria-label="Refresh diff" onClick={props.onRefresh}>
            <RefreshIcon />
          </button>
          <button type="button" className="review-button" disabled={props.onEdit === null} title={retired ? "The agent's worktree was removed, so there is no file to edit" : props.onEdit === null ? "The file was deleted in the worktree" : "Edit the worktree file, changed lines marked (or double-click the diff)"} onClick={() => props.onEdit?.()}>
            <EditIcon /> Edit
          </button>
        </div>
      </div>
      {addedNote !== null ? <div className="review-added-note">{addedNote}</div> : null}
      {file !== null && layout === "split" && notice === null && !addOnly ? (
        <div className="review-sides" aria-hidden="true">
          <span>Base{file.base_text === null ? " (none)" : ""}</span>
          <span>{side}{file.work_text === null ? " (deleted)" : ""}</span>
        </div>
      ) : null}
      {state.phase === "loading" ? <div className="review-empty">Loading diff…</div> : null}
      {state.phase === "error" ? <div className="review-notice review-notice-danger" role="alert">{state.message}</div> : null}
      {notice !== null ? <div className="review-notice review-notice-warning" role="status">{notice}</div> : null}
      {invisible !== null ? <div className="review-notice" role="status">{invisible}</div> : null}
      {file !== null && notice === null && kind === "unchanged" ? <div className="review-empty">No differences against the base commit.</div> : null}
      {file !== null && added !== null ? <AddedHost path={props.path} work={file.work_text ?? ""} added={added} /> : null}
      {file !== null && notice === null && added === null ? <MergeHost path={props.path} base={file.base_text ?? ""} work={file.work_text ?? ""} layout={layout} /> : null}
    </div>
  );
}

function storedLayout(): DiffLayout {
  try {
    return globalThis.localStorage?.getItem(LAYOUT_KEY) === "unified" ? "unified" : "split";
  } catch {
    return "split";
  }
}

export type DiffPanelProps = {
  bridge: KairosBridge;
  agentId: string;
  path: string;
  oldPath: string | null;
  intents: WorkbenchIntents;
  visible?: boolean;
};

export function DiffPanel(props: DiffPanelProps) {
  const { bridge, agentId, path, oldPath, intents } = props;
  const [state, setState] = useState<DiffState>({ phase: "loading" });
  const [layout, setLayoutState] = useState<DiffLayout>(storedLayout);
  const generation = useRef(0);

  const load = useCallback(() => {
    const mine = ++generation.current;
    setState((s) => (s.phase === "ready" ? { ...s, refreshing: true } : { phase: "loading" }));
    readDiff(bridge, agentId, path, oldPath).then(
      (file) => { if (mine === generation.current) setState({ phase: "ready", file, refreshing: false }); },
      (error: ErrorLike) => { if (mine === generation.current) setState({ phase: "error", message: describeError(error) }); },
    );
  }, [bridge, agentId, path, oldPath]);

  const shown = props.visible ?? true;
  const wasShown = useRef<boolean | null>(null);
  useEffect(() => {
    if (shown && wasShown.current !== true) load();
    wasShown.current = shown;
  }, [shown, load]);
  // Unmount drops answers still in flight; a remount (React StrictMode) loads again.
  useEffect(() => () => { generation.current += 1; wasShown.current = null; }, []);

  const setLayout = (next: DiffLayout) => {
    setLayoutState(next);
    try { globalThis.localStorage?.setItem(LAYOUT_KEY, next); } catch { /* A per-window preference only. */ }
  };
  const deleted = state.phase === "ready" && state.file.work_text === null && !state.file.binary && !state.file.too_large;
  const onEdit = deleted || (state.phase === "ready" && state.file.retired === true) ? null : () => {
    if (intents.editFile !== undefined) intents.editFile(agentId, path);
    else intents.openDocument({ kind: "workspace", agent_id: agentId }, path);
  };
  return <DiffView path={path} oldPath={oldPath} state={state} layout={layout} onLayout={setLayout} onRefresh={load} onEdit={onEdit} />;
}
