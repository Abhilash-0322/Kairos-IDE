// M19 canvas model (KAI-116, docs/modules/m19-canvas.md): viewport presets and parsing (M19-C6),
// FQ's edit normalization and one-line summaries, transcript lines, presence, and export names.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CANVAS_TIMING, chatLine, clip, displayTitle, exportPaths, itemNumber, normalizeEdits, parseViewport, presenceOf, summarizeEdit, viewportSpec } from "../dist/canvas.js";

test("M19-C6: viewports are mobile, desktop, custom, or WxH with sides 100 to 20,000", () => {
  assert.deepEqual(parseViewport("mobile"), { preset: "mobile", width: 393, height: 852 });
  assert.deepEqual(parseViewport(" Desktop "), { preset: "desktop", width: 1440, height: 900 });
  assert.deepEqual(parseViewport("custom"), { preset: "custom", width: 1280, height: 800 });
  assert.deepEqual(parseViewport("390x844"), { preset: "custom", width: 390, height: 844 });
  assert.deepEqual(parseViewport("100x20000"), { preset: "custom", width: 100, height: 20000 });
  for (const bad of ["99x500", "500x20001", "tablet", "x", "390x", "390*844", "-1x5", ""]) assert.equal(parseViewport(bad), null, bad);
  assert.equal(viewportSpec(parseViewport("mobile")), "mobile");
  assert.equal(viewportSpec(parseViewport("390x844")), "390x844");
  assert.equal(viewportSpec(parseViewport("1280x800")), "custom");
});

test("edits keep known kinds with a selector and lose editor-private keys", () => {
  const out = normalizeEdits([{ kind: "text", selector: "h1", _id: 3, after: "x" }, { kind: "zoom", selector: "p" }, { kind: "remove", selector: "" }, null, "x", { kind: "style", selector: ".a" }]);
  assert.deepEqual(out, [{ kind: "text", selector: "h1", after: "x" }, { kind: "style", selector: ".a" }]);
  assert.equal(normalizeEdits(Array.from({ length: 600 }, () => ({ kind: "remove", selector: "p" }))).length, 500);
});

test("edit summaries match FQ's wording", () => {
  assert.equal(summarizeEdit({ kind: "text", selector: "h1", tag: "h1", snippet: "Hi", before: "Hi", after: "Hello" }), 'text of h1 <h1> "Hi": "Hi" → "Hello"');
  assert.equal(summarizeEdit({ kind: "resize", selector: ".card", width: 320, before: { width: 300, height: 200 } }), "resized .card to 320px wide (was 300×200)");
  assert.equal(summarizeEdit({ kind: "move", selector: "li", from: { parent: "ul", index: 0 }, to: { parent: "ol", index: 2 } }), "moved li from ul[0] to ol[2]");
  assert.equal(summarizeEdit({ kind: "nudge", selector: "a", dx: 4, dy: -2, stale: true }), "nudged a by 4px, -2px (could not be re-applied after the last reload)");
  assert.equal(summarizeEdit({ kind: "input", selector: "#pw", inputType: "password", after: "secret" }), "filled in #pw with ••••••");
  assert.equal(summarizeEdit({ kind: "input", selector: "#ok", after: true }), "checked #ok");
  assert.equal(summarizeEdit({ kind: "style", selector: "b", property: "color" }), "removed color from b (was unset)");
  assert.equal(summarizeEdit({ kind: "remove", selector: "p", snippet: "x".repeat(60) }), `removed p "${"x".repeat(48)}…"`);
});

test("chat lines, item numbers, titles, clip, and export names", () => {
  assert.equal(chatLine({ kind: "finish", text: "", editCount: 2 }), "Saved and finished with 2 edits");
  assert.equal(chatLine({ kind: "edits", text: "ok", editCount: 1 }), "Applied 1 edit to the preview: ok");
  assert.equal(chatLine({ kind: "chat", text: "bigger", anchor: { selector: "h1", tag: "h1", snippet: "" } }), "[h1] bigger");
  assert.equal(itemNumber("fb-12"), 12);
  assert.equal(itemNumber("fb-0"), 0);
  assert.equal(displayTitle({ title: "", file: "/a/b/login.html" }), "login.html");
  assert.equal(clip("😀😀😀", 2), "😀😀");
  assert.deepEqual(exportPaths("/w/login.html"), { html: "/w/login.edited.html", edits: "/w/login.edits.json" });
  assert.deepEqual(exportPaths("/w/page.htm"), { html: "/w/page.edited.htm", edits: "/w/page.edits.json" });
});

