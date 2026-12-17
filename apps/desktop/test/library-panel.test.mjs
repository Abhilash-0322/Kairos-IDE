// KAI-115, M7-C6 (docs/modules/m7-library.md section 9): the desktop library viewer and its
// mobile segment. Resources belong to the project (migration 0018): a listing splits into scope
// sections (the view's modules, project-wide, other modules) after the module design docs, kinds
// in order inside each; a hash mismatch or missing blob renders flagged and is never previewed; previews pick a mode from the media type; content arrives in library.get
// chunks; the panel kind round-trips through the M14 registry; the phone lists the same rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { exportLibrary, listLibrary, readArtifact } from "../dist/renderer/api/library.js";
import { flagOf, groupArtifacts, previewMode, provenance, scopeLabel, scopeSections, shortHash } from "../dist/renderer/viewers/library.js";
import { ArtifactPreview, ExportSummary, LibraryList } from "../dist/renderer/viewers/LibraryPanel.js";
import { PANEL_KINDS, defaultTitle, panelId, parseParams } from "../dist/renderer/workbench/panels.js";
import { PANEL_COMPONENTS } from "../dist/renderer/workbench/PanelViews.js";
import { PlansScreen } from "../dist/renderer/mobile/PlansScreen.js";
import { demoDrafts } from "../dist/renderer/mobile/demo-data.js";
import { FakeBridge } from "./fake-bridge.mjs";

const HASH = "ab".repeat(32);
const art = (over = {}) => ({
  id: "a1", project_id: "p1", module_id: null, origin_task_id: "t1", workspace_id: null, kind: "evidence", relative_path: "runs/out.txt", hash: HASH, size: 2048,
  media_type: "text/plain", retention_class: "task", redaction: "clean", producer_kind: "agent", producer_id: "0190a8f2-cccc",
  label: null, doc_role: null, supersedes: null, created_at: "2026-12-02T10:00:00.000Z", head: true, ...over,
});
const listing = (artifacts, links = [], extra = {}) => ({ project: { project_id: "p1", name: "Kairos" }, task: { task_id: "t1", key: "KAI-7", title: "T" }, modules: [], design_docs: [], artifacts, links, ...extra });
const DESIGN = { module_id: "m7", name: "Library", path: "/r/docs/modules/m7-library.md", location: "repository", relative_path: "docs/modules/m7-library.md" };

test("groups follow kind order, newest first inside a group", () => {
  const groups = groupArtifacts([
    art({ id: "e1", created_at: "2026-12-01T00:00:00.000Z" }),
    art({ id: "d1", kind: "document" }),
    art({ id: "e2", created_at: "2026-12-02T00:00:00.000Z" }),
    art({ id: "p1", kind: "prototype" }),
  ]);
  assert.deepEqual(groups.map((g) => g.kind), ["document", "prototype", "evidence"]);
  assert.deepEqual(groups[2].items.map((a) => a.id), ["e2", "e1"]);
  assert.equal(shortHash(HASH), "abababababab");
  assert.equal(provenance(art()), "agent 0190a8f2, 2026-12-02 10:00:00 UTC");
  assert.equal(provenance(art({ producer_kind: "user", producer_id: null })), "user, 2026-12-02 10:00:00 UTC");
});

test("scope sections: the view's modules first (named from their design doc), then project-wide, then other modules; kinds in order inside", () => {
  const sections = scopeSections(listing([
    art({ id: "w-e" }),
    art({ id: "m9", module_id: "m9" }),
    art({ id: "m7-e", module_id: "m7" }),
    art({ id: "m7-d", module_id: "m7", kind: "document", created_at: "2026-11-01T00:00:00.000Z" }),
    art({ id: "w-d", kind: "document" }),
  ], [], { modules: ["m7"], design_docs: [DESIGN] }));
  assert.deepEqual(sections.map((x) => x.label), ["Module m7 · Library", "Project-wide", "Module m9"]);
  assert.deepEqual(sections.map((x) => x.items.map((a) => a.id)), [["m7-d", "m7-e"], ["w-d", "w-e"], ["m9"]]);
  assert.deepEqual([scopeLabel({ module_id: "m7" }), scopeLabel({ module_id: null })], ["m7", "project"]);
  assert.deepEqual(scopeSections(listing([])), []);
});

