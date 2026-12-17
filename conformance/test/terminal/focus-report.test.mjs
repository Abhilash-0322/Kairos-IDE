// KAI-082 mismatch M1: the mouse check strips at most one leading focus
// report, only when the stream enabled DECSET 1004, and loosens nothing else.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadFixture } from "../../terminal/corpus.mjs";
import { focusReportingEnabled, mouseReportOk, withoutLeadingFocusReport } from "../../terminal/focus-report.mjs";

const out = (text) => ({ kind: "output", bytes: Uint8Array.from(text, (c) => c.charCodeAt(0)) });
const SGR = "\x1b[<0;21;9M\x1b[<0;21;9m";

test("DECSET 1004 state follows the last set or reset, across chunks and combined params", () => {
  assert.equal(focusReportingEnabled([]), false);
  assert.equal(focusReportingEnabled([out("\x1b[?1004h")]), true);
  assert.equal(focusReportingEnabled([out("\x1b[?1000;1004;1006h")]), true);
  assert.equal(focusReportingEnabled([out("\x1b[?1004h"), out("\x1b[?1004l")]), false);
  assert.equal(focusReportingEnabled([out("\x1b[?10"), out("04h")]), true);
  assert.equal(focusReportingEnabled([out("\x1b[?10040h\x1b[?1h")]), false);
  assert.equal(focusReportingEnabled([{ kind: "resize", cols: 80, rows: 24 }]), false);
});

test("the recorded vim session has focus reporting on at the job's cut", () => {
  const vim = loadFixture({ file: "vim-edit-session.json" });
  assert.equal(focusReportingEnabled(vim.events.slice(0, 20)), true);
});

test("the refined check accepts the WebKit and Electron reports and nothing looser", () => {
  // Electron: no focus report. WebKit: one focus-in before the SGR click.
  assert.equal(mouseReportOk(SGR, SGR, true), true);
  assert.equal(mouseReportOk(`\x1b[I${SGR}`, `\x1b[I${SGR}`, true), true);
  assert.equal(mouseReportOk(`\x1b[O${SGR}`, `\x1b[O${SGR}`, true), true);
  // Negative case (c): a focus report followed by a non-SGR (X10) mouse encoding still fails.
  assert.equal(mouseReportOk("\x1b[I\x1b[M #)", "\x1b[I\x1b[M #)", true), false);
  // A focus report is never stripped when the stream did not enable DECSET 1004.
  assert.equal(mouseReportOk(`\x1b[I${SGR}`, `\x1b[I${SGR}`, false), false);
  // At most one focus report is stripped.
  assert.equal(mouseReportOk(`\x1b[I\x1b[I${SGR}`, `\x1b[I\x1b[I${SGR}`, true), false);
  // Reference and restored bytes must still be equal.
  assert.equal(mouseReportOk(SGR, `\x1b[I${SGR}`, true), false);
  assert.equal(mouseReportOk("", "", true), false);
  assert.equal(withoutLeadingFocusReport(`\x1b[I${SGR}`, false), `\x1b[I${SGR}`);
});
