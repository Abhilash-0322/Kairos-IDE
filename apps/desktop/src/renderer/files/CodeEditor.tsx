// KAI-091 Lane 5: the CodeMirror 6 view behind EditorPanel. It is the
// session's BufferHost: the session reads the document and writes merged or
// reloaded text as minimal line edits (the cursor and scroll stay). Tier
// rules arrive through the snapshot: highlighting only on the full tier
// without long lines; read-only outside edit mode; the unified merge view
// (Compare) only during a conflict.
// KAI-181: `live` turns the same view into Obsidian-style Live Preview for Markdown
// (live-preview.ts): no line numbers, wrapped lines, syntax hidden away from the cursor.
// KAI-221: `changeBase` (an agent worktree file's base text) adds change dots beside the line
// numbers (change-gutter.ts); Live Preview, which has no line numbers, leaves them out.
import { unifiedMergeView } from "@codemirror/merge";
import { bracketMatching, indentOnInput } from "@codemirror/language";
import { Annotation, Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers } from "@codemirror/view";
import { useEffect, useRef } from "react";
import type { EditorSession, EditorSnapshot } from "./editor-session.js";
import { fqHighlighting, historyField, historyKeymap, languageFor, sessionEdit } from "./cm-setup.js";
import { livePreview, livePreviewLanguage, type LivePreviewConfig } from "./live-preview.js";
import { changeGutter } from "./change-gutter.js";

const fromSession = Annotation.define<boolean>();

export type CodeEditorProps = {
  session: EditorSession;
  snapshot: EditorSnapshot;
  onSave: () => void;
  live?: LivePreviewConfig | null;
  /** KAI-221: the text to mark changed lines against ("" marks every line); null shows no marks. */
  changeBase?: string | null;
};

/** The view settings a snapshot implies, as primitives the effects can depend on. */
function viewSettings(snap: EditorSnapshot): { readOnly: boolean; compareOriginal: string | null; highlight: boolean } {
  const banner = snap.banner;
  return {
    // Read-only while the draft offer shows: typing must not mix into an unanswered offer.
    readOnly: snap.mode !== "edit" || snap.phase !== "ready" || banner?.kind === "draft",
    compareOriginal: snap.comparing && banner?.kind === "conflict" ? banner.theirs : null,
    highlight: snap.highlight,
  };
}

function readOnlyExt(readOnly: boolean): Extension {
  return EditorState.readOnly.of(readOnly);
}

function compareExt(original: string | null, highlight: boolean): Extension {
  return original === null ? [] : unifiedMergeView({ original, gutter: true, mergeControls: true, syntaxHighlightDeletions: highlight });
}

function chromeExt(live: boolean): Extension {
  return live ? [] : [lineNumbers(), highlightActiveLineGutter(), highlightActiveLine()];
}

export function CodeEditor({ session, snapshot, onSave, live = null, changeBase = null }: CodeEditorProps) {
  const parent = useRef<HTMLDivElement | null>(null);
  const view = useRef<EditorView | null>(null);
  const compartments = useRef({ language: new Compartment(), readOnly: new Compartment(), compare: new Compartment(), chrome: new Compartment(), live: new Compartment(), changes: new Compartment() });
  const saveRef = useRef(onSave);
  useEffect(() => {
    saveRef.current = onSave;
  });
  const { readOnly, compareOriginal, highlight } = viewSettings(snapshot);
  // Live Preview needs the parse tree, so it runs only where highlighting does (the full tier).
  const liveOn = live !== null && highlight;
  const liveRef = useRef(live);
  useEffect(() => {
    liveRef.current = live;
  });
  const liveKey = liveOn ? live.documentPath : null;

  // Create the view once per session and make it the session's buffer.
  useEffect(() => {
    const el = parent.current;
    if (el === null) return;
    const c = compartments.current;
    const initial = viewSettings(session.snapshot());
    const v = new EditorView({
      parent: el,
      state: EditorState.create({
        doc: session.text(),
        extensions: [
          c.chrome.of(chromeExt(false)),
          c.changes.of([]),
          highlightSpecialChars(),
          drawSelection(),
          bracketMatching(),
          indentOnInput(),
          historyField,
          historyKeymap(),
          keymap.of([{ key: "Mod-s", run: () => { saveRef.current(); return true; }, preventDefault: true }]),
          EditorState.tabSize.of(4),
          c.language.of([]),
          c.readOnly.of(readOnlyExt(initial.readOnly)),
          c.compare.of(compareExt(initial.compareOriginal, initial.highlight)),
          c.live.of([]),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged || update.transactions.some((tr) => tr.annotation(fromSession))) return;
            const doc = update.state.doc;
            session.edited(doc.length !== session.baseText.length || doc.toString() !== session.baseText);
          }),
          EditorView.domEventHandlers({ blur: () => { session.flushDraft(); } }),
        ],
      }),
    });
    view.current = v;
    session.attach({
      get: () => v.state.doc.toString(),
      set: (text) => {
        const current = v.state.doc.toString();
        if (current === text) return;
        v.dispatch(sessionEdit(current, text, fromSession.of(true)));
      },
    });
    return () => {
      session.attach(null);
      v.destroy();
      view.current = null;
    };
  }, [session]);

  // Highlighting: lazy-load the language for this path on the full tier; Live Preview brings its own (GFM) Markdown.
  useEffect(() => {
    const v = view.current;
    if (v === null) return;
    const c = compartments.current;
    if (liveKey !== null) {
      const config = liveRef.current!;
      v.dispatch({ effects: [
        c.language.reconfigure([livePreviewLanguage(), fqHighlighting()]),
        c.chrome.reconfigure(chromeExt(true)),
        c.live.reconfigure(livePreview({ documentPath: config.documentPath, onOpenDocument: (p) => liveRef.current?.onOpenDocument(p) })),
      ] });
      return;
    }
    v.dispatch({ effects: [c.chrome.reconfigure(chromeExt(false)), c.live.reconfigure([])] });
    if (!highlight) {
      v.dispatch({ effects: c.language.reconfigure([]) });
      return;
    }
    const run = { live: true };
    const desc = languageFor(session.path);
    v.dispatch({ effects: c.language.reconfigure(fqHighlighting()) });
    if (desc !== null) {
      desc.load().then((support) => {
        if (run.live && view.current === v) v.dispatch({ effects: c.language.reconfigure([support, fqHighlighting()]) });
      }, () => {
        // An unloadable language stays plain; the editor still works.
      });
    }
    return () => { run.live = false; };
  }, [session, highlight, liveKey]);

  useEffect(() => {
    view.current?.dispatch({ effects: compartments.current.readOnly.reconfigure(readOnlyExt(readOnly)) });
  }, [readOnly]);

  // Change marks sit beside the line numbers, so Live Preview (no numbers) and Compare (its own marks) drop them.
  const marksBase = liveOn || compareOriginal !== null ? null : changeBase;
  useEffect(() => {
    view.current?.dispatch({ effects: compartments.current.changes.reconfigure(marksBase === null ? [] : changeGutter(marksBase)) });
  }, [session, marksBase]);

  useEffect(() => {
    view.current?.dispatch({ effects: compartments.current.compare.reconfigure(compareExt(compareOriginal, highlight)) });
  }, [compareOriginal, highlight]);

  return <div className="files-editor-cm" ref={parent} data-mode={snapshot.mode} data-view={liveOn ? "live" : "source"} />;
}
