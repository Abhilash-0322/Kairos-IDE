// KAI-091 Lane 5 (M17): the file tree model (directories first, filter,
// truncated notice, keyboard navigation) and the interim draft store (keyed
// by root, path, and base revision; one draft per file; failures never throw).
import assert from "node:assert/strict";
import { test } from "node:test";
import { DraftStore, MemoryStorage, draftKey, DRAFT_MAX_CHARS } from "../dist/renderer/files/drafts.js";
import { navigate, sortEntries, visibleRows } from "../dist/renderer/files/tree-model.js";

const file = (path) => ({ name: path.split("/").pop(), path, kind: "file", size: 1, mtime_ms: 0 });
const dir = (path) => ({ name: path.split("/").pop(), path, kind: "dir", size: null, mtime_ms: 0 });
const loaded = (entries, truncated = false) => ({ entries, truncated, loading: false, error: null });

function tree() {
  return new Map([
    ["", loaded([file("README.md"), dir("src"), file("package.json"), dir("docs")])],
    ["src", loaded([file("src/main.ts"), dir("src/files"), file("src/app.css")])],
    ["src/files", loaded([file("src/files/merge3.ts")])],
  ]);
}

const paths = (rows) => rows.map((r) => (r.type === "entry" ? `${"  ".repeat(r.depth)}${r.entry.name}${r.expanded ? "/" : ""}` : `${"  ".repeat(r.depth)}[${r.text}]`));

test("directories sort first, keeping the server's name order", () => {
  assert.deepEqual(sortEntries(tree().get("").entries).map((e) => e.name), ["src", "docs", "README.md", "package.json"]);
});

test("KAI-112: a pinned context tree lists its root plan.md first, and only at the root", () => {
  const dirs = new Map([
    ["", loaded([dir("evidence"), file("agent-log.md"), file("plan.md"), file("data.md")])],
    ["evidence", loaded([file("evidence/plan.md")])],
  ]);
  assert.deepEqual(paths(visibleRows(dirs, new Set(["evidence"]), "", true)), ["plan.md", "evidence/", "  plan.md", "agent-log.md", "data.md"]);
  assert.deepEqual(paths(visibleRows(dirs, new Set(), "")), ["evidence", "agent-log.md", "plan.md", "data.md"], "unpinned trees keep directories first");
});

test("collapsed folders hide children; expanded folders show them lazily", () => {
  assert.deepEqual(paths(visibleRows(tree(), new Set(), "")), ["src", "docs", "README.md", "package.json"]);
  assert.deepEqual(paths(visibleRows(tree(), new Set(["docs"]), "")), ["src", "docs/", "README.md", "package.json"], "an expanded folder with no listing yet shows no children");
  const rows = paths(visibleRows(tree(), new Set(["src"]), ""));
  assert.deepEqual(rows, ["src/", "  files", "  main.ts", "  app.css", "docs", "README.md", "package.json"]);
});

test("an expanded folder that has not loaded yet shows nothing until file.list answers", () => {
  const dirs = tree();
  dirs.set("docs", { entries: [], truncated: false, loading: true, error: null });
  assert.deepEqual(paths(visibleRows(dirs, new Set(["docs"]), "")), ["src", "docs/", "  [Loading…]", "README.md", "package.json"]);
});

test("a truncated listing shows a notice under its folder", () => {
  const dirs = tree();
  dirs.set("src", loaded([file("src/a.ts"), file("src/b.ts")], true));
  const rows = visibleRows(dirs, new Set(["src"]), "");
  const notice = rows.find((r) => r.type === "notice");
  assert.equal(notice.tone, "warning");
  assert.match(notice.text, /Showing the first 2 entries; the folder has more/);
  const rootTruncated = new Map([["", loaded([file("a")], true)]]);
  assert.match(visibleRows(rootTruncated, new Set(), "").at(-1).text, /first 1 entries/);
});

