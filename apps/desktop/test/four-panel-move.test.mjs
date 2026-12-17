// F1's release gate as a node test (KAI-119, outline 3.3): the four-panel move
// test in test/live/four-panel/four-panel.mjs, run in headless Chrome against
// the in-memory demo daemon. It needs Google Chrome (KAIROS_CHROME overrides
// the path); without it the test reports a skip with the reason, never a pass.
// KAIROS_FOUR_PANEL_OUT=<file> keeps the full JSON report as evidence.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CHROME, chromeAvailable } from "./live/four-panel/chrome.mjs";
import { runFourPanel } from "./live/four-panel/four-panel.mjs";

test("four-panel move test: terminal, unsaved editor, plan, and preview survive move, resize, hide, restore, reopen, and reload", { skip: chromeAvailable() ? false : `Google Chrome is not at ${CHROME}` }, async (t) => {
  const report = await runFourPanel({ log: (line) => t.diagnostic(line), outPath: process.env.KAIROS_FOUR_PANEL_OUT ?? null });
  t.diagnostic(`WebGL2 ${report.webgl2}; preview panel ${JSON.stringify(report.preview)}; ${report.steps.length} steps`);
  assert.ok(report.steps.length >= 20, `the driver stopped early: ${report.failures.join("; ")}`);
  assert.deepEqual(report.failures, []);
});
