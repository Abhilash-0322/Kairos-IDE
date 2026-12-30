// KAI-091 lane 9 (outline 3.7): Review mode's Changes and Diff panels. The pure model, the
// file.diff wrappers over the fake bridge, the views through renderToStaticMarkup (no effects
// run, so CodeMirror never mounts), and the workbench registration: panel kinds, params
// validation, the Review template, and the controller's openChanges/openDiff.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { addedLines, additionsOnly, collapsedRuns, describeError, diffKind, diffNotice, groupChanges, invisibleChangeNotice, rangeLabel, splitPath, stateSummary, totals } from "../dist/renderer/review/changes-model.js";
import { ChangesPanel, ChangesView, DiffPanel, DiffView, listChanges, readDiff } from "../dist/renderer/review/index.js";
import { WorkbenchController, editParams, reviewEditStorageKey } from "../dist/renderer/workbench/controller.js";
import { takeEditorViewRequest } from "../dist/renderer/files/view-requests.js";
import { CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE, modeTemplate, placementFor } from "../dist/renderer/workbench/modes.js";
import { defaultTitle, panelId, parseParams } from "../dist/renderer/workbench/panels.js";
import { layoutStorageKey, restoreLayout } from "../dist/renderer/workbench/layout.js";
import { FakeBridge } from "./fake-bridge.mjs";
import { FakeSurface, FakeTimers, MemoryStore, settle } from "./workbench-fakes.mjs";

const B = "1a2b3c4d5e6f7a8b9c0d1a2b3c4d5e6f7a8b9c0d";
const H = "5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e";
const entry = (path, status, over = {}) => ({ path, old_path: null, status, additions: 1, deletions: 0, binary: false, ...over });
const FILES = [
  entry("src/z.ts", "modified", { additions: 4, deletions: 2 }),
  entry("gone.txt", "deleted", { additions: 0, deletions: 3 }),
  entry("src/new.ts", "renamed", { old_path: "src/old.ts", additions: 1, deletions: 1 }),
  entry("logo.png", "added", { additions: 0, binary: true }),
  entry("README.md", "modified", { additions: 2, deletions: 1 }),
  entry("notes.md", "added", { additions: 5 }),
];
const LIST = { base_oid: B, head_oid: H, files: FILES, truncated: false };
const noop = () => {};

test("the model groups by status in review order and totals the counts", () => {
  const groups = groupChanges(FILES);
  assert.deepEqual(groups.map((g) => [g.label, g.files.map((f) => f.path)]), [
    ["Modified", ["src/z.ts", "README.md"]],
    ["Added", ["logo.png", "notes.md"]],
    ["Renamed", ["src/new.ts"]],
    ["Deleted", ["gone.txt"]],
  ]);
  assert.deepEqual(totals(FILES), { files: 6, additions: 12, deletions: 7, binary: 1 });
  assert.deepEqual(groupChanges([]), []);
  assert.deepEqual(splitPath("src/app/main.ts"), { dir: "src/app/", name: "main.ts" });
  assert.deepEqual(splitPath("main.ts"), { dir: "", name: "main.ts" });
  assert.equal(rangeLabel({ base_oid: B, head_oid: H }), "1a2b3c4 → 5d6e7f8 + working tree");
  assert.equal(rangeLabel({ base_oid: B, head_oid: null }), "1a2b3c4 → working tree");
});

test("errors read as one actionable sentence per daemon code and reason", () => {
  assert.match(describeError({ code: "E_NOT_FOUND", details: { reason: "no_base" } }), /no base commit/);
  assert.match(describeError({ code: "E_NOT_FOUND", details: { reason: "base_missing" } }), /no longer in the repository/);
  assert.match(describeError({ code: "E_NOT_FOUND", details: { reason: "no_workspace" } }), /no workspace yet/);
  assert.match(describeError({ code: "E_WORKSPACE_UNAVAILABLE" }), /not available/);
  assert.match(describeError({ code: "E_GIT_FAILED", details: { error_class: "timeout" } }), /took too long/);
  assert.match(describeError({ code: "E_GIT_FAILED", message: "git diff exited 128" }), /exited 128/);
  assert.match(describeError({ code: "E_IPC_DENIED" }), /does not allow file\.diff/);
  assert.equal(describeError({ message: "boom" }), "boom");
});

