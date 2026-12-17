// M3-C6, C7, C17, C18, C21 (KAI-007 SC6, SC7, SC16, R3): every state the
// adapter restores beyond the serializer has a case that passes with
// restoration on and fails with that item off. Headless here; real
// @xterm/xterm through conformance/terminal/tauri/run.mjs tracked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runTrackedCase, TRACKED_CASES } from "../../terminal/cases.mjs";
import { formatMismatches } from "../../terminal/comparator.mjs";

for (const c of TRACKED_CASES) {
  test(`${c.criterion}: restored with ${c.item} on`, async () => {
    const result = await runTrackedCase(c);
    assert.deepEqual(result.staticMismatches, [], `static:\n${formatMismatches(result.staticMismatches)}`);
    assert.deepEqual(result.continuation, [], `continuation:\n${formatMismatches(result.continuation)}`);
  });
  test(`${c.criterion}: fails with ${c.item} off`, async () => {
    const result = await runTrackedCase(c, { disabled: true });
    assert.equal(result.failed, true, "disabling the restoration step must produce a mismatch");
  });
}