test("mismatched and missing artifacts are flagged; ok and unverified are not", () => {
  assert.match(flagOf({ verification: "mismatch" }), /Hash mismatch/);
  assert.match(flagOf({ verification: "missing" }), /Missing/);
  assert.equal(flagOf({ verification: "ok" }), null);
  assert.equal(flagOf({}), null);
  const html = renderToStaticMarkup(createElement(LibraryList, { listing: listing([art({ id: "bad", verification: "mismatch" }), art({ id: "good", relative_path: "fine.txt", verification: "ok" })]), selected: null, onSelect: () => {} }));
  assert.equal((html.match(/lib-row[^"]*flagged/g) ?? []).length, 1);
  assert.match(html, /role="alert">Hash mismatch/);
  assert.match(html, /2\.0 KB · abababababab · task/);
});

test("the list renders design docs, scope headings, doc roles, provenance and redaction chips, links, and an empty state", () => {
  const opened = [];
  const element = createElement(LibraryList, {
    listing: listing([art({ kind: "document", doc_role: "architecture", label: "Design", media_type: "text/markdown", retention_class: "pinned", origin_task_id: null }), art({ id: "r", redaction: "redacted", module_id: "m7" })],
      [{ id: "l1", project_id: "p1", module_id: null, origin_task_id: null, target_kind: "url", target: "https://example.com/pr/9", label: "PR 9", link_type: "pull_request", position: 1, created_at: "x", removed_at: null }],
      { modules: ["m7"], design_docs: [DESIGN] }),
    selected: "a1", onSelect: () => {}, onOpenDesign: (d) => opened.push(d),
  });
  const html = renderToStaticMarkup(element);
  const at = (text) => html.indexOf(text);
  assert.ok(at("Design docs") < at("Module m7 · Library") && at("Module m7 · Library") < at("Project-wide") && at("Project-wide") < at("Links"), html);
  assert.match(html, /docs\/modules\/m7-library\.md/);
  assert.match(html, /lib-chip">architecture/);
  assert.match(html, /lib-chip warn">redacted/);
  assert.match(html, /lib-chip">this task/);
  assert.equal((html.match(/this task/g) ?? []).length, 1, "only the task's own commit carries the chip");
  assert.match(html, /PR 9<span class="lib-chip">project<\/span>/);
  assert.match(html, /pull_request · https:\/\/example\.com\/pr\/9/);
  assert.match(html, /evidence · 2\.0 KB · abababababab · task/);
  assert.match(renderToStaticMarkup(createElement(LibraryList, { listing: listing([]), selected: null, onSelect: () => {} })), /Nothing in this library yet/);
  // Without an opener (the phone), design rows are inert.
  assert.match(renderToStaticMarkup(createElement(LibraryList, { listing: listing([], [], { design_docs: [DESIGN] }), selected: null, onSelect: () => {} })), /<button type="button" class="lib-row" disabled=""/);
});

test("previews: Markdown renders, images inline as data URLs, HTML shows as source, flagged bytes never show", () => {
  assert.deepEqual(["text/markdown", "image/png", "image/svg+xml", "text/html", "application/json", "application/pdf"].map(previewMode), ["markdown", "image", "text", "html", "text", "none"]);
  const enc = new TextEncoder();
  const md = renderToStaticMarkup(createElement(ArtifactPreview, { artifact: art({ media_type: "text/markdown" }), verification: "ok", bytes: enc.encode("# Title\n") }));
  assert.match(md, /<h1[^>]*>Title<\/h1>/);
  assert.match(md, new RegExp(HASH));
  const png = renderToStaticMarkup(createElement(ArtifactPreview, { artifact: art({ media_type: "image/png" }), verification: "ok", bytes: new Uint8Array([1, 2, 3]) }));
  assert.match(png, /src="data:image\/png;base64,AQID"/);
  const html = renderToStaticMarkup(createElement(ArtifactPreview, { artifact: art({ media_type: "text/html" }), verification: "ok", bytes: enc.encode("<script>x</script>") }));
  assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  const bad = renderToStaticMarkup(createElement(ArtifactPreview, { artifact: art(), verification: "mismatch", bytes: enc.encode("SHOULD NOT SHOW") }));
  assert.match(bad, /role="alert">Hash mismatch/);
  assert.doesNotMatch(bad, /SHOULD NOT SHOW/);
  assert.match(renderToStaticMarkup(createElement(ArtifactPreview, { artifact: art({ size: 5_000_000 }), verification: "ok", bytes: null })), /too large to preview/);
});

test("export summary reports clean or failed validation and exclusions", () => {
  const bundle = { path: "/x/KAI-7-library-1", manifest_sha256: HASH, files: 4, bytes: 2048, excluded: [{ source: "a", reason: "secret" }] };
  const report = { format: "f", version: 2, project_id: "p1", scope: "task", task_id: "t1", files: 4 };
  assert.match(renderToStaticMarkup(createElement(ExportSummary, { result: { bundle, validation: { ...report, ok: true, errors: [] } } })), /validates clean[\s\S]*4 files, 2\.0 KB; 1 left out/);
  assert.match(renderToStaticMarkup(createElement(ExportSummary, { result: { bundle, validation: { ...report, ok: false, errors: [{ code: "hash_mismatch", message: "m" }] } } })), /validation found 1 problem\b/);
});

test("the library panel kind round-trips through the M14 registry", () => {
  assert.ok(PANEL_KINDS.includes("library"));
  assert.equal(panelId({ kind: "library", taskId: "t1" }), "library:t1");
  assert.equal(defaultTitle({ kind: "library", taskId: "t1" }), "Library");
  assert.deepEqual(parseParams("library", { taskId: "t1" }), { kind: "library", taskId: "t1" });
  assert.equal(parseParams("library", {}), null);
  assert.equal(typeof PANEL_COMPONENTS.library, "function");
});

test("the API lists with verify, reads content in library.get chunks, refuses flagged bytes, and exports with a command id", async () => {
  const bridge = new FakeBridge();
  const bytes = new Uint8Array(300_000).map((_, i) => i % 251);
  const b64 = (u) => Buffer.from(u).toString("base64");
  const CHUNK = 131_072;
  bridge.handlers.set("library.list", () => listing([art()]));
  bridge.handlers.set("library.get", (body) => {
    const meta = { artifact: art({ size: bytes.length }), verification: "ok" };
    if (!body.content) return meta;
    const offset = body.offset ?? 0;
    const end = Math.min(offset + CHUNK, bytes.length);
    return { ...meta, content_base64: b64(bytes.subarray(offset, end)), content_truncated: end < bytes.length };
  });
  bridge.handlers.set("library.export", (body) => ({ bundle: { path: "/b", manifest_sha256: HASH, files: 1, bytes: 1, excluded: [] }, validation: { ok: true, format: "f", version: 1, task_id: body.task_id, files: 1, errors: [] } }));
  await listLibrary(bridge, { taskId: "t1" }, { verify: true });
  assert.deepEqual(bridge.calls[0], { type: "library.list", body: { task_id: "t1", verify: true } });
  await listLibrary(bridge, { projectId: "p1" });
  await listLibrary(bridge, { projectId: "p1", moduleId: null });
  await listLibrary(bridge, { projectId: "p1", moduleId: "m7" });
  assert.deepEqual(bridge.calls.slice(1, 4).map((c) => c.body), [{ project_id: "p1" }, { project_id: "p1", module_id: null }, { project_id: "p1", module_id: "m7" }]);
  bridge.calls.length = 0;
  const read = await readArtifact(bridge, "a1");
  assert.equal(read.verification, "ok");
  assert.deepEqual(Buffer.from(read.bytes), Buffer.from(bytes));
  assert.deepEqual(bridge.calls.filter((c) => c.type === "library.get").map((c) => c.body.offset ?? null), [null, 0, 131_072, 262_144]);
  bridge.handlers.set("library.get", () => ({ artifact: art(), verification: "mismatch" }));
  assert.equal((await readArtifact(bridge, "a1")).bytes, null);
  const exported = await exportLibrary(bridge, { taskId: "t1" });
  assert.equal(exported.validation.ok, true);
  assert.match(bridge.calls.at(-1).body.command_id, /^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  assert.equal(bridge.calls.at(-1).body.task_id, "t1");
  await exportLibrary(bridge, { projectId: "p1" });
  assert.equal(bridge.calls.at(-1).body.project_id, "p1");
});

test("the phone's Plans screen lists the same library rows, flagged the same way", async () => {
  const drafts = demoDrafts();
  const html = renderToStaticMarkup(createElement(PlansScreen, { plans: drafts.plans, evidence: drafts.evidence, library: drafts.library, initialView: "library" }));
  assert.match(html, />Library</);
  assert.match(html, /Mobile shell design/);
  assert.match(html, /lib-row[^"]*flagged/);
  assert.match(html, /Design docs/);
  assert.match(html, /Module m18 · Plan, evidence, and artifact viewers/);
  assert.match(html, /Project-wide/);
  const live = renderToStaticMarkup(createElement(PlansScreen, { plans: [], evidence: [], library: drafts.library, live: { bridge: new FakeBridge(), taskId: "t1" }, initialView: "library" }));
  assert.match(live, /Loading library/);
});
