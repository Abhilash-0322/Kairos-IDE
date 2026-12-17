// F3's "no polling storm at 30 sessions" as a node test (KAI-119, outline 3.4 gate, M16-C4
// at 30 sessions): test/live/no-polling/no-polling.mjs, in headless Chrome against the
// in-memory demo daemon with 30 live, streaming sessions. The workbench and the compact
// queue window send 0 requests over 5 idle page minutes, and the same method catches Focus
// Queue's 60 s polling. Needs Google Chrome (KAIROS_CHROME overrides the path); without it
// the test reports a skip with the reason, never a pass. KAIROS_NO_POLLING_OUT=<file> keeps
// the JSON report as evidence.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CHROME, chromeAvailable } from "./live/four-panel/chrome.mjs";
import { IDLE_PAGE_MS, runNoPolling, SESSIONS } from "./live/no-polling/no-polling.mjs";

test("30 live sessions: 0 requests in 5 idle minutes from the workbench and the compact queue; 60 s polling is caught", { skip: chromeAvailable() ? false : `Google Chrome is not at ${CHROME}` }, async (t) => {
  const report = await runNoPolling({ log: (line) => t.diagnostic(line), outPath: process.env.KAIROS_NO_POLLING_OUT ?? null, streaming: true });
  assert.deepEqual(report.failures, []);
  for (const page of ["workbench", "compact queue"]) {
    assert.equal(report.pages[page].requests, 0, page);
    assert.ok(report.pages[page].page_ms >= IDLE_PAGE_MS, `${page}: the idle window covered 5 page minutes`);
  }
  assert.ok(report.pages["compact queue"].shown.pills >= SESSIONS);
  assert.ok(report.fixture.requests >= 5, "the 60 s poller was seen about once a page minute");
});
