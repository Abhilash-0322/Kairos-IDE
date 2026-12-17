// KAI-122 lane I: the LaTeX view's client side. compileLatex assembles a PDF from
// file.compile_latex windows; LatexCompiles shares one compile per file revision between the PDF
// and Log views (a view switch never recompiles), keeps the last result while a Recompile runs,
// switches to Log once per failure, and reports a kairosd without the method as "service".
import assert from "node:assert/strict";
import { test } from "node:test";
import { compileLatex, decodeBase64 } from "../dist/renderer/api/latex.js";
import { describeResult, errorTarget, LatexCompiles, latexKey, LATEX_STORE_LIMIT } from "../dist/renderer/viewers/latex-model.js";
import { FakeBridge } from "./fake-bridge.mjs";

const root = { kind: "workspace", agent_id: "01a243c0-3f17-71ab-b013-bbe173a0571c" };
const WINDOW = 131_072;

function answer(fields = {}) {
  return {
    status: "compiled", reason: null, message: null, path: "doc/main.tex", main_path: "doc/main.tex", output_id: "a".repeat(64), cached: false,
    engine: { name: "tectonic", version: "0.17.0" }, duration_ms: 240, compiled_at: "2026-12-05T01:00:00.000Z", log: "note: Running TeX ...\n", log_truncated: false, errors: [], pdf: null,
    ...fields,
  };
}

