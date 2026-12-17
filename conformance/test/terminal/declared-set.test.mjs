// KAI-007 SC13 / M3-C14: the promise is published. Every declared item has a
// tier; every guaranteed item maps to tests that exist in this suite; each
// non-guaranteed item has a test showing its stated behavior (below).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DECLARED_CAPABILITIES } from "@kairos/terminal-state";
import { captureState, compareStates } from "../../terminal/comparator.mjs";
import { createHeadlessAdapter, openModel, probe, referenceTerminal, writeAsync } from "../../terminal/harness.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const casesFile = fileURLToPath(new URL("../../terminal/cases.mjs", import.meta.url));
const corpus = [...readdirSync(here).filter((f) => f.endsWith(".test.mjs")).map((f) => readFileSync(`${here}${f}`, "utf8")), readFileSync(casesFile, "utf8")].join("\n");
const encoder = new TextEncoder();

test("every declared item has a tier, and every proving test exists", () => {
  const tiers = new Set(["guaranteed", "approximate", "live-only", "off", "client-local"]);
  for (const c of DECLARED_CAPABILITIES) {
    assert.ok(tiers.has(c.tier), c.item);
    if (c.tier !== "client-local") assert.ok(c.tests.length > 0, `${c.item} names no test`);
    for (const title of c.tests) assert.ok(corpus.includes(title), `${c.item}: no test titled "${title}"`);
  }
  // D3: the eight restored items stay guaranteed.
  for (const item of ["Mouse encoding", "Scroll region", "Cursor visibility", "Synchronized output", "Saved cursor", "Charsets", "Cursor style", "Tab stops"]) {
    assert.equal(DECLARED_CAPABILITIES.find((c) => c.item.startsWith(item))?.tier, "guaranteed", item);
  }
});

async function snap(text, cols = 40, rows = 6) {
  const model = openModel(createHeadlessAdapter({ contentSerializer: "extended" }), cols, rows);
  await model.apply({ kind: "output", seq: 1, bytes: encoder.encode(text), replay: false });
  const snapshot = await model.snapshot({ maxBytes: 8_388_608, waitMs: 0 });
  const restored = referenceTerminal(cols, rows);
  await writeAsync(restored, snapshot.payload);
  return { model, snapshot, restored };
}

test("approximate: palette_set is flagged when the application sets a colour", async () => {
  const { model, snapshot } = await snap("\x1b]11;#102030\x1b\\x");
  assert.ok(snapshot.meta.approximations.includes("palette_set"));
  model.close();
});

test("approximate: DECSCA protection is not restored, by name", async () => {
  const { model, restored } = await snap('\x1b[1"qprotected\x1b[0"q');
  // Selective erase (DECSED) keeps protected text in the model but not in the restore.
  await writeAsync(model.engineTerminal, "\x1b[?2J");
  await writeAsync(restored, "\x1b[?2J");
  const line = (t) => t.buffer.active.getLine(0).translateToString(true);
  assert.equal(line(model.engineTerminal), "protected");
  assert.equal(line(restored), "");
  model.close();
});

test("approximate: REP after a cut repeats the restored preceding character", async () => {
  const { model, restored } = await snap("abc");
  await writeAsync(model.engineTerminal, "\x1b[3b");
  await writeAsync(restored, "\x1b[3b");
  assert.equal(restored.buffer.active.getLine(0).translateToString(true), model.engineTerminal.buffer.active.getLine(0).translateToString(true));
  model.close();
});

test("live-only: a hyperlink target is not restored; the underline survives", async () => {
  const { model, snapshot, restored } = await snap("\x1b]8;;https://example.invalid\x1b\\link\x1b]8;;\x1b\\ plain");
  assert.equal(new TextDecoder().decode(snapshot.payload).includes("example.invalid"), false);
  assert.equal(restored.buffer.active.getLine(0).getCell(0).isUnderline() !== 0, true);
  assert.deepEqual(compareStates(captureState(model.engineTerminal, probe), captureState(restored, probe)), []);
  model.close();
});

test("live-only: titles are not restored", async () => {
  const { model, snapshot } = await snap("\x1b]2;my window title\x07text");
  assert.equal(new TextDecoder().decode(snapshot.payload).includes("my window title"), false);
  model.close();
});

test("off: a sixel-like DCS leaves no trace", async () => {
  const { model, snapshot, restored } = await snap("\x1bPq#0;2;0;0;0~~\x1b\\after");
  assert.equal(new TextDecoder().decode(snapshot.payload).includes("#0;2"), false);
  assert.equal(restored.buffer.active.getLine(0).translateToString(true), "after");
  model.close();
});

test("off: OSC 52 has no effect and no reply", async () => {
  const model = openModel(createHeadlessAdapter(), 40, 6);
  const replies = [];
  model.onReply((b) => replies.push(b));
  await model.apply({ kind: "output", seq: 1, bytes: encoder.encode("\x1b]52;c;?\x07\x1b]52;c;aGVsbG8=\x07x"), replay: false });
  assert.equal(replies.length, 0);
  model.close();
});
