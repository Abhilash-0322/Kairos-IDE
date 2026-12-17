// KAI-091 Lane 5 (M17): the file panels' markup through renderToStaticMarkup
// (no effects run), the tested core language list from M17 resolving and
// loading through @codemirror/language-data, and the undo history.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EditorState } from "@codemirror/state";
import { EditorPanel, FileTreePanel } from "../dist/renderer/files/index.js";
import { CloseDialog, EditorBanner, EditorBody, EditorHeader, EditorNotice } from "../dist/renderer/files/EditorPanel.js";
import { FileTreeView } from "../dist/renderer/files/FileTreePanel.js";
import { historyField, languageFor, redo, undo } from "../dist/renderer/files/cm-setup.js";
import { changeMarks, visibleRows } from "../dist/renderer/files/tree-model.js";
import { changedLines } from "../dist/renderer/files/change-gutter.js";
import { FakeBridge } from "./fake-bridge.mjs";

const ROOT = { kind: "workspace", agent_id: "a1" };
const noIntents = { openAgent() {}, openDocument() {}, openFiles() {}, setMode() {} };
const read = (over = {}) => ({ path: "src/a.ts", tier: "full", encoding: "utf-8", eol: "lf", text: "x", bytes: 1200, disk_revision: "sha256:1", truncated: false, long_lines: false, offset: 0, length: 1200, ...over });
const snap = (over = {}) => ({ phase: "ready", error: null, read: read(), mode: "edit", readOnlyReason: null, highlight: true, canCompare: true, comparing: false, dirty: false, saving: false, banner: null, notice: null, generation: 1, ...over });
const noop = () => {};
const sessionStub = { restoreDraft: noop, discardDraft: noop, toggleCompare: noop, keepMine: noop, takeDisk: noop, saveCopy: noop, saveAs: noop, path: "src/a.ts", loadWindow: noop };

test("panels render their loading state before any effect runs", () => {
  const bridge = new FakeBridge();
  const tree = renderToStaticMarkup(createElement(FileTreePanel, { bridge, root: ROOT, intents: noIntents }));
  assert.match(tree, /role="tree"/);
  assert.match(tree, /Loading…/);
  assert.match(tree, /Worktree/);
  const editor = renderToStaticMarkup(createElement(EditorPanel, { bridge, root: ROOT, path: "src/a.ts" }));
  assert.match(editor, /Loading a\.ts…/);
  assert.equal(bridge.calls.length, 0, "rendering alone sends no request");
});

test("the tree view renders folders first with ARIA tree semantics and the truncated notice", () => {
  const dirs = new Map([
    ["", { entries: [{ name: "b.ts", path: "b.ts", kind: "file", size: 1, mtime_ms: 0 }, { name: "src", path: "src", kind: "dir", size: null, mtime_ms: 0 }], truncated: true, loading: false, error: null }],
    ["src", { entries: [{ name: "a.ts", path: "src/a.ts", kind: "file", size: 1, mtime_ms: 0 }], truncated: false, loading: false, error: null }],
  ]);
  const rows = visibleRows(dirs, new Set(["src"]), "");
  const html = renderToStaticMarkup(createElement(FileTreeView, { title: "Worktree", rows, selected: "src/a.ts", filter: "", onFilter: noop, onRefresh: noop, onRowClick: noop, onKeyDown: noop }));
  assert.ok(html.indexOf(">src<") < html.indexOf(">b.ts<"), "the folder comes first");
  assert.match(html, /role="treeitem" aria-level="1" aria-selected="false" aria-expanded="true"/);
  assert.match(html, /aria-level="2" aria-selected="true"/);
  assert.match(html, /Showing the first 2 entries; the folder has more\./);
  assert.match(html, /aria-label="Refresh"/);
  assert.match(html, /placeholder="Filter loaded files"/);
  assert.doesNotMatch(html, /<style/);
});

