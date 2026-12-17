// KAI-181: Live Preview reveal rules, checked on the decorations of an EditorState (no DOM).
// `shown` renders the document as the reader sees it: hidden ranges drop out, widgets become a
// token ({bullet}, {task:x}, {rule}, {image}, {table}, {fence:lang}).
import assert from "node:assert/strict";
import { test } from "node:test";
import { EditorSelection, EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { livePreview, livePreviewDecorations, livePreviewLanguage } from "../dist/renderer/files/live-preview.js";

const opened = [];
function state(doc, cursor = doc.length) {
  const s = EditorState.create({
    doc,
    selection: typeof cursor === "number" ? EditorSelection.cursor(cursor) : cursor,
    extensions: [livePreviewLanguage(), livePreview({ documentPath: "notes/plan.md", onOpenDocument: (p) => opened.push(p) })],
  });
  assert.ok(ensureSyntaxTree(s, s.doc.length, 5_000), "the parse finishes");
  return s;
}

function token(widget) {
  const name = widget.constructor.name;
  if (name === "BulletWidget") return "{bullet}";
  if (name === "CheckboxWidget") return `{task:${widget.checked ? "x" : " "}}`;
  if (name === "RuleWidget") return "{rule}";
  if (name === "ImageWidget") return `{image:${widget.alt}|${widget.src}}`;
  if (name === "TableWidget") return "{table}";
  if (name === "FenceLabelWidget") return `{fence:${widget.lang}}`;
  return `{${name}}`;
}

/** The text a reader sees, plus every decoration for finer checks. */
function render(s, focused = true) {
  const set = livePreviewDecorations(s, focused);
  const all = [];
  set.between(0, s.doc.length, (from, to, deco) => { all.push({ from, to, spec: deco.spec }); });
  const replaces = all.filter((d) => d.to > d.from && (d.spec.widget !== undefined || (d.spec.class === undefined && d.spec.attributes === undefined)));
  let out = "";
  let pos = 0;
  const text = s.doc.toString();
  for (const r of replaces.sort((a, b) => a.from - b.from)) {
    if (r.from < pos) continue;
    out += text.slice(pos, r.from);
    if (r.spec.widget !== undefined) out += token(r.spec.widget);
    pos = r.to;
  }
  out += text.slice(pos);
  return { shown: out, all };
}

const classesAt = (all, cls) => all.filter((d) => typeof d.spec.class === "string" && d.spec.class.split(" ").includes(cls));

const DOC = "# Title\n\nSome **bold**, *em*, ~~gone~~, `code`, and [the doc](other.md).\n";

test("away from the cursor every mark is hidden and the text reads rendered", () => {
  const { shown, all } = render(state(DOC));
  assert.equal(shown, "Title\n\nSome bold, em, gone, code, and the doc.\n");
  assert.equal(classesAt(all, "cm-lp-h1").length, 1);
  for (const cls of ["cm-lp-strong", "cm-lp-em", "cm-lp-del", "cm-lp-code", "cm-lp-link"]) assert.equal(classesAt(all, cls).length, 1, cls);
});

test("the cursor reveals only the element it touches; a block mark reveals on its line", () => {
  const inBold = DOC.indexOf("bold") + 2;
  assert.equal(render(state(DOC, inBold)).shown, "Title\n\nSome **bold**, em, gone, code, and the doc.\n");
  const onHeading = 3;
  assert.equal(render(state(DOC, onHeading)).shown.split("\n")[0], "# Title");
  const inLink = DOC.indexOf("the doc") + 1;
  assert.match(render(state(DOC, inLink)).shown, /and \[the doc\]\(other\.md\)\./);
  // A selection across two elements reveals both.
  const sel = EditorSelection.single(DOC.indexOf("bold"), DOC.indexOf("*em*") + 2);
  assert.match(render(state(DOC, sel)).shown, /\*\*bold\*\*, \*em\*, gone/);
});

test("an unfocused editor reveals nothing, even where the cursor sits", () => {
  assert.equal(render(state(DOC, 3), false).shown, "Title\n\nSome bold, em, gone, code, and the doc.\n");
});

test("lists, tasks, quotes and rules: bullets, checkboxes, a quote bar, a rule widget", () => {
  const doc = "- one\n- [ ] todo\n- [x] done\n1. first\n\n> quoted\n\n---\n\nend";
  const { shown, all } = render(state(doc));
  assert.equal(shown, "{bullet} one\n{task: } todo\n{task:x} done\n1. first\n\nquoted\n\n{rule}\n\nend");
  assert.equal(classesAt(all, "cm-lp-quote").length, 1);
  assert.equal(classesAt(all, "cm-lp-task-done").length, 1);
  assert.equal(classesAt(all, "cm-lp-listnum").length, 1);
  // As in Obsidian, typing in the item keeps the checkbox; the cursor on the marker shows it as text.
  assert.match(render(state(doc, doc.indexOf("todo"))).shown, /\{task: \} todo/);
  assert.match(render(state(doc, doc.indexOf("[ ]") + 1)).shown, /- \[ \] todo/);
});

test("tables and images become widgets outside the cursor; images never get a src", () => {
  const doc = "Intro\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n![chart](https://example.com/x.png)\n\nend";
  const away = render(state(doc));
  assert.equal(away.shown, "Intro\n\n{table}\n\n{image:chart|https://example.com/x.png}\n\nend");
  const inTable = render(state(doc, doc.indexOf("| 1") + 2));
  assert.match(inTable.shown, /\| a \| b \|\n\|---\|---\|\n\| 1 \| 2 \|/);
  assert.equal(classesAt(inTable.all, "cm-lp-table-source").length, 3);
  for (const d of away.all) {
    for (const key of Object.keys(d.spec.attributes ?? {})) assert.ok(["data-href", "title"].includes(key), `no ${key} attribute from document content`);
  }
});

test("links: a file link opens, a web link stays inert; fenced code keeps its text", () => {
  const doc = "[plan](../plan.md) and [site](https://example.com)\n\n```ts\nconst x = 1;\n```\n";
  const { shown, all } = render(state(doc));
  const links = all.filter((d) => d.spec.attributes?.["data-href"] !== undefined);
  assert.deepEqual(links.map((d) => [d.spec.attributes["data-href"], d.spec.class]), [["../plan.md", "cm-lp-link"], ["https://example.com", "cm-lp-link cm-lp-link-inert"]]);
  assert.equal(shown, "plan and site\n\n{fence:ts}\nconst x = 1;\n\n");
  assert.equal(classesAt(all, "cm-lp-codeblock").length, 3);
  assert.match(render(state(doc, doc.indexOf("const"))).shown, /```ts\nconst x = 1;\n```/);
});
