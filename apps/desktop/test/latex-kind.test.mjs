// KAI-122 lane I: the LaTeX file kind in lane H's view registry, and what each view renders for
// each compile outcome: never a blank pane, a plain note for a missing Tectonic or a part file,
// the quiet service note against a kairosd without file.compile_latex, and Source from file.read.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fileKindFor, isViewerPath } from "../dist/renderer/viewers/view-registry.js";
import { FILE_KINDS } from "../dist/renderer/viewers/file-kinds.js";
import { LATEX_KIND, LatexLogView, LatexPdfView, LatexSourceView, latexStore } from "../dist/renderer/viewers/latex-kind.js";
import { FakeBridge } from "./fake-bridge.mjs";

const root = { kind: "workspace", agent_id: "01a243c0-3f17-71ab-b013-bbe173a0571c" };
const read = (text = "\\documentclass{article}\n\\begin{document}Hi\\end{document}\n") => ({
  path: "paper/main.tex", tier: "full", encoding: "utf-8", eol: "lf", text, bytes: text.length, disk_revision: `sha256:${"e".repeat(64)}`, truncated: false, long_lines: false,
});
const settle = () => new Promise((resolve) => setImmediate(resolve));

function answer(fields = {}) {
  return {
    status: "compiled", reason: null, message: null, path: "paper/main.tex", main_path: "paper/main.tex", output_id: "a".repeat(64), cached: false,
    engine: { name: "tectonic", version: "0.17.0" }, duration_ms: 240, compiled_at: "2026-12-05T01:00:00.000Z", log: "note: Running TeX ...\nnote: Writing `main.pdf`\n", log_truncated: false, errors: [],
    pdf: { size: 4, sha256: "sha256:" + "b".repeat(64), offset: 0, data_base64: Buffer.from("%PDF").toString("base64"), eof: true },
    ...fields,
  };
}

/** Renders a view after its compile settled (the store is shared per bridge, as in the app). */
async function render(View, bridge, props = {}) {
  const base = { bridge, root, path: "paper/main.tex", read: read(), visible: true, ...props };
  latexStore(bridge).ensure(base.root, base.path, base.read.disk_revision);
  await settle();
  await settle();
  return renderToStaticMarkup(createElement(View, base));
}

test("the LaTeX kind is registered: .tex opens in the document panel with PDF | Source | Log, PDF first", () => {
  assert.ok(FILE_KINDS.includes(LATEX_KIND));
  assert.equal(fileKindFor("paper/main.tex"), LATEX_KIND);
  assert.equal(fileKindFor("PAPER/MAIN.TEX"), LATEX_KIND);
  assert.equal(isViewerPath("a/b.tex"), true);
  assert.deepEqual(LATEX_KIND.views.map((v) => v.label), ["PDF", "Source", "Log"]);
  assert.equal(LATEX_KIND.defaultView, "pdf");
});

test("PDF view: a compiled document goes to the PDF canvas, with Recompile and the status line", async () => {
  const bridge = new FakeBridge();
  bridge.on("file.compile_latex", () => answer());
  const html = await render(LatexPdfView, bridge);
  assert.match(html, />Recompile</);
  assert.match(html, /Compiled · Tectonic 0\.17\.0 · 240 ms/);
  assert.match(html, /Opening the PDF/, "PdfCanvas takes the bytes");
  assert.equal(bridge.calls.filter((c) => c.type === "file.compile_latex").length, 1);
});

test("PDF view: a failed compile shows the message, the located errors and the log; never blank", async () => {
  const bridge = new FakeBridge();
  bridge.on("file.compile_latex", () => answer({ status: "failed", reason: "errors", message: "LaTeX stopped with 1 error.", output_id: null, pdf: null,
    errors: [{ file: "sections/broken", line: 2, message: "Undefined control sequence" }], log: "error: sections/broken:2: Undefined control sequence\n" }));
  const html = await render(LatexPdfView, bridge, { onOpenDocument: () => {} });
  assert.match(html, /LaTeX stopped with 1 error\./);
  assert.match(html, /sections\/broken:2/);
  assert.match(html, /<button[^>]*viewer-latex-where[^>]*title="Open paper\/sections\/broken\.tex"/);
  assert.match(html, /Undefined control sequence/);
  assert.match(html, /viewer-latex-log/, "without the panel's selectView the log shows inline");
});