test("KAI-221: changeMarks marks each changed file by status and every folder above it, moved-from folders too", () => {
  const marks = changeMarks([
    { path: "src/app/main.ts", old_path: null, status: "modified" },
    { path: "src/new.ts", old_path: null, status: "added" },
    { path: "docs/b.md", old_path: "notes/deep/a.md", status: "renamed" },
    { path: "gone/x.txt", old_path: null, status: "deleted" },
    { path: "top.ts", old_path: null, status: "modified" },
  ]);
  assert.deepEqual(Object.fromEntries(marks), {
    "src/app/main.ts": "modified", "src/app": "folder", src: "folder",
    "src/new.ts": "added",
    "docs/b.md": "renamed", docs: "folder", "notes/deep": "folder", notes: "folder",
    "gone/x.txt": "deleted", gone: "folder",
    "top.ts": "modified",
  });
});

test("KAI-221: a marked tree puts a status dot left of each changed row's chevron; an unmarked tree has no slot", () => {
  const dirs = new Map([
    ["", { entries: [{ name: "src", path: "src", kind: "dir", size: null, mtime_ms: 0 }, { name: "b.ts", path: "b.ts", kind: "file", size: 1, mtime_ms: 0 }], truncated: false, loading: false, error: null }],
    ["src", { entries: [{ name: "a.ts", path: "src/a.ts", kind: "file", size: 1, mtime_ms: 0 }, { name: "n.ts", path: "src/n.ts", kind: "file", size: 1, mtime_ms: 0 }], truncated: false, loading: false, error: null }],
  ]);
  const rows = visibleRows(dirs, new Set(["src"]), "");
  const marks = changeMarks([{ path: "src/a.ts", old_path: null, status: "modified" }, { path: "src/n.ts", old_path: null, status: "added" }]);
  const render = (extra) => renderToStaticMarkup(createElement(FileTreeView, { title: "Worktree", rows, selected: null, filter: "", onFilter: noop, onRefresh: noop, onRowClick: noop, onKeyDown: noop, ...extra }));
  const html = render({ marks });
  const row = (path) => html.match(new RegExp(`data-path="${path}"[^>]*>(.*?)</div>`))[1];
  assert.match(row("src"), /^<span class="files-tree-mark"><span class="files-change-dot change-folder" role="img" aria-label="Contains changes"[^>]*><\/span><\/span><span class="files-tree-twisty">/, "the folder's dot sits left of its chevron");
  assert.match(row("src/a.ts"), /^<span class="files-tree-mark"><span class="files-change-dot change-modified" role="img" aria-label="Modified"/);
  assert.match(row("src/n.ts"), /change-added" role="img" aria-label="Added"/);
  assert.match(row("b.ts"), /^<span class="files-tree-mark"><\/span><span class="files-tree-twisty">/, "an unchanged row keeps the empty slot, so names align");
  assert.doesNotMatch(render({}), /files-tree-mark/, "a tree without marks (not a worktree) has no slot");
});

test("KAI-221: changedLines marks changed and added lines, and the line below a removal", () => {
  assert.deepEqual(changedLines("a\nb\nc\n", "a\nb\nc\n"), [], "unchanged");
  assert.deepEqual(changedLines("a\nb\nc\n", "a\nB\nc\n"), [{ line: 2, kind: "changed" }]);
  assert.deepEqual(changedLines("a\nb\n", "a\nnew\nb\nend\n"), [{ line: 2, kind: "changed" }, { line: 4, kind: "changed" }]);
  assert.deepEqual(changedLines("a\nb\nc\nd\n", "a\nd\n"), [{ line: 2, kind: "deleted" }], "lines b and c removed above d");
  assert.deepEqual(changedLines("a\nold1\nb\nold2\nc\n", "a\nb\nc\n"), [{ line: 2, kind: "deleted" }, { line: 3, kind: "deleted" }], "two removals around a kept line");
  assert.deepEqual(changedLines("a\nb\nc\n", "a\nb\n"), [{ line: 3, kind: "deleted" }], "a removal at the end marks the last line");
  assert.deepEqual(changedLines("", "x\ny"), [{ line: 1, kind: "changed" }, { line: 2, kind: "changed" }], "an empty base (a new file) marks every line");
  assert.deepEqual(changedLines("a\r\nb\r\n", "a\nb\n"), [], "line endings alone mark nothing, as the view shows them alike");
});

test("the header shows the dirty marker, tier, read-only reason, and Save only when editable", () => {
  const dirty = renderToStaticMarkup(createElement(EditorHeader, { path: "src/a.ts", snapshot: snap({ dirty: true }), onSave: noop }));
  assert.match(dirty, /aria-label="unsaved changes"/);
  assert.match(dirty, />Save</);
  assert.match(dirty, />Full</);
  const ro = renderToStaticMarkup(createElement(EditorHeader, { path: "a.ts", snapshot: snap({ mode: "readonly", readOnlyReason: "Repository files are read-only here" }), onSave: noop }));
  assert.match(ro, /Read-only/);
  assert.doesNotMatch(ro, />Save</);
  const long = renderToStaticMarkup(createElement(EditorHeader, { path: "a.ts", snapshot: snap({ read: read({ long_lines: true }), highlight: false }), onSave: noop }));
  assert.match(long, /No highlighting/);
});

test("conflict banners offer Compare, Keep mine, Take disk, Save copy; plain tier hides Compare", () => {
  const blocking = renderToStaticMarkup(createElement(EditorBanner, { path: "a.ts", session: sessionStub, snapshot: snap({ banner: { kind: "conflict", reason: "save", theirs: "t", theirsRevision: "r", blocking: true } }) }));
  for (const label of ["Compare", "Keep mine", "Take disk", "Save copy"]) assert.match(blocking, new RegExp(`>${label}<`));
  assert.match(blocking, /Save is blocked until you choose/);
  // KAI-174: a dropped file saves at its own path only.
  const dropped = (banner) => renderToStaticMarkup(createElement(EditorBanner, { path: "/d/a.ts", inPlace: true, session: sessionStub, snapshot: snap({ banner }) }));
  assert.doesNotMatch(dropped({ kind: "conflict", reason: "save", theirs: "t", theirsRevision: "r", blocking: true }), /Save copy/);
  assert.doesNotMatch(dropped({ kind: "refused", message: "locked" }), /Save copy/);
  assert.match(dropped({ kind: "deleted" }), />Save it again</);
  assert.doesNotMatch(dropped({ kind: "deleted" }), /<input/);
  const disk = renderToStaticMarkup(createElement(EditorBanner, { path: "a.ts", session: sessionStub, snapshot: snap({ canCompare: false, banner: { kind: "conflict", reason: "disk", theirs: "t", theirsRevision: "r", blocking: false } }) }));
  assert.match(disk, /Changed on disk/);
  assert.doesNotMatch(disk, />Compare</);
  assert.match(disk, />Keep mine</);
});

test("draft and deleted banners, and the merged notice", () => {
  const draft = renderToStaticMarkup(createElement(EditorBanner, { path: "a.ts", session: sessionStub, snapshot: snap({ banner: { kind: "draft", savedAt: 0, stale: true } }) }));
  assert.match(draft, /Unsaved draft from/);
  assert.match(draft, /older version/);
  assert.match(draft, />Restore</);
  assert.match(draft, />Discard</);
  const deleted = renderToStaticMarkup(createElement(EditorBanner, { path: "a.ts", session: sessionStub, snapshot: snap({ banner: { kind: "deleted" } }) }));
  assert.match(deleted, /deleted on disk/);
  assert.match(deleted, />Save as</);
  assert.match(deleted, /value="a\.ts"/);
  const merged = renderToStaticMarkup(createElement(EditorNotice, { onDismiss: noop, snapshot: snap({ notice: { text: "Merged disk changes and saved", tone: "success" } }) }));
  assert.match(merged, /Merged disk changes and saved/);
});

test("tiers: binary shows a notice; viewer shows the byte window with paging", () => {
  const binary = renderToStaticMarkup(createElement(EditorBody, { session: sessionStub, onSave: noop, snapshot: snap({ mode: "binary", read: read({ tier: "binary", text: null }) }) }));
  assert.match(binary, /Binary file \(1\.2 KB\)/);
  const viewer = renderToStaticMarkup(createElement(EditorBody, { session: sessionStub, onSave: noop, snapshot: snap({ mode: "viewer", read: read({ tier: "viewer", bytes: 40_000_000, offset: 0, length: 196_608 }) }) }));
  assert.match(viewer, /Bytes 0 to 196,608 of 40,000,000/);
  assert.match(viewer, /<button type="button" class="files-button" disabled="">Previous<\/button>/);
  assert.match(viewer, />Next</);
});

test("the close dialog is in-app with Save, Don't Save, and Cancel", () => {
  const html = renderToStaticMarkup(createElement(CloseDialog, { name: "a.ts", saving: false, onSave: noop, onDiscard: noop, onCancel: noop }));
  assert.match(html, /role="alertdialog"/);
  assert.match(html, /Save changes to a\.ts\?/);
  for (const label of ["Save", "Don&#x27;t Save", "Cancel"]) assert.match(html, new RegExp(`>${label}<`));
});

test("M17's tested core languages resolve and load through language-data", async () => {
  const core = { "README.md": "Markdown", "a.json": "JSON", "a.yaml": "YAML", "Cargo.toml": "TOML", "a.ts": "TypeScript", "a.tsx": "TSX", "a.js": "JavaScript", "a.html": "HTML", "a.css": "CSS", "a.py": "Python", "a.rs": "Rust", "a.swift": "Swift", "a.sh": "Shell" };
  for (const [file, name] of Object.entries(core)) {
    const desc = languageFor(`dir/${file}`);
    assert.ok(desc !== null, `${file} has a language`);
    assert.equal(desc.name, name, file);
    const support = await desc.load();
    assert.ok(support.language, `${name} loads`);
  }
  assert.equal(languageFor("notes.unknownext"), null);
});

test("undo and redo restore the document and selection; typing joins one step", () => {
  let state = EditorState.create({ doc: "abc", extensions: [historyField] });
  const run = (cmd) => cmd({ state, dispatch: (tr) => { state = tr.state; } });
  state = state.update({ changes: { from: 3, insert: "d" }, userEvent: "input.type" }).state;
  state = state.update({ changes: { from: 4, insert: "e" }, userEvent: "input.type" }).state;
  state = state.update({ changes: { from: 0, to: 1 }, userEvent: "delete" }).state;
  assert.equal(state.doc.toString(), "bcde");
  assert.equal(run(undo), true);
  assert.equal(state.doc.toString(), "abcde");
  assert.equal(run(undo), true);
  assert.equal(state.doc.toString(), "abc", "the two typed characters undo as one step");
  assert.equal(run(undo), false);
  assert.equal(run(redo), true);
  assert.equal(state.doc.toString(), "abcde");
  assert.equal(run(redo), true);
  assert.equal(state.doc.toString(), "bcde");
  assert.equal(run(redo), false);
  run(undo);
  state = state.update({ changes: { from: 0, insert: "X" } }).state;
  assert.equal(run(redo), false, "a new edit clears redo");
});

test("review 3: session edits stay out of undo history; Cmd+Z never removes a line that arrived from disk", async () => {
  const { sessionEdit } = await import("../dist/renderer/files/cm-setup.js");
  let state = EditorState.create({ doc: "one\ntwo\n", extensions: [historyField] });
  const run = (cmd) => cmd({ state, dispatch: (tr) => { state = tr.state; } });
  state = state.update({ changes: { from: 3, insert: " mine" }, userEvent: "input.type" }).state;
  // The agent's line arrives from disk (silent reload / merge): not an undo step.
  state = state.update(sessionEdit(state.doc.toString(), "one mine\nAGENT\ntwo\n")).state;
  assert.equal(state.doc.toString(), "one mine\nAGENT\ntwo\n");
  assert.equal(run(undo), true);
  assert.equal(state.doc.toString(), "one\nAGENT\ntwo\n", "undo removes only the user's edit, mapped through the reload");
  assert.equal(run(undo), false, "the reload itself is not undoable");
  assert.equal(run(redo), true);
  assert.equal(state.doc.toString(), "one mine\nAGENT\ntwo\n");
  // A session edit between undo and redo maps the redo step too.
  run(undo);
  state = state.update(sessionEdit(state.doc.toString(), "TOP\none\nAGENT\ntwo\n")).state;
  assert.equal(run(redo), true);
  assert.equal(state.doc.toString(), "TOP\none mine\nAGENT\ntwo\n");
});

test("review 5: a refused save shows its reason with Copy text and Save copy", () => {
  const html = renderToStaticMarkup(createElement(EditorBanner, { path: "a.ts", session: { ...sessionStub, text: () => "" }, snapshot: snap({ mode: "readonly", banner: { kind: "refused", message: "the repository root is read-only" } }) }));
  assert.match(html, /role="alert"/);
  assert.match(html, /could not save this file \(the repository root is read-only\)/);
  assert.match(html, />Copy text</);
  assert.match(html, />Save copy</);
});

test("KAI-181: Markdown and HTML editors keep a Source | Preview switch; the preview renders the unsaved buffer", async () => {
  await import("../dist/renderer/viewers/file-kinds.js");
  const { previewViewFor, EditorPreview } = await import("../dist/renderer/files/EditorPanel.js");
  assert.equal(previewViewFor("notes/a.md")?.view.id, "rendered");
  assert.equal(previewViewFor("page.html")?.view.id, "rendered");
  assert.equal(previewViewFor("src/a.ts"), null);
  assert.equal(previewViewFor("paper.tex"), null);
  const { editorViewsFor } = await import("../dist/renderer/files/EditorPanel.js");
  const header = renderToStaticMarkup(createElement(EditorHeader, { path: "a.html", snapshot: snap(), onSave: noop, views: editorViewsFor("a.html"), viewMode: "preview", onViewMode: noop }));
  assert.match(header, /aria-label="Editor view"/);
  assert.match(header, /aria-pressed="false"[^>]*>Source</);
  assert.match(header, /aria-pressed="true"[^>]*>Preview</);
  assert.doesNotMatch(renderToStaticMarkup(createElement(EditorHeader, { path: "a.ts", snapshot: snap(), onSave: noop })), /Editor view/);
  const md = previewViewFor("a.md");
  const html = renderToStaticMarkup(createElement(EditorPreview, { bridge: new FakeBridge(), root: ROOT, path: "a.md", read: read({ path: "a.md", text: "# On disk", truncated: true }), text: "# Unsaved *edit*", view: md.view, visible: true, onOpenDocument: noop }));
  assert.match(html, /<h1[^>]*>Unsaved <em>edit<\/em><\/h1>/);
  assert.doesNotMatch(html, /On disk/);
});

test("KAI-181: a Markdown panel offers Reading | Live Preview | Source, opens in Reading, and waits for a missing file", async () => {
  await import("../dist/renderer/viewers/file-kinds.js");
  const { editorViewsFor, isRenderedView } = await import("../dist/renderer/files/EditorPanel.js");
  assert.deepEqual(editorViewsFor("plan.md").map((v) => v.id), ["reading", "live", "source"]);
  assert.deepEqual(editorViewsFor("page.htm").map((v) => v.id), ["source", "preview"]);
  assert.deepEqual(editorViewsFor("a.ts"), []);
  assert.equal(isRenderedView("reading"), true);
  assert.equal(isRenderedView("live"), false);
  const header = renderToStaticMarkup(createElement(EditorHeader, { path: "plan.md", snapshot: snap(), onSave: noop, views: editorViewsFor("plan.md"), viewMode: "live", onViewMode: noop }));
  assert.match(header, />Reading</);
  assert.match(header, /aria-pressed="true"[^>]*>Live Preview</);
  assert.match(header, />Source</);
  // The panel's first render, before any effect: Reading view, with the switch.
  const panel = renderToStaticMarkup(createElement(EditorPanel, { bridge: new FakeBridge(), root: ROOT, path: "plan.md" }));
  assert.match(panel, /aria-pressed="true"[^>]*>Reading</);
  const missing = renderToStaticMarkup(createElement(EditorBody, { session: sessionStub, onSave: noop, snapshot: snap({ phase: "error", error: "plan.md does not exist.", missing: true, read: null }) }));
  assert.match(missing, /does not exist yet/);
  assert.match(missing, /opens here as soon as it is written/);
});