test("a diff's notice and kind come from its texts and flags", () => {
  assert.match(diffNotice({ binary: true, too_large: false, base_text: null, work_text: null }), /Binary file/);
  assert.match(diffNotice({ binary: false, too_large: true, base_text: null, work_text: null }), /too large/);
  assert.equal(diffNotice({ binary: false, too_large: false, base_text: "a", work_text: "b" }), null);
  assert.equal(diffKind({ base_text: null, work_text: "x" }, null), "added");
  assert.equal(diffKind({ base_text: "x", work_text: null }, null), "deleted");
  assert.equal(diffKind({ base_text: "x", work_text: "y" }, "old.ts"), "renamed");
  assert.equal(diffKind({ base_text: "x", work_text: "y" }, null), "modified");
  assert.equal(diffKind({ base_text: "x", work_text: "x" }, null), "unchanged");
});

test("the file.diff wrappers send a workspace root, and old_path only for a rename", async () => {
  const bridge = new FakeBridge();
  bridge.handlers.set("file.diff", async (body) => (body.path === undefined ? LIST : { path: body.path, base_text: "a", work_text: "b", binary: false, too_large: false }));
  assert.deepEqual(await listChanges(bridge, "a1"), LIST);
  await readDiff(bridge, "a1", "src/new.ts", "src/old.ts");
  await readDiff(bridge, "a1", "README.md");
  await readDiff(bridge, "a1", "same.md", "same.md");
  assert.deepEqual(bridge.calls.map((c) => c.body), [
    { root: { kind: "workspace", agent_id: "a1" } },
    { root: { kind: "workspace", agent_id: "a1" }, path: "src/new.ts", old_path: "src/old.ts" },
    { root: { kind: "workspace", agent_id: "a1" }, path: "README.md" },
    { root: { kind: "workspace", agent_id: "a1" }, path: "same.md" },
  ]);
});

test("ChangesView renders groups, status letters, +/- counts, the range, and the selected row", () => {
  const html = renderToStaticMarkup(createElement(ChangesView, { title: "Changes · Fix login", state: { phase: "ready", list: LIST, refreshing: false, refreshError: null }, selected: "README.md", editing: false, onEditFiles: noop, onOpen: noop, onRefresh: noop }));
  assert.match(html, /role="region" aria-label="Changes · Fix login"/, "the owner names the list for assistive tech");
  assert.doesNotMatch(html, /review-title/, "KAI-221: no title text; the header is the Edit files toggle");
  assert.match(html, /<button type="button" class="review-button review-edit-files" aria-pressed="false"[^>]*>.*Edit files<\/button>/);
  assert.match(html, /1a2b3c4 → 5d6e7f8 \+ working tree/);
  assert.match(html, /6 files changed/);
  assert.match(html, /<span class="review-add">\+12<\/span><span class="review-del">−7<\/span>/);
  const groups = [...html.matchAll(/aria-label="(\w+) files"/g)].map((m) => m[1]);
  assert.deepEqual(groups, ["Modified", "Added", "Renamed", "Deleted"]);
  assert.match(html, /aria-label="Modified">M</);
  assert.match(html, /aria-label="Deleted">D</);
  assert.match(html, /from src\/old\.ts/);
  assert.match(html, /<span class="review-tag">bin<\/span>/, "binary files show a tag, not counts");
  assert.match(html, /class="review-row status-modified selected" aria-current="true" title="README.md"/);
  assert.match(html, /aria-label="Refresh changes"/);
  assert.doesNotMatch(html, /review-notice/);
});