test("presence is honest: ended, typing, a parked await, thinking, a recent await, queued, waiting", () => {
  const now = Date.parse("2026-12-02T12:00:00.000Z");
  const at = (ms) => new Date(now - ms).toISOString();
  const s = (extra) => ({ status: "open", activity: null, pending: [], ...extra });
  assert.equal(presenceOf({ session: s({ status: "ended" }), parked: 1, lastListenerAt: null, now }), "ended");
  assert.equal(presenceOf({ session: s({ activity: { state: "typing", at: at(1_000) } }), parked: 1, lastListenerAt: null, now }), "typing");
  assert.equal(presenceOf({ session: s({ activity: { state: "typing", at: at(CANVAS_TIMING.typingExpiryMs + 1) } }), parked: 0, lastListenerAt: null, now }), "waiting");
  assert.equal(presenceOf({ session: s({ activity: { state: "thinking", at: at(1_000) } }), parked: 1, lastListenerAt: null, now }), "listening");
  assert.equal(presenceOf({ session: s({ activity: { state: "thinking", at: at(1_000) } }), parked: 0, lastListenerAt: null, now }), "thinking");
  assert.equal(presenceOf({ session: s({}), parked: 0, lastListenerAt: now - 5_000, now }), "listening");
  assert.equal(presenceOf({ session: s({ pending: [{}] }), parked: 0, lastListenerAt: now - 60_000, now }), "queued");
});

test("KAI-119: drafts keep normalized edits (at most 500), a 4,000-character note, a parsed viewport, and a known surface", async () => {
  const { DRAFT_LIMITS, nextDraftRevision, normalizeDraft } = await import("../dist/canvas.js");
  const edits = [{ kind: "text", selector: "h1", _x: 1, after: "a" }, { kind: "zoom", selector: "p" }, ...Array.from({ length: 600 }, (_, i) => ({ kind: "remove", selector: `#n${i}` }))];
  const ok = normalizeDraft({ edits, viewport: " 1280X800 ", note: "é".repeat(4_100), artifact_sha256: "ab".repeat(32), surface: "phone" });
  assert.equal(ok.ok, true);
  assert.equal(ok.draft.edits.length, DRAFT_LIMITS.editsKept);
  assert.deepEqual(ok.draft.edits[0], { kind: "text", selector: "h1", after: "a" });
  assert.equal([...ok.draft.note].length, 4_000);
  assert.equal(ok.draft.viewport, "custom");
  assert.equal(normalizeDraft({ edits: "x", viewport: "390x844", note: 5, artifact_sha256: undefined, surface: "desktop" }).draft.viewport, "390x844");
  assert.deepEqual(normalizeDraft({ edits: "x", viewport: "mobile", surface: "desktop" }).draft, { edits: [], viewport: "mobile", note: "", artifact_sha256: null, surface: "desktop" });
  for (const bad of [{ viewport: "99x500", surface: "phone" }, { viewport: "mobile", surface: "tablet" }, { viewport: "mobile", surface: "phone", artifact_sha256: "AB" }, { surface: "phone" }]) {
    assert.equal(normalizeDraft(bad).ok, false, JSON.stringify(bad));
  }
  assert.equal(nextDraftRevision(0, 1_000), 1_000);
  assert.equal(nextDraftRevision(5_000, 1_000), 5_001, "never goes back when the clock does");
});

test("KAI-119: the generated editor module is the editor source, with the postMessage transport and no direct postMessage call", async () => {
  const { readFileSync } = await import("node:fs");
  const { CANVAS_EDITOR_JS } = await import("../dist/canvas-editor.generated.js");
  assert.equal(CANVAS_EDITOR_JS, readFileSync(new URL("../src/canvas-editor.js", import.meta.url), "utf8"), "run node packages/domain/scripts/gen-canvas-editor.mjs");
  assert.match(CANVAS_EDITOR_JS, /window\.__kairosCanvasTransport === 'postMessage'/);
  assert.match(CANVAS_EDITOR_JS, /data\.source !== 'kairos-canvas-host'/);
  assert.match(CANVAS_EDITOR_JS, /event\.source !== window\.parent/);
  assert.match(CANVAS_EDITOR_JS, /fetch\('\/__kairos\/editor'/, "the preview webview's transport is unchanged");
  assert.ok(!CANVAS_EDITOR_JS.includes("postMessage("), "the frame page supplies the parent post; the editor stays IPC-free");
});

test("KAI-144: group and affine transform edits survive draft normalization with useful summaries", () => {
  const targets = [{ selector: "#a", before: { transform: "" }, after: { transform: "matrix(1, 0, 0, 1, 20, 10)" } }];
  const edits = normalizeEdits([{ kind: "transform", selector: "#a", action: "move", targets, _targets: ["private DOM"] }, { kind: "group", selector: "#a", action: "group", targets: [{ selector: "#a", before: null, after: "g-1" }] }]);
  assert.equal(edits.length, 2);
  assert.deepEqual(edits[0].targets, targets);
  assert.equal(edits[0]._targets, undefined);
  assert.equal(summarizeEdit(edits[0]), "moved 1 components");
  assert.equal(summarizeEdit(edits[1]), "grouped 1 components");
});