test("the filter searches loaded folders and keeps ancestors of matches", () => {
  assert.deepEqual(paths(visibleRows(tree(), new Set(), "merge")), ["src/", "  files/", "    merge3.ts"]);
  assert.deepEqual(paths(visibleRows(tree(), new Set(), "READ")), ["README.md"]);
  const none = visibleRows(tree(), new Set(), "zzz");
  assert.equal(none.length, 1);
  assert.match(none[0].text, /No loaded file matches/);
});

test("keyboard: arrows move, Right expands then descends, Left collapses then climbs, Enter opens", () => {
  const dirs = tree();
  let expanded = new Set();
  let rows = visibleRows(dirs, expanded, "");
  let step = navigate(rows, null, "ArrowDown");
  assert.deepEqual(step, { selected: "src", action: null });
  step = navigate(rows, "src", "ArrowRight");
  assert.deepEqual(step.action, { kind: "expand", path: "src" });
  expanded = new Set(["src"]);
  rows = visibleRows(dirs, expanded, "");
  step = navigate(rows, "src", "ArrowRight");
  assert.equal(step.selected, "src/files");
  step = navigate(rows, "src/main.ts", "ArrowLeft");
  assert.equal(step.selected, "src");
  step = navigate(rows, "src", "ArrowLeft");
  assert.deepEqual(step.action, { kind: "collapse", path: "src" });
  step = navigate(rows, "src/main.ts", "Enter");
  assert.deepEqual(step.action, { kind: "open", entry: file("src/main.ts") });
  step = navigate(rows, "src", "Enter");
  assert.deepEqual(step.action, { kind: "collapse", path: "src" });
  assert.equal(navigate(rows, "src", "End").selected, "package.json");
  assert.equal(navigate(rows, "package.json", "ArrowDown").selected, "package.json");
  assert.equal(navigate(rows, "src", "Home").selected, "src");
  assert.equal(navigate(rows, "src", "ArrowUp").selected, "src");
});

const ROOT = { kind: "workspace", agent_id: "a1" };

test("drafts: put, find, and remove per root and path; the key carries the base revision", () => {
  const storage = new MemoryStorage();
  const drafts = new DraftStore(storage);
  assert.equal(drafts.put(ROOT, "src/a.ts", "sha256:1", "draft one", 10), true);
  assert.ok(storage.getItem(draftKey(ROOT, "src/a.ts", "sha256:1")));
  assert.equal(drafts.find(ROOT, "src/a.ts").text, "draft one");
  assert.equal(drafts.find(ROOT, "src/b.ts"), null);
  assert.equal(drafts.find({ kind: "task", task_id: "a1" }, "src/a.ts"), null, "another root never sees the draft");
  // A new base revision replaces the older draft for the same file.
  drafts.put(ROOT, "src/a.ts", "sha256:2", "draft two", 20);
  assert.equal(storage.length, 1);
  assert.deepEqual(drafts.find(ROOT, "src/a.ts"), { root_key: "workspace:a1", path: "src/a.ts", base_revision: "sha256:2", text: "draft two", saved_at: 20 });
  drafts.remove(ROOT, "src/a.ts");
  assert.equal(storage.length, 0);
});

test("drafts: a path that prefixes another path is a different file", () => {
  const drafts = new DraftStore(new MemoryStorage());
  drafts.put(ROOT, "a", "r", "x");
  drafts.put(ROOT, "a|b", "r", "y");
  drafts.remove(ROOT, "a");
  assert.equal(drafts.find(ROOT, "a|b").text, "y");
});

test("drafts: oversized text and a throwing storage are reported, never thrown", () => {
  const drafts = new DraftStore(new MemoryStorage());
  assert.equal(drafts.put(ROOT, "big", "r", "x".repeat(DRAFT_MAX_CHARS + 1)), false);
  const throwing = new DraftStore({ length: 0, key: () => null, getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("quota"); }, removeItem: () => { throw new Error("denied"); } });
  assert.equal(throwing.put(ROOT, "a", "r", "x"), false);
  assert.equal(throwing.find(ROOT, "a"), null);
  throwing.remove(ROOT, "a");
  assert.equal(new DraftStore(null).put(ROOT, "a", "r", "x"), false);
});