test("PDF view with selectView: a failure offers 'Show the log' and the store switches to Log once", async () => {
  const bridge = new FakeBridge();
  bridge.on("file.compile_latex", () => answer({ status: "failed", reason: "errors", message: "LaTeX stopped with 1 error.", output_id: null, pdf: null, errors: [{ file: "main.tex", line: 3, message: "Undefined control sequence" }] }));
  const html = await render(LatexPdfView, bridge, { selectView: () => {} });
  assert.match(html, /Show the log/);
  const state = latexStore(bridge).get(`${JSON.stringify(root)}\u0000paper/main.tex\u0000sha256:${"e".repeat(64)}`);
  assert.equal(latexStore(bridge).claimLogSwitch(state.result), true);
  assert.equal(latexStore(bridge).claimLogSwitch(state.result), false);
});

test("missing Tectonic and a part file say so plainly", async () => {
  const missing = new FakeBridge();
  missing.on("file.compile_latex", () => answer({ status: "unavailable", reason: "tectonic_missing", message: "Tectonic is not installed, so LaTeX cannot be compiled. Install it with `brew install tectonic`.", output_id: null, pdf: null, engine: null, duration_ms: 0, compiled_at: null, log: "" }));
  const a = await render(LatexPdfView, missing);
  assert.match(a, /Tectonic is not installed/);
  assert.match(a, /The Source view still shows the file/);
  const part = new FakeBridge();
  part.on("file.compile_latex", () => answer({ status: "unavailable", reason: "not_main", message: "This file has no \\documentclass, so it is part of a larger document. Add `% !TEX root = <main file>` to its first lines to compile the document it belongs to.", output_id: null, pdf: null, engine: null, duration_ms: 0, compiled_at: null, log: "" }));
  assert.match(await render(LatexPdfView, part), /part of a larger document/);
});

test("a kairosd without file.compile_latex: PDF and Log show the service note; Source shows the file", async () => {
  const bridge = new FakeBridge(); // no handler: the fake answers E_UNKNOWN_TYPE, as today's kairosd does
  const pdf = await render(LatexPdfView, bridge);
  assert.match(pdf, /The LaTeX PDF view needs the updated Kairos service/);
  const log = await render(LatexLogView, bridge);
  assert.match(log, /The LaTeX log needs the updated Kairos service/);
  const source = renderToStaticMarkup(createElement(LatexSourceView, { bridge, root, path: "paper/main.tex", read: read(), visible: true }));
  assert.match(source, /\\documentclass\{article\}/);
  const denied = new FakeBridge();
  denied.on("file.compile_latex", () => Object.assign(new Error("file.compile_latex is not on the desktop allowlist"), { code: "E_IPC_DENIED" }));
  assert.match(await render(LatexPdfView, denied), /needs the updated Kairos service/, "an older app relay too");
});

test("Log view: the status, the errors and Tectonic's output; a cut log says so; other errors offer Retry", async () => {
  const bridge = new FakeBridge();
  bridge.on("file.compile_latex", () => answer({ log_truncated: true }));
  const html = await render(LatexLogView, bridge);
  assert.match(html, /Writing `main\.pdf`/);
  assert.match(html, /The start of the log was cut/);
  const broken = new FakeBridge();
  broken.on("file.compile_latex", () => new Error("socket closed"));
  const pdf = await render(LatexPdfView, broken);
  assert.match(pdf, /Could not compile paper\/main\.tex/);
  assert.match(pdf, />Retry</);
});