/** A fake kairosd: serves `pdf` in WINDOW-sized pieces, the first with the compile answer. */
function serve(bridge, pdf, extra = {}) {
  bridge.on("file.compile_latex", (body) => {
    const offset = body.offset ?? 0;
    const slice = pdf.subarray(offset, offset + WINDOW);
    return answer({ ...extra, pdf: { size: pdf.length, sha256: "sha256:" + "b".repeat(64), offset, data_base64: Buffer.from(slice).toString("base64"), eof: offset + slice.length >= pdf.length }, ...(body.output_id ? { log: "", cached: true } : {}) });
  });
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("decodeBase64 round-trips bytes", () => {
  const bytes = Uint8Array.from({ length: 300 }, (_, i) => (i * 7) & 0xff);
  assert.deepEqual(decodeBase64(Buffer.from(bytes).toString("base64")), bytes);
});

test("compileLatex assembles a multi-window PDF, passing output_id and offset back", async () => {
  const pdf = Uint8Array.from({ length: WINDOW * 2 + 99 }, (_, i) => (i * 13) & 0xff);
  const bridge = new FakeBridge();
  serve(bridge, pdf);
  const result = await compileLatex(bridge, root, "doc/main.tex");
  assert.equal(result.status, "compiled");
  assert.deepEqual(result.pdf, pdf);
  assert.equal(result.pdf_sha256, "sha256:" + "b".repeat(64));
  assert.match(result.log, /Running TeX/, "the first window's log is kept");
  assert.deepEqual(bridge.calls.map((c) => [c.body.output_id ?? null, c.body.offset ?? 0, c.body.force ?? false]), [[null, 0, false], ["a".repeat(64), WINDOW, false], ["a".repeat(64), WINDOW * 2, false]]);
});

test("compileLatex: force is sent only for Recompile; a failed or unavailable answer has no PDF", async () => {
  const bridge = new FakeBridge();
  bridge.on("file.compile_latex", () => answer({ status: "failed", reason: "errors", message: "LaTeX stopped with 1 error.", output_id: null, errors: [{ file: "main.tex", line: 3, message: "Undefined control sequence" }] }));
  const failed = await compileLatex(bridge, root, "doc/main.tex", { force: true });
  assert.equal(failed.pdf, null);
  assert.equal(failed.errors.length, 1);
  assert.equal(bridge.calls[0].body.force, true);
});

test("compileLatex retries once with force when kairosd pruned the output between windows", async () => {
  const pdf = Uint8Array.from({ length: WINDOW + 5 }, (_, i) => i & 0xff);
  const bridge = new FakeBridge();
  let gone = true;
  bridge.on("file.compile_latex", (body) => {
    if (body.output_id && gone) {
      gone = false;
      return Object.assign(new Error("that output is no longer in the cache"), { code: "E_NOT_FOUND", details: { reason: "output_gone" } });
    }
    const offset = body.offset ?? 0;
    const slice = pdf.subarray(offset, offset + WINDOW);
    return answer({ pdf: { size: pdf.length, sha256: "sha256:" + "c".repeat(64), offset, data_base64: Buffer.from(slice).toString("base64"), eof: offset + slice.length >= pdf.length } });
  });
  const result = await compileLatex(bridge, root, "doc/main.tex");
  assert.deepEqual(result.pdf, pdf);
  assert.equal(bridge.calls.filter((c) => c.body.force === true).length, 1);
});

test("compileLatex rejects a short or inconsistent PDF instead of drawing a broken one", async () => {
  const bridge = new FakeBridge();
  bridge.on("file.compile_latex", (body) => answer({ pdf: { size: 10, sha256: "sha256:" + "d".repeat(64), offset: body.offset ?? 0, data_base64: Buffer.from("abc").toString("base64"), eof: (body.offset ?? 0) > 0 } }));
  await assert.rejects(compileLatex(bridge, root, "a.tex"), /changed while it was read|arrived short/);
});

test("LatexCompiles shares one compile per revision, keeps the last result during Recompile, and starts anew for a new revision", async () => {
  const calls = [];
  let release;
  const compile = (r, path, force) => {
    calls.push({ path, force });
    return new Promise((resolve) => (release = () => resolve({ ...answer(), pdf: new Uint8Array([1]), pdf_sha256: "x", n: calls.length })));
  };
  const store = new LatexCompiles(compile, () => false);
  const key = store.ensure(root, "a.tex", "rev1");
  assert.equal(store.ensure(root, "a.tex", "rev1"), key, "the PDF and Log views share it");
  assert.equal(calls.length, 1);
  let seen = 0;
  store.subscribe(key, () => (seen += 1));
  assert.equal(store.get(key).phase, "compiling");
  release();
  await settle();
  assert.equal(store.get(key).phase, "ready");
  assert.equal(seen, 1);
  const first = store.get(key).result;
  store.recompile(root, "a.tex", "rev1");
  assert.deepEqual(store.get(key), { phase: "compiling", previous: first });
  store.recompile(root, "a.tex", "rev1");
  assert.equal(calls.length, 2, "Recompile while compiling does not queue another");
  assert.equal(calls[1].force, true);
  release();
  await settle();
  assert.equal(first.pdf, undefined, "views never see the bytes (M15-C2)");
  assert.equal(first.pdf_key, "x");
  assert.deepEqual([...store.pdfBytes("x")], [1], "the store holds them, by the PDF's sha256");
  assert.equal(store.get(key).result.pdf_key, first.pdf_key, "an identical PDF keeps its key, so the PDF view does not reopen it");
  const key2 = store.ensure(root, "a.tex", "rev2");
  assert.notEqual(key2, key);
  assert.equal(calls[2].force, false);
  assert.equal(store.get(key2).previous.n, 2, "a new revision shows the last result while it compiles");
});

test("LatexCompiles: PDF bytes no kept result names are dropped", async () => {
  let n = 0;
  const store = new LatexCompiles(async () => { n += 1; return { ...answer(), pdf: new Uint8Array([n]), pdf_sha256: `sha-${n}` }; }, () => false, 2);
  for (const rev of ["r1", "r2", "r3", "r4"]) {
    store.ensure(root, `${rev}.tex`, rev);
    await settle();
  }
  assert.equal(store.pdfBytes("sha-1"), undefined);
  assert.equal(store.pdfBytes("sha-2"), undefined);
  assert.deepEqual([...store.pdfBytes("sha-4")], [4]);
});

test("LatexCompiles: a kairosd without the method is 'service'; other failures are errors", async () => {
  const missing = Object.assign(new Error("unknown request type file.compile_latex"), { code: "E_UNKNOWN_TYPE" });
  const store = new LatexCompiles(async (_r, path) => { throw path === "old.tex" ? missing : new Error("socket closed"); }, (e) => e?.code === "E_UNKNOWN_TYPE");
  const a = store.ensure(root, "old.tex", "r");
  const b = store.ensure(root, "other.tex", "r");
  await settle();
  assert.deepEqual(store.get(a), { phase: "service" });
  assert.deepEqual(store.get(b), { phase: "error", message: "socket closed" });
});

test("LatexCompiles switches to Log once per failed result and drops idle entries past its limit", async () => {
  const store = new LatexCompiles(async () => ({ ...answer({ status: "failed" }), pdf: null, pdf_sha256: null }), () => false);
  const key = store.ensure(root, "bad.tex", "r");
  await settle();
  const result = store.get(key).result;
  assert.equal(store.claimLogSwitch(result), true);
  assert.equal(store.claimLogSwitch(result), false, "the user can switch back to PDF");
  for (let i = 0; i < LATEX_STORE_LIMIT + 4; i += 1) store.ensure(root, `f${i}.tex`, "r");
  await settle();
  let kept = 0;
  for (let i = 0; i < LATEX_STORE_LIMIT + 4; i += 1) if (store.get(latexKey(root, `f${i}.tex`, "r")) !== undefined) kept += 1;
  assert.ok(kept <= LATEX_STORE_LIMIT + 1, `kept ${kept}`);
});

test("describeResult and errorTarget", () => {
  const base = { ...answer(), pdf: null, pdf_sha256: null };
  assert.equal(describeResult({ ...base, cached: true }), "From the cache · Tectonic 0.17.0 · 240 ms");
  assert.equal(describeResult({ ...base, status: "failed", duration_ms: 1500, errors: [{ file: null, line: null, message: "x" }, { file: null, line: null, message: "y" }] }), "Failed · Tectonic 0.17.0 · 1.5 s · 2 errors");
  assert.equal(describeResult({ ...base, status: "failed", reason: "timeout" }).split(" · ")[0], "Timed out");
  assert.equal(describeResult({ ...base, status: "unavailable", reason: "tectonic_missing", engine: null }), "Not compiled");
  assert.equal(describeResult({ ...base, path: "doc/ch1.tex" }), "Compiled · main file doc/main.tex · Tectonic 0.17.0 · 240 ms");
  assert.equal(errorTarget("doc/main.tex", "main.tex"), "doc/main.tex");
  assert.equal(errorTarget("doc/main.tex", "sub/part.tex"), "doc/sub/part.tex");
  assert.equal(errorTarget("doc/main.tex", "../shared/a.tex"), "shared/a.tex");
  assert.equal(errorTarget("doc/main.tex", "sections/broken"), "doc/sections/broken.tex", "an \\input name without .tex");
  assert.equal(errorTarget("main.tex", "../a.tex"), null, "never above the root");
  assert.equal(errorTarget("doc/main.tex", "article.cls"), null, "bundle files do not open");
  assert.equal(errorTarget("doc/main.tex", "/etc/x.tex"), null);
  assert.equal(errorTarget("doc/main.tex", null), null);
});