test("KAI-328: committed and merged files are listed muted; an uncommitted one, or one without a state, is not", () => {
  const files = [entry("live.ts", "modified", { state: "uncommitted" }), entry("done.ts", "modified", { state: "committed" }), entry("landed.ts", "added", { state: "merged" }), entry("older.ts", "added")];
  const html = renderToStaticMarkup(createElement(ChangesView, { title: "Changes", state: { phase: "ready", list: { ...LIST, files }, refreshing: false, refreshError: null }, selected: null, editing: false, onEditFiles: noop, onOpen: noop, onRefresh: noop }));
  const rows = Object.fromEntries([...html.matchAll(/class="(review-row[^"]*)" title="([^" ]+)([^"]*)"/g)].map((m) => [m[2], [m[1].includes(" committed"), m[3]]]));
  assert.deepEqual(rows, { "live.ts": [false, " (not committed)"], "done.ts": [true, " (committed)"], "landed.ts": [true, " (merged)"], "older.ts": [false, ""] });
  assert.match(html, /4 files changed<span class="review-states"> \(1 not committed, 1 committed, 1 merged\)<\/span>/);
  assert.equal(stateSummary([entry("a", "added")]), null);
  const css = readFileSync(new URL("../src/renderer/review/review.css", import.meta.url), "utf8");
  assert.match(css, /\.review-row\.committed \.review-name \{ color: var\(--fq-text-muted\); \}/);
});

test("KAI-328: a removed worktree's changes are read-only", () => {
  const list = { ...LIST, retired: true };
  const html = renderToStaticMarkup(createElement(ChangesView, { title: "Changes", state: { phase: "ready", list, refreshing: false, refreshError: null }, selected: null, editing: false, onEditFiles: null, onOpen: noop, onRefresh: noop }));
  assert.match(html, /worktree was removed\. These are the changes it left, read-only/);
  assert.match(html, /6 files changed/);
  assert.equal(rangeLabel(list), "1a2b3c4 → 5d6e7f8");
  const diff = renderToStaticMarkup(createElement(DiffView, { path: "a.ts", oldPath: null, layout: "split", onLayout: noop, onRefresh: noop, onEdit: null, state: { phase: "ready", refreshing: false, file: { path: "a.ts", base_text: "a\n", work_text: "b\n", binary: false, too_large: false, retired: true } } }));
  assert.match(diff, /disabled="" title="The agent&#x27;s worktree was removed/);
  assert.match(diff, /<span>Base<\/span><span>Changed<\/span>/);
});

test("ChangesView shows loading, errors, empty, truncated, and uncounted notices", () => {
  const render = (state) => renderToStaticMarkup(createElement(ChangesView, { title: "Changes", state, selected: null, editing: false, onEditFiles: null, onOpen: noop, onRefresh: noop }));
  assert.match(render({ phase: "loading" }), /Loading changes…/);
  assert.match(render({ phase: "loading" }), /aria-busy="true"/);
  assert.match(render({ phase: "error", message: "No base." }), /role="alert">No base\./);
  assert.match(render({ phase: "ready", list: { ...LIST, files: [] }, refreshing: false, refreshError: null }), /No changes against the base commit/);
  const truncated = render({ phase: "ready", list: { ...LIST, truncated: true, counts_truncated: true }, refreshing: false, refreshError: null });
  assert.match(truncated, /Showing the first 6 changed files/);
  assert.match(truncated, /too many bytes to count/);
  assert.match(render({ phase: "ready", list: LIST, refreshing: true, refreshError: "Git took too long." }), /Refresh failed: Git took too long\./);
});

test("DiffView renders the header, layout toggle, Edit, and notices instead of texts", () => {
  const ready = (file) => ({ phase: "ready", file: { path: "src/new.ts", binary: false, too_large: false, ...file }, refreshing: false });
  const render = (props) => renderToStaticMarkup(createElement(DiffView, { path: "src/new.ts", oldPath: null, layout: "split", onLayout: noop, onRefresh: noop, onEdit: noop, ...props }));
  const split = render({ oldPath: "src/old.ts", state: ready({ base_text: "a\n", work_text: "b\n" }) });
  assert.match(split, /review-kind kind-renamed">renamed</);
  assert.match(split, /src\/old\.ts<\/span> → src\/new\.ts/);
  assert.match(split, /aria-pressed="true" title="Side by side"/);
  assert.match(split, /aria-pressed="false" title="Unified"/);
  assert.match(split, /<span>Base<\/span><span>Worktree<\/span>/);
  assert.match(split, /title="Edit the worktree file[^"]*">.*Edit<\/button>/, "KAI-221: Edit replaced Open file");
  assert.doesNotMatch(split, /Open file/);
  assert.match(split, /class="review-merge review-merge-split"/, "the merge host mounts for texts");
  const unified = render({ layout: "unified", state: ready({ base_text: "a\n", work_text: "b\n" }) });
  assert.match(unified, /review-merge-unified/);
  assert.doesNotMatch(unified, /review-sides/);
  const binary = render({ state: ready({ base_text: null, work_text: null, binary: true }) });
  assert.match(binary, /Binary file/);
  assert.doesNotMatch(binary, /review-merge/);
  const large = render({ state: ready({ base_text: null, work_text: null, too_large: true }) });
  assert.match(large, /too large to diff here/);
  const deleted = render({ onEdit: null, state: ready({ base_text: "a\n", work_text: null }) });
  assert.match(deleted, /kind-deleted/);
  assert.match(deleted, /<button type="button" class="review-button" disabled="" title="The file was deleted in the worktree"/);
  assert.match(deleted, /Worktree \(deleted\)/);
  assert.match(render({ state: ready({ base_text: "same", work_text: "same" }) }), /No differences against the base commit/);
  assert.match(render({ state: { phase: "error", message: "Git failed." } }), /role="alert">Git failed\./);
  assert.match(render({ state: { phase: "loading" } }), /Loading diff…/);
});

test("the panels render their loading state and send nothing before an effect runs", () => {
  const bridge = new FakeBridge();
  const intents = { openAgent: noop, openDocument: noop, openFiles: noop, setMode: noop };
  assert.match(renderToStaticMarkup(createElement(ChangesPanel, { bridge, agentId: "a1", intents })), /Loading changes…/);
  assert.match(renderToStaticMarkup(createElement(DiffPanel, { bridge, agentId: "a1", path: "a.ts", oldPath: null, intents })), /Loading diff…/);
  assert.equal(bridge.calls.length, 0);
});

test("panel kinds changes and diff: IDs, titles, and validated params (traversal and bad oldPath refused)", () => {
  assert.equal(panelId({ kind: "changes", agentId: "a1" }), "changes:a1");
  assert.equal(panelId({ kind: "diff", agentId: "a1", path: "src/a.ts", oldPath: null }), "diff:a1:src/a.ts");
  assert.equal(defaultTitle({ kind: "changes", agentId: "a1" }), "Changes");
  assert.equal(defaultTitle({ kind: "diff", agentId: "a1", path: "src/a.ts", oldPath: null }), "a.ts · diff");
  assert.deepEqual(parseParams("changes", { agentId: "a1" }), { kind: "changes", agentId: "a1" });
  assert.equal(parseParams("changes", {}), null);
  assert.deepEqual(parseParams("diff", { agentId: "a1", path: "src/a.ts" }), { kind: "diff", agentId: "a1", path: "src/a.ts", oldPath: null });
  assert.deepEqual(parseParams("diff", { agentId: "a1", path: "b.ts", oldPath: "a.ts" }), { kind: "diff", agentId: "a1", path: "b.ts", oldPath: "a.ts" });
  for (const bad of [{ agentId: "a1", path: "../x" }, { agentId: "a1", path: ".git/config" }, { agentId: "a1", path: "b.ts", oldPath: "../a" }, { path: "a.ts" }]) {
    assert.equal(parseParams("diff", bad), null, JSON.stringify(bad));
  }
});

test("Review mode leads with the focused agent's Changes; diffs open in their own column beside it", () => {
  // KAI-122 lane E: Changes, Worktree and Evidence are tabs of one group; the terminal alone at the right edge.
  const review = modeTemplate("review", { agentId: "a1", taskId: "t1" });
  assert.deepEqual(review.map((p) => [p.spec.id, p.position]), [
    ["changes:a1", undefined],
    ["files:workspace:a1", { referenceId: "changes:a1", direction: "within" }],
    ["evidence:t1", { referenceId: "changes:a1", direction: "within" }],
    ["agent:a1", { direction: "right" }],
  ]);
  assert.deepEqual(review.map((p) => p.spec.title).slice(0, 3), ["Changes", "Worktree", "Evidence"]);
  assert.deepEqual(modeTemplate("review", { agentId: "a1", taskId: null }).map((p) => [p.spec.id, p.position]), [["changes:a1", undefined], ["files:workspace:a1", { referenceId: "changes:a1", direction: "within" }], ["agent:a1", { direction: "right" }]]);
  assert.deepEqual(modeTemplate("review", { agentId: null, taskId: null }).map((p) => p.spec.id), ["placeholder:diff"]);
  assert.deepEqual(modeTemplate("review", { agentId: null, taskId: "t1" }).map((p) => [p.spec.id, p.position]), [["placeholder:diff", undefined], ["evidence:t1", { referenceId: "placeholder:diff", direction: "within" }]], "no agent: the placeholder and Evidence tabs, nothing on the right");
  const open = [{ id: "changes:a1", kind: "changes" }, { id: "evidence:t1", kind: "evidence" }, { id: "agent:a1", kind: "agent" }];
  assert.deepEqual(placementFor("diff", open, "changes:a1"), { referenceId: "changes:a1", direction: "right" }, "the first diff gets a column beside the list");
  assert.deepEqual(placementFor("diff", [...open, { id: "diff:a1:x.ts", kind: "diff" }], "agent:a1"), { referenceId: "diff:a1:x.ts", direction: "within" }, "later diffs join it as tabs");
  assert.deepEqual(placementFor("diff", open.slice(1), "agent:a1"), { referenceId: "evidence:t1", direction: "within" }, "without a list, a diff is ordinary content");
  assert.deepEqual(placementFor("changes", [{ id: "agent:a1", kind: "agent" }], "agent:a1"), { direction: "left" });
});

test("with a Changes list open, documents and editors share the file column beside it", () => {
  const open = [{ id: "changes:a1", kind: "changes" }, { id: "evidence:t1", kind: "evidence" }, { id: "agent:a1", kind: "agent" }];
  const doc = "document:task:t1:plan.md";
  assert.deepEqual(placementFor("document", open, "evidence:t1"), { referenceId: "changes:a1", direction: "right" }, "an evidence document opens beside the list, not over the evidence");
  assert.deepEqual(placementFor("editor", open, "evidence:t1"), { referenceId: "changes:a1", direction: "right" });
  assert.deepEqual(placementFor("diff", [...open, { id: doc, kind: "document" }], "changes:a1"), { referenceId: doc, direction: "within" }, "a diff joins a column a document opened");
  assert.deepEqual(placementFor("document", [...open, { id: "diff:a1:x.ts", kind: "diff" }, { id: "document:other", kind: "document" }], "evidence:t1"), { referenceId: "diff:a1:x.ts", direction: "within" }, "a diff anchors the column");
  assert.deepEqual(placementFor("document", open.slice(1), "evidence:t1"), { referenceId: "evidence:t1", direction: "within" }, "without a list, documents keep their role's group");
  assert.deepEqual(placementFor("evidence", open, "changes:a1"), { referenceId: "evidence:t1", direction: "within" }, "the evidence list is not a file view");
});

test("the file column, once created beside the list, narrows the list once; later files leave the sizes alone", async () => {
  const controller = new WorkbenchController({ windowId: "main", storage: new MemoryStore(), taskForAgent: () => "t1", timers: new FakeTimers(), initialAgentId: "a1" });
  const surface = new FakeSurface();
  const fits = [];
  surface.fitBeside = (...args) => fits.push(args);
  controller.attach(surface);
  await settle();
  controller.setMode("review");
  await settle();
  controller.openDocument({ kind: "task", task_id: "t1" }, "plan.md");
  assert.deepEqual(surface.ops.filter((op) => op[0] === "add").at(-1), ["add", "document:task:t1:plan.md", { referenceId: "changes:a1", direction: "right" }]);
  assert.deepEqual(fits, [["changes:a1", "document:task:t1:plan.md", CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE]]);
  controller.openDiff("a1", "src/z.ts");
  assert.deepEqual(surface.ops.filter((op) => op[0] === "add").at(-1), ["add", "diff:a1:src/z.ts", { referenceId: "document:task:t1:plan.md", direction: "within" }]);
  assert.equal(fits.length, 1, "a tab in the existing column keeps the user's sizes");
  controller.dispose();
});

test("additionsOnly: a new file or one whose base lines all survive in order", () => {
  assert.equal(additionsOnly({ base_text: null, work_text: "x\n" }), true, "added file");
  assert.equal(additionsOnly({ base_text: "", work_text: "x\n" }), true, "empty base");
  assert.equal(additionsOnly({ base_text: "a\nb\n", work_text: "a\nnew\nb\nend\n" }), true, "lines inserted");
  assert.equal(additionsOnly({ base_text: "a\r\nb\r\n", work_text: "a\r\nb\r\nc\r\n" }), true, "CRLF kept");
  assert.equal(additionsOnly({ base_text: "a\nb\n", work_text: "a\nB\nc\n" }), false, "a line edited");
  assert.equal(additionsOnly({ base_text: "a\nb\n", work_text: "b\na\nc\n" }), false, "lines reordered");
  assert.equal(additionsOnly({ base_text: "a\n", work_text: "a\n" }), false, "unchanged");
  assert.equal(additionsOnly({ base_text: "a\n", work_text: null }), false, "deleted");
  assert.equal(additionsOnly({ base_text: "a\n", work_text: "a\nb\n", eol_changed: true }), false, "line endings changed too");
  assert.equal(additionsOnly({ base_text: null, work_text: "x", binary: true }), false, "binary");
  // KAI-122 lane A: Git counts these as additions only (0 deletions); KAI-118 did not.
  assert.equal(additionsOnly({ base_text: "a\nb\n", work_text: "a\nb\nc" }), true, "a line appended without a final newline");
  assert.equal(additionsOnly({ base_text: "a\n", work_text: "a\n\nb" }), true, "a blank line and a last line without a newline");
  assert.equal(additionsOnly({ base_text: "a\nb\n", work_text: "a\nb" }), false, "only the final newline removed");
  assert.equal(additionsOnly({ base_text: "", work_text: "" }), false, "both empty");
});

test("addedLines: the worktree lines to mark, whole lines only", () => {
  assert.deepEqual(addedLines({ base_text: null, work_text: "x\ny\n" }), [0, 1], "a new file is all added");
  assert.deepEqual(addedLines({ base_text: "a\nb\n", work_text: "z\na\nnew\nb\nend\n" }), [0, 2, 4]);
  assert.deepEqual(addedLines({ base_text: "a\nb\n", work_text: "a\nb\nc" }), [2]);
  assert.deepEqual(addedLines({ base_text: "a\nb", work_text: "a\nb\nc\n" }), [2], "a base without a final newline keeps its last line");
  // The real-worktree shape that made the merge view draw a base line (KAI-110 MobileShell.tsx):
  // an inserted line sharing a prefix with the next one. Only the inserted line is marked.
  const base = "import { useMemo } from \"react\";\nimport { ListModel } from \"./load.js\";\n";
  assert.deepEqual(addedLines({ base_text: base, work_text: base.replace("import { ListModel }", "import { ListMode } from \"./mode.js\";\nimport { ListModel }") }), [1]);
  assert.equal(addedLines({ base_text: "a\nb\n", work_text: "a\nB\nc\n" }), null, "an edit");
  assert.equal(addedLines({ base_text: "a\n", work_text: "a\nb\n", too_large: true }), null, "too large");
});

test("collapsedRuns folds unchanged stretches like the merge view: margins beside added runs, none at the ends", () => {
  // 20 lines, line 10 added (index 9): fold 1..6 and 14..20, keep 3 lines of context each side.
  assert.deepEqual(collapsedRuns(20, [9], 3, 4), [{ from: 1, to: 6 }, { from: 14, to: 20 }]);
  assert.deepEqual(collapsedRuns(20, [0, 1, 2], 3, 4), [{ from: 7, to: 20 }], "an added run at the top");
  assert.deepEqual(collapsedRuns(8, [4], 3, 4), [], "stretches shorter than minSize stay open");
  assert.deepEqual(collapsedRuns(30, [2, 3, 20], 3, 4), [{ from: 8, to: 17 }, { from: 25, to: 30 }], "a run of added lines counts once");
  assert.deepEqual(collapsedRuns(3, [0, 1, 2], 3, 4), [], "a new file has nothing to fold");
});

test("an additions-only diff shows the worktree alone in either stored layout: no base side, label, or merge view", () => {
  const html = (file, layout) => renderToStaticMarkup(createElement(DiffView, { path: "a.ts", oldPath: null, state: { phase: "ready", file, refreshing: false }, layout, onLayout: noop, onRefresh: noop, onEdit: noop }));
  const files = {
    grown: { base_text: "a\n", work_text: "a\nb\n", binary: false, too_large: false },
    added: { base_text: null, work_text: "x\n", binary: false, too_large: false },
    noFinalNewline: { base_text: "a\nb\n", work_text: "a\nb\nc", binary: false, too_large: false },
    sharedPrefix: { base_text: "import { ListModel } from \"./load.js\";\n", work_text: "import { ListMode } from \"./mode.js\";\nimport { ListModel } from \"./load.js\";\n", binary: false, too_large: false },
  };
  for (const layout of ["split", "unified"]) {
    for (const [name, file] of Object.entries(files)) {
      const out = html(file, layout);
      const why = `${name}, stored ${layout}`;
      assert.doesNotMatch(out, /review-sides|>Base</, why);
      assert.match(out, /review-merge-added/, why);
      assert.doesNotMatch(out, /review-merge-(split|unified)/, `${why}: no merge view, whose character diff can draw base lines`);
      assert.match(out, /aria-label="Side by side"[^>]*disabled|disabled[^>]*aria-label="Side by side"/, why);
      assert.doesNotMatch(out, /aria-pressed="true"/, `${why}: neither layout reads as chosen`);
    }
  }
  assert.match(html(files.added, "split"), /New file · 1 line</);
  assert.match(html(files.sharedPrefix, "split"), /Worktree · 1 line added, no base line changed/);
});

test("a file with any deletion or edit still shows base against worktree in the stored layout", () => {
  const html = (file, layout) => renderToStaticMarkup(createElement(DiffView, { path: "a.ts", oldPath: null, state: { phase: "ready", file, refreshing: false }, layout, onLayout: noop, onRefresh: noop, onEdit: noop }));
  for (const file of [
    { base_text: "a\n", work_text: "b\n", binary: false, too_large: false },
    { base_text: "a\nb\n", work_text: "a\nc\nd\n", binary: false, too_large: false },
    { base_text: "a\nb\n", work_text: "a\n", binary: false, too_large: false },
  ]) {
    const split = html(file, "split");
    assert.match(split, /review-sides/);
    assert.match(split, />Base</);
    assert.match(split, /review-merge-split/);
    assert.doesNotMatch(split, /review-merge-added|review-added-note/);
    const unified = html(file, "unified");
    assert.match(unified, /review-merge-unified/);
    assert.match(unified, /aria-label="Unified"[^>]*aria-pressed="true"|aria-pressed="true"[^>]*aria-label="Unified"/);
  }
});

test("the controller opens Changes and diffs once per resource, focuses them, and restores them from a saved layout", async () => {
  const storage = new MemoryStore();
  const timers = new FakeTimers();
  const controller = new WorkbenchController({ windowId: "main", storage, taskForAgent: () => "t1", timers, initialAgentId: "a1" });
  const surface = new FakeSurface();
  controller.attach(surface);
  await settle();
  controller.setMode("review");
  await settle();
  assert.deepEqual(surface.ids(), ["changes:a1", "files:workspace:a1", "evidence:t1", "agent:a1"]);
  controller.openDiff("a1", "src/new.ts", "src/old.ts");
  controller.openDiff("a1", "src/new.ts", "src/old.ts");
  assert.equal(surface.ids().filter((id) => id === "diff:a1:src/new.ts").length, 1, "one panel per file");
  assert.equal(surface.activePanelId(), "diff:a1:src/new.ts");
  controller.openDiff("a1", "../escape", null);
  assert.ok(!surface.ids().some((id) => id.includes("escape")), "an unsafe path never becomes a panel");
  await settle();
  controller.flush();
  const restored = restoreLayout(storage.getItem(layoutStorageKey("main")), "main");
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.ok(Object.keys(restored.layout.dockview.panels).includes("diff:a1:src/new.ts"));
  // KAI-122 lane D: Review changes for another agent retargets Review; a1's diff closes with its list.
  controller.openChanges("a2");
  assert.ok(surface.ids().includes("changes:a2"));
  assert.ok(!surface.ids().some((id) => id.startsWith("diff:a1") || id === "changes:a1"));
  controller.dispose();
});

test("review nit: line-ending and BOM changes the view cannot draw get a sentence, and the file reads modified", () => {
  const crlfOnly = { base_text: "a\nb\n", work_text: "a\r\nb\r\n", eol_changed: true, bom_changed: false };
  assert.equal(diffKind(crlfOnly, null), "modified");
  assert.match(invisibleChangeNotice(crlfOnly), /^Only line endings \(CRLF and LF\) changed\./);
  const bomOnly = { base_text: "a\n", work_text: "a\n", eol_changed: false, bom_changed: true };
  assert.equal(diffKind(bomOnly, null), "modified");
  assert.match(invisibleChangeNotice(bomOnly), /^Only the byte-order mark changed\./);
  const both = { base_text: "a\n", work_text: "b\r\n", eol_changed: true, bom_changed: true };
  assert.match(invisibleChangeNotice(both), /^Also changed: line endings \(CRLF and LF\) and the byte-order mark/);
  assert.equal(invisibleChangeNotice({ base_text: "a", work_text: "b" }), null);
  // Without the flags (an older daemon), CR-only differences still read unchanged on screen.
  assert.equal(diffKind({ base_text: "a\n", work_text: "a\r\n" }, null), "unchanged");
  const html = renderToStaticMarkup(createElement(DiffView, { path: "a.txt", oldPath: null, layout: "split", onLayout: noop, onRefresh: noop, onEdit: noop,
    state: { phase: "ready", file: { path: "a.txt", binary: false, too_large: false, ...crlfOnly }, refreshing: false } }));
  assert.match(html, /kind-modified/);
  assert.match(html, /Only line endings \(CRLF and LF\) changed/);
  assert.doesNotMatch(html, /No differences against the base commit/);
});

test("KAI-221: Edit files is a pressed toggle while on, and disabled where files cannot open editable", () => {
  const ready = { phase: "ready", list: LIST, refreshing: false, refreshError: null };
  const render = (props) => renderToStaticMarkup(createElement(ChangesView, { title: "Changes", state: ready, selected: null, onOpen: noop, onRefresh: noop, ...props }));
  assert.match(render({ editing: true, onEditFiles: noop }), /class="review-button review-edit-files on" aria-pressed="true"/);
  assert.match(render({ editing: false, onEditFiles: null }), /class="review-button review-edit-files" aria-pressed="false" disabled=""/);
});

test("KAI-221: editFile swaps an open diff for the editable file in its tab and turns Edit files on, saved per window", async () => {
  const store = new MemoryStore();
  const controller = new WorkbenchController({ windowId: "main", storage: store, taskForAgent: () => "t1", timers: new FakeTimers(), initialAgentId: "a1" });
  const surface = new FakeSurface({ groups: true });
  controller.attach(surface);
  await settle();
  controller.setMode("review");
  controller.openDiff("a1", "src/z.ts");
  controller.openDiff("a1", "README.md");
  controller.openDiff("a1", "gone.txt");
  const column = surface.groupsOf().find((ids) => ids.includes("diff:a1:src/z.ts"));
  assert.equal(controller.current.reviewEdit, false);

  controller.editFile("a1", "src/z.ts");
  assert.equal(controller.current.reviewEdit, true);
  assert.equal(store.getItem(reviewEditStorageKey("main")), "1");
  assert.deepEqual(surface.groupsOf().find((ids) => ids.includes("editor:workspace:a1:src/z.ts")), column.map((id) => (id === "diff:a1:src/z.ts" ? "editor:workspace:a1:src/z.ts" : id)), "the editor takes the diff's tab position");
  assert.equal(surface.activePanelId(), "editor:workspace:a1:src/z.ts");

  // The header toggle: every other open diff but the deleted file's; Markdown opens in Source view.
  controller.editFiles("a1", ["gone.txt"]);
  assert.ok(surface.ids().includes("document:workspace:a1:README.md"));
  assert.equal(takeEditorViewRequest({ kind: "workspace", agent_id: "a1" }, "README.md"), "source", "line numbers and change marks show in Source view");
  assert.ok(surface.ids().includes("diff:a1:gone.txt"), "a deleted file has nothing to edit and stays a diff");
  assert.deepEqual(surface.ids().filter((id) => id.startsWith("diff:")), ["diff:a1:gone.txt"]);

  // Without an open diff, the file opens in the file column like any file.
  controller.editFile("a1", "src/other.ts");
  assert.ok(surface.ids().includes("editor:workspace:a1:src/other.ts"));

  controller.setReviewEdit(false);
  assert.equal(store.getItem(reviewEditStorageKey("main")), "0");
  assert.ok(surface.ids().includes("editor:workspace:a1:src/z.ts"), "turning it off keeps open editors (unsaved edits)");
  controller.setReviewEdit(true);
  controller.dispose();
  const again = new WorkbenchController({ windowId: "main", storage: store, taskForAgent: () => "t1", timers: new FakeTimers() });
  assert.equal(again.current.reviewEdit, true, "the toggle comes back with the window");
  assert.equal(new WorkbenchController({ windowId: "other", storage: store, taskForAgent: () => null, timers: new FakeTimers() }).current.reviewEdit, false);
  again.dispose();
});

test("KAI-221: an edited worktree mockup stays in Review", async () => {
  const controller = new WorkbenchController({ windowId: "main", storage: new MemoryStore(), taskForAgent: () => "t1", timers: new FakeTimers(), initialAgentId: "a1" });
  const surface = new FakeSurface();
  controller.attach(surface);
  await settle();
  controller.setMode("review");
  assert.deepEqual(editParams("a1", "site/index.html"), { kind: "editor", root: { kind: "workspace", agent_id: "a1" }, path: "site/index.html" });
  controller.editFile("a1", "site/index.html");
  assert.equal(controller.current.mode, "review");
  assert.ok(surface.ids().includes("editor:workspace:a1:site/index.html"));
  controller.dispose();
});

